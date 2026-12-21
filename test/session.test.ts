import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type ThinkingLevel,
} from '@earendil-works/pi-ai';
import { createAgent } from '../src/agent.ts';
import {
  eventLog,
  lastRecord,
  listSessions,
  loadSession,
  type SessionMeta,
} from '../src/session.ts';
import { faux } from './faux.ts';
import { bin, home } from './home.ts';

test('new creates independent private sessions, not keyed by cwd', (t) => {
  const { env, roles, ok, path } = home(t);
  env.UNRELATED = 'do not persist';
  const first = ok(['new']).trim();
  const second = ok(['new', '--dir', 'config', '--dir', roles, '--model', 'faux/a/b']).trim();
  assert.notEqual(first, second);
  const then = Date.now() / 1000 - 9000;
  for (const id of [first, second]) {
    for (const name of ['status.json', 'events.jsonl']) utimesSync(path(id, name), then, then);
  }
  assert.equal(
    ok(['ls']),
    [first, second]
      .sort()
      .map((id) => `${id}\tdefault\tidle\t2h\t${env.HOME}\t\n`)
      .join(''),
  );
  assert.equal(statSync(path(second)).mode & 0o777, 0o700);
  const meta = readFileSync(path(second, 'meta.json'), 'utf8');
  assert.ok(!meta.includes(env.UNRELATED));
  const session: SessionMeta = JSON.parse(meta);
  assert.deepEqual(session.dirs, [env.XDG_CONFIG_HOME, roles]);
  assert.deepEqual(session.tools, []);
  assert.equal(session.model, 'faux/a/b');
});

test('ls orders status and event activity, shows one line of the first committed prompt and resets on clear', (t) => {
  const { env, ok, path } = home(t);
  const cwd = join(env.HOME, 'a\tb\nc');
  mkdirSync(cwd);
  const first = ok(['new', 'worker', '--cwd', cwd]).trim();
  const second = ok(['new']).trim();
  const history = path(first, 'messages.jsonl');
  assert.deepEqual(lastRecord(history), { record: undefined, end: 0, torn: false });
  const user = (text: string) =>
    JSON.stringify({ role: 'user', content: [{ type: 'text', text }] });
  const torn = Buffer.from(`${user('not yet committed')}😀`).subarray(0, -1);
  writeFileSync(history, torn);
  assert.deepEqual(lastRecord(history), { record: undefined, end: 0, torn: true });
  const now = Date.now() / 1000;
  utimesSync(path(first, 'status.json'), now, now - 9000);
  utimesSync(path(first, 'events.jsonl'), now, now - 720);
  utimesSync(path(second, 'status.json'), now, now - 360);
  utimesSync(path(second, 'events.jsonl'), now, now - 9000);
  const worker = `${first}\tworker\tidle\t12m\t${env.HOME}/a b c\t`;
  const other = `${second}\tdefault\tidle\t6m\t${env.HOME}\t\n`;
  assert.equal(ok(['ls']), `${other}${worker}\n`);
  assert.deepEqual(readFileSync(history), torn);
  const prompt = ` \x1b[31mHello\x1b[0m\x07\u202e\n\r\t  world\u2028${'😀'.repeat(90)}`;
  writeFileSync(history, `${user(prompt)}\n${user('later')}\n`);
  assert.equal(ok(['ls']), `${other}${worker}Hello world ${'😀'.repeat(68)}\n`);
  ok(['clear', first]);
  const cleared = ok(['ls']).split('\n')[0].split('\t');
  assert.equal(cleared[0], first);
  assert.match(cleared[3], /^\d+s$/);
  assert.equal(cleared[5], '');
});

test('listing, tail lookup and event recovery read only edge blocks, including oversized and torn records', (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new']).trim();
  const history = path(id, 'messages.jsonl');
  const events = path(id, 'events.jsonl');
  const text = '👋'.repeat(33000);
  const first = JSON.stringify({ role: 'user', content: text });
  const middle = JSON.stringify({ data: 'x'.repeat(4 * 1024 * 1024) });
  const last = { role: 'assistant', content: text, seq: 42 };
  const committed = Buffer.from(`${first}\n${middle}\n${JSON.stringify(last)}\n`);
  const torn = Buffer.from(`{"text":"${text}`).subarray(0, -1);
  const data = Buffer.concat([committed, torn]);
  writeFileSync(history, data);
  writeFileSync(events, data);

  const previous = process.env;
  process.env = env;
  const reads = t.mock.method(fs, 'readSync');
  const files = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    assert.equal(listSessions()[0].prompt, text);
    assert.deepEqual(lastRecord(history), { record: last, end: committed.length, torn: true });
    eventLog(path(id))('clear');
    let bytes = 0;
    for (const { result } of [...reads.mock.calls, ...files.mock.calls]) {
      assert.ok(result !== undefined);
      bytes += typeof result === 'number' ? result : Buffer.byteLength(result);
    }
    assert.ok(bytes >= 3 * Buffer.byteLength(text) && bytes < 1024 * 1024, `read ${bytes} bytes`);
  } finally {
    process.env = previous;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readFileSync(history), data);
  const repaired = Buffer.concat([committed, Buffer.from('{"seq":43,"type":"clear"}\n')]);
  assert.deepEqual(readFileSync(events), repaired);
  assert.deepEqual(lastRecord(events), {
    record: { seq: 43, type: 'clear' },
    end: repaired.length,
    torn: false,
  });
});

test('new snapshots CLI, role and environment defaults for Pi streams, including off and old sessions', async (t) => {
  const { env, roles, ok, json } = home(t);
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  env.SLOPQ_MODEL = 'faux/faux-1';
  const old = ok(['new']).trim();
  assert.ok(!('thinking' in json(old, 'meta')));
  env.SLOPQ_THINKING = 'low';
  const inherited = ok(['new']).trim();
  const role = join(roles, 'writer.md');
  writeFileSync(role, '---\nmodel: faux/faux-2\nthinking: max\n---\nWrite.');
  const writer = ok(['new', 'writer']).trim();
  const override = ok(['new', 'writer', '--model', 'faux/faux-1', '--thinking', 'off']).trim();
  writeFileSync(role, 'Changed');
  env.SLOPQ_THINKING = 'medium';

  for (const [id, model, thinking] of [
    [old, 'faux-1', undefined],
    [inherited, 'faux-1', 'low'],
    [writer, 'faux-2', 'max'],
    [override, 'faux-1', 'off'],
  ] as const) {
    const session = loadSession(id);
    assert.equal(session.thinking, thinking);
    let request: [string, string, ThinkingLevel | undefined] | undefined;
    faux.setResponses([
      (_, options, _state, actual) => {
        assert.ok(options?.sessionId);
        request = [actual.id, options.sessionId, options.reasoning];
        return fauxAssistantMessage('answer');
      },
    ]);
    await (await createAgent(session, undefined)).prompt('question');
    assert.deepEqual(request, [model, id, thinking === 'off' ? undefined : thinking]);
  }
});

test('invalid thinking fails before creating state', (t) => {
  const { env, roles, cli } = home(t);
  writeFileSync(join(roles, 'bad.md'), '---\nthinking: false\n---\nTest');
  for (const args of [
    ['new', 'bad'],
    ['new', '--thinking', 'none'],
    ['run', '--thinking', 'huge', 'text'],
  ]) {
    assert.match(cli(args).stderr, /Expected thinking level/);
  }
  env.SLOPQ_THINKING = 'invalid';
  assert.match(cli(['new']).stderr, /Expected thinking level/);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('invalid paths, roles, models and unknown sessions fail without creating sessions', (t) => {
  const { cli, ok, roles } = home(t);
  writeFileSync(join(roles, 'bad.md'), '---\ntools: bash\n---\nTest');
  for (const args of [
    ['new', '../bad'],
    ['new', 'bad'],
    ['new', 'missing'],
    ['new', '--cwd', 'missing'],
    ['new', '--dir', join(roles, 'bad.md')],
    ['new', '--model', 'missing-provider'],
    ['exec', '../bad', '--', 'true'],
    ['exec', '00000000-0000-0000-0000-000000000000', '--', 'true'],
    ['wait', '00000000-0000-0000-0000-000000000000'],
    ['last', '00000000-0000-0000-0000-000000000000'],
    ['run', 'no model'],
  ]) {
    const child = cli(args);
    assert.equal(child.status, 1, args.join(' '));
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /^slopq: /);
  }
  assert.equal(ok(['ls']), '');
});

test('exec inherits cwd, stdin, stdout, stderr and status, with literal arguments', (t) => {
  const { env, cli, ok } = home(t);
  const cwd = join(env.HOME, 'work dir');
  mkdirSync(cwd);
  const id = ok(['new', '--cwd', cwd]).trim();
  const script = `console.log(process.cwd(), process.argv[1], require('node:fs').readFileSync(0, 'utf8'));
    console.error(process.env.HOME); process.exitCode = 17`;
  const child = cli(['exec', id, '--', process.execPath, '-e', script, '$HOME; *'], 'input');
  assert.equal(child.stdout, `${cwd} $HOME; * input\n`);
  assert.equal(child.stderr, `${env.HOME}\n`);
  assert.equal(child.status, 17);
  assert.equal(cli(['exec', id, '--', 'sh', '-c', 'kill -PIPE $$']).status, 141);
});

test('run reads stdin or text and prints only the final answer, without state', (t) => {
  const { env, roles, fake, ok, cli } = home(t);
  writeFileSync(join(roles, 'writer.md'), '---\nmodel: faux/faux-1\n---\nWrite.');
  fake();
  assert.equal(ok(['run', '--thinking', 'minimal', 'argv text']), 'argv text\n');
  assert.equal(ok(['run'], 'piped text'), 'piped text\n');
  delete env.SLOPQ_MODEL;
  assert.equal(ok(['run', 'writer'], 'role stdin'), 'role stdin\n');
  fake([fauxAssistantMessage([fauxThinking('hidden'), fauxText('final')])]);
  assert.equal(ok(['run', 'writer', 'question']), 'final\n');
  fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: 'failed' })]);
  const failed = cli(['run', 'question']);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /failed/);
  assert.equal(ok(['ls']), '');
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('only human-facing terminal output strips control characters', (t) => {
  const { env, fake, ok, cli, path } = home(t);
  function tty(command: string, status = 0) {
    const child = spawnSync('script', ['-qec', `exec "$NODE" "$BIN" ${command}`, '/dev/null'], {
      env: { ...env, NODE: process.execPath, BIN: bin },
      cwd: env.HOME,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, status, child.stderr || child.stdout);
    return child.stdout;
  }

  const raw = '\x1b[31mhello\x1b[0m\x07\u202e';
  const cwd = join(env.HOME, raw);
  mkdirSync(cwd);
  const id = ok(['new', '--cwd', cwd]).trim();
  assert.equal(ok(['ls']).replace(/\t\d+s\t/, '\t'), `${id}\tdefault\tidle\t${cwd}\t\n`);
  assert.equal(
    tty('ls').replace(/\t\d+s\t/, '\t'),
    `${id}\tdefault\tidle\t${env.HOME}/hello\t\r\n`,
  );
  assert.equal(tty(`exec ${id} -- pwd`), `${cwd}\r\n`);
  const event = JSON.stringify({ seq: 1, type: 'user', text: raw });
  writeFileSync(path(id, 'events.jsonl'), `${event}\n`);
  assert.equal(tty(`events ${id}`), `${event}\r\n`);
  const history = path(id, 'messages.jsonl');
  writeFileSync(history, `${JSON.stringify(fauxAssistantMessage(raw))}\n`);
  assert.equal(ok(['last', id]), `${raw}\n`);
  assert.equal(tty(`last ${id}`), 'hello\r\n');
  writeFileSync(
    history,
    JSON.stringify(fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: raw })) +
      '\n',
  );
  assert.equal(tty(`wait ${id}`, 1), 'slopq: hello\r\n');

  fake([fauxAssistantMessage(raw)]);
  assert.equal(ok(['run', 'question']), `${raw}\n`);
  assert.equal(tty('run question'), 'hello\r\n');
  fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: raw })]);
  assert.equal(cli(['run', 'question']).stderr, `slopq: ${raw}\n`);
  assert.equal(tty('run question >/dev/null', 1), 'slopq: hello\r\n');
});

test('message_end commits full tool data and replays under a single role baseline', async (t) => {
  const { env, roles, ok, messages } = home(t);
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  const role = join(roles, 'tester.md');
  writeFileSync(role, '---\nmodel: faux/faux-1\ntools: [echo]\n---\nOriginal prompt');
  const id = ok(['new', 'tester']).trim();
  writeFileSync(role, 'Changed prompt');
  const extensions = join(env.XDG_CONFIG_HOME, 'slopq/extensions');
  mkdirSync(extensions);
  writeFileSync(
    join(extensions, 'echo.mjs'),
    `export default api => api.registerTool({
    name: 'echo', label: 'Echo', description: 'Return text',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async (_, args) => ({ content: [{type: 'text', text: args.text}], details: { done: true } }),
  })`,
  );
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('echo', { text: 'result' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('answer'),
  ]);
  const agent = await createAgent(loadSession(id), undefined);
  await agent.prompt('question');
  const saved = messages(id);
  assert.deepEqual(
    saved.map((m) => m.role),
    ['user', 'assistant', 'toolResult', 'assistant'],
  );
  assert.equal(saved[1].role, 'assistant');
  const call = saved[1].content[0];
  assert.equal(call.type, 'toolCall');
  assert.deepEqual(call.arguments, { text: 'result' });
  assert.equal(saved[2].role, 'toolResult');
  assert.deepEqual(saved[2].details, { done: true });
  const restored = await createAgent(loadSession(id), undefined);
  assert.equal(restored.state.systemPrompt, 'Original prompt');
  assert.deepEqual(restored.state.messages, [agent.state.messages[0], ...saved]);
});
