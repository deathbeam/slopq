import assert from 'node:assert/strict';
import fs, { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxToolCall, type ThinkingLevel } from '@earendil-works/pi-ai';
import { slopq } from 'slopq';
import { createAgent } from '../src/agent.ts';
import { listSessions } from '../src/runner.ts';
import {
  createSession,
  eventLog,
  lastRecord,
  loadSession,
  type SessionMeta,
} from '../src/session.ts';
import { faux } from './faux.ts';
import { home, withEnv, writeAgent } from './home.ts';

test('new creates independent private sessions, not keyed by cwd', (t) => {
  const { env, agentDir, ok, path } = home(t);
  env.UNRELATED = 'do not persist';
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--dir', 'config', '--dir', agentDir, '--model', 'faux/a/b']).trim();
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
  assert.deepEqual(session.dirs, [env.XDG_CONFIG_HOME, agentDir]);
  assert.deepEqual(session.tools, []);
  assert.equal(session.model, 'faux/a/b');
  assert.equal(session.agent, 'default');
  assert.ok(!('role' in session));
});

test('listing, tail lookup and event recovery read only edge blocks, including oversized and torn records', (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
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
    eventLog(path(id))({ type: 'clear' });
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

test('options override agent frontmatter and parent; thinking defaults to off', async (t) => {
  const { env, agentDir, ok, json } = home(t);
  withEnv(t, env);
  const saved = ok(['new', '--model', 'faux/faux-1']).trim();
  assert.equal(json(saved, 'meta').model, 'faux/faux-1');
  assert.equal(json(saved, 'meta').thinking, 'off');
  const api = slopq.new({ model: 'faux/faux-1' });
  assert.equal(loadSession(api).thinking, 'off');
  const agentFile = join(agentDir, 'writer.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-2\nthinking: max\n---\nWrite.');
  const writer = ok(['new', '--agent', 'writer']).trim();
  const override = ok([
    'new',
    '--agent',
    'writer',
    '--model',
    'faux/faux-1',
    '--thinking',
    'off',
  ]).trim();
  const parent = loadSession(writer);
  const inherited = createSession({}, parent);
  assert.equal(inherited.model, 'faux/faux-2');
  assert.equal(inherited.thinking, 'max');
  const childOverride = createSession({ model: 'faux/faux-1', thinking: 'off' }, parent);
  assert.equal(childOverride.model, 'faux/faux-1');
  assert.equal(childOverride.thinking, 'off');
  writeFileSync(agentFile, 'Changed');

  for (const [id, model, thinking] of [
    [saved, 'faux-1', 'off'],
    [writer, 'faux-2', 'max'],
    [override, 'faux-1', 'off'],
  ] as const) {
    const session = loadSession(id);
    assert.equal(session.model, `faux/${model}`);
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

test('--cwd selects local agents and child sessions inherit the parent cwd but default to default agent', (t) => {
  const { env, cli, ok, json } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeAgent(nested, 'local-agent', 'Local prompt');
  assert.match(
    cli(['new', '--agent', 'local-agent', '--model', 'faux/faux-1']).stderr,
    /Unknown agent: local-agent/,
  );
  const parent = ok(['new', '--agent', 'worker', '--cwd', nested, '--model', 'faux/faux-1']).trim();
  const direct = ok([
    'new',
    '--agent',
    'local-agent',
    '--cwd',
    nested,
    '--model',
    'faux/faux-1',
  ]).trim();
  assert.equal(json(direct, 'meta').systemPrompt, 'Local prompt');
  assert.equal(json(direct, 'meta').cwd, json(parent, 'meta').cwd);
  const child = createSession({ agent: 'local-agent' }, loadSession(parent));
  assert.equal(child.agent, 'local-agent');
  assert.equal(child.systemPrompt, 'Local prompt');
  assert.equal(child.cwd, json(parent, 'meta').cwd);
  assert.equal(createSession({}, loadSession(parent)).agent, 'default');
});

test('message_end commits full tool data and replays under a single role baseline', async (t) => {
  const { env, agentDir, ok, messages } = home(t);
  withEnv(t, env);
  const agentFile = join(agentDir, 'tester.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-1\ntools: [echo]\n---\nOriginal prompt');
  const id = ok(['new', '--agent', 'tester']).trim();
  writeFileSync(agentFile, 'Changed prompt');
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
  assert.equal(restored.state.systemPrompt, loadSession(id).systemPrompt);
  assert.ok(restored.state.systemPrompt.startsWith('Original prompt'));
  assert.deepEqual(restored.state.messages, [agent.state.messages[0], ...saved]);
});
