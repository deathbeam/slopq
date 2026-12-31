import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import { createSession, sessionConfig } from '../packages/cli/src/session.ts';
import { attached } from './support/attach-helpers.ts';
import { bin, home, localHome, scriptSync, until, writeAgent, writeSkill } from './support/home.ts';
import { installExtensionPackages } from './support/packages.ts';
import { call } from './support/tool-helpers.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

async function closedStdout(h: ReturnType<typeof home>, args: readonly string[]) {
  const child = spawn(process.execPath, [bin, ...args], {
    env: h.env,
    cwd: h.env.HOME,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdout.destroy();
  const [code, signal] = await once(child, 'close', { signal: AbortSignal.timeout(15000) });
  return { code, signal, stderr };
}

function localProvider(h: ReturnType<typeof home>, respond: string, register = '') {
  h.extension(
    'probe.mjs',
    `import { contentText, fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools } from '${pi}';
     const faux = fauxProvider({ provider: 'local', models: [{ id: 'one' }] });
     faux.setResponses([({ messages }) => fauxAssistantMessage(${respond})]);
     export default api => {
       api.registerProvider(faux.provider);
       ${register}
     };`,
  );
}

test('CLI and API reject missing models even with old selection env vars and write no state', async (t) => {
  const { env, fail } = localHome(t);
  env.SLOPQ_MODEL = 'faux/faux-1';
  env.SLOPQ_THINKING = 'high';
  const guidance = /Select a model with --model provider\/model or configure the models setting/;
  for (const args of [['new'], ['run', 'hello']]) {
    assert.match(fail(args), guidance);
  }
  await assert.rejects(slopq.new(), guidance);
  await assert.rejects(sessionConfig(), guidance);
  await assert.rejects(slopq.run('hello'), guidance);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('missing tools are skipped while providers fail early', (t) => {
  const h = home(t, { packages: false });
  localProvider(
    h,
    `contentText(messages.at(-1).content) + ':' + getCurrentTools(messages).map((tool) => tool.name).sort().join(',')`,
    `api.registerTool({
      name: 'present', description: 'Present', parameters: { type: 'object', properties: {} },
      async execute() { return { content: [{ type: 'text', text: 'ok' }] }; },
    });`,
  );
  writeAgent(h.env.HOME, 'tester', '---\nname: tester\ntools: [present, missing]\n---\nTest.');
  writeAgent(h.env.HOME, 'other', '---\nname: other\ntools: [missing]\n---\nOther.');
  assert.equal(
    h.fail(['run', 'hello', '--model', 'combo/cheap']),
    'slopq: Provider "combo" is not registered\n',
  );
  h.fake();
  assert.equal(
    h.fail(['run', 'hello', '--model', 'faux/missing']),
    'slopq: Unknown model: faux/missing\n',
  );
  assert.ok(!existsSync(h.env.XDG_STATE_HOME));
  assert.equal(
    h.ok(['run', 'hello', '--agent', 'tester', '--model', 'local/one']),
    'hello:present\n',
  );
  assert.equal(h.ok(['run', 'hello', '--agent', 'other', '--model', 'local/one']), 'hello:\n');
  const id = h.ok(['new', '--agent', 'tester', '--model', 'local/one']).trim();
  assert.deepEqual(h.json(id, 'meta').tools, ['present', 'missing']);
  h.ok(['send', id, 'hello']);
  h.ok(['wait', id]);
  assert.equal(h.ok(['result', id]), 'hello:present\n');
});

test('a session with an unregistered provider fails through send and wait', async (t) => {
  const h = home(t, { packages: false });
  const id = h.ok(['new', '--model', 'combo/cheap']).trim();
  h.ok(['send', id, 'hello']);
  assert.equal(h.fail(['wait', id]), 'slopq: Provider "combo" is not registered\n');
});

test('sessions with missing tools remain readable and work after installing the tool package', async (t) => {
  const h = home(t);
  localProvider(
    h,
    `contentText(messages.at(-1).content) + ':' + getCurrentTools(messages).map((tool) => tool.name).sort().join(',')`,
  );
  writeAgent(h.env.HOME, 'tester', '---\ntools: [bash, plan_get]\n---\nTester');
  const id = h.ok(['new', '--agent', 'tester', '--model', 'local/one']).trim();
  h.markUsed(id);
  h.ok(['uninstall', '@slopq/bash']);
  assert.match(h.ok(['ls']), new RegExp(`^${id}\ttester\tidle`, 'm'));
  assert.equal(h.ok(['logs', id, '--type', 'message']), '');
  assert.ok(h.ok(['logs', id, '--type', 'event']).includes('text_start'));
  assert.deepEqual(h.json(id, 'meta').tools, ['bash', 'plan_get']);
  h.ok(['send', id, 'hello']);
  h.ok(['wait', id]);
  assert.equal(h.ok(['result', id]), 'hello:plan_get\n');
  h.extension(
    'bash.mjs',
    `export default api => api.registerTool({
      name: 'bash', description: 'Restore bash', parameters: { type: 'object', properties: {} },
      async execute() { return { content: [{ type: 'text', text: 'ok' }] }; },
    });`,
  );
  h.ok(['send', id, 'again']);
  h.ok(['wait', id]);
  assert.equal(h.ok(['result', id]), 'again:bash,plan_get\n');
  rmSync(h.path(id), { recursive: true, force: true });
  assert.equal(h.ok(['ls']), '');
});

test('prompt keeps skills when the bash tool is missing', (t) => {
  const h = home(t);
  const cwd = join(h.env.HOME, 'project');
  mkdirSync(cwd);
  writeSkill(cwd, 'demo', '---\nname: demo\ndescription: Demo skill\n---\nDemo');
  assert.match(h.ok(['prompt', '--agent', 'worker', '--cwd', cwd]), /<available_skills>/);
  h.ok(['uninstall', '@slopq/bash']);
  assert.match(h.ok(['prompt', '--agent', 'worker', '--cwd', cwd]), /<name>demo<\/name>/);
  const id = h.ok(['new', '--agent', 'worker', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
  assert.match(h.json(id, 'meta').systemPrompt, /available_skills/);
  localProvider(
    h,
    `getCurrentSystemPrompt(messages).includes('<name>demo</name>') ? 'skills' : 'no-skills'`,
  );
  assert.equal(
    h.ok(['run', 'hello', '--agent', 'worker', '--cwd', cwd, '--model', 'local/one']),
    'skills\n',
  );
});

test('new prints only the session id in the shell', (t) => {
  const h = home(t);
  const output = h.ok(['new', '--model', 'faux/faux-1']);
  const id = output.trim();
  assert.equal(output, `${id}\n`);
  assert.ok(existsSync(h.path(id, 'meta.json')));
});

test('new --parent uses the shell directory and parent model; bad parent flags write nothing', (t) => {
  const h = home(t);
  h.fake();
  const parentCwd = join(h.env.HOME, 'parent');
  const shellCwd = join(h.env.HOME, 'shell');
  mkdirSync(parentCwd);
  mkdirSync(shellCwd);
  const parent = h
    .ok(['new', '--agent', 'worker', '--model', 'faux/faux-2', '--cwd', parentCwd])
    .trim();
  const other = h.ok(['new', '--model', 'faux/faux-1', '--cwd', parentCwd]).trim();
  function sessions() {
    return readdirSync(join(h.env.XDG_STATE_HOME, 'slopq/sessions')).sort();
  }
  const before = sessions();
  assert.equal(
    h.fail(['new', '--parent', '00000000-0000-0000-0000-000000000000', '--cwd', shellCwd]),
    'slopq: Unknown session: 00000000-0000-0000-0000-000000000000\n',
  );
  assert.deepEqual(sessions(), before);
  const created = spawnSync(process.execPath, [bin, 'new', '--parent', parent], {
    env: h.env,
    cwd: shellCwd,
    encoding: 'utf8',
  });
  assert.equal(created.status, 0, created.stderr);
  const child = created.stdout.trim();
  const meta = h.json(child, 'meta');
  assert.equal(meta.parentId, parent);
  assert.equal(meta.cwd, realpathSync(shellCwd));
  assert.equal(meta.model, 'faux/faux-2');
  assert.equal(
    h.fail(['send', child, 'task', '--parent', '00000000-0000-0000-0000-000000000000']),
    'slopq: Unknown session: 00000000-0000-0000-0000-000000000000\n',
  );
  assert.equal(
    h.fail(['send', other, 'task', '--parent', parent]),
    `slopq: Not a worker of this session: ${other}\n`,
  );
  assert.deepEqual(h.pending(child), []);
  assert.deepEqual(h.pending(other), []);
  assert.equal(existsSync(h.path(child, 'lock')), false);
  assert.equal(existsSync(h.path(other, 'lock')), false);
});

test('a bash-only session delegates with new --parent and send --parent and wakes on one report', async (t) => {
  const h = home(t, { packages: false });
  installExtensionPackages(h.env, ['bash']);
  h.env.NODE_OPTIONS = `--import=${new URL('./support/tools-fixture.ts', import.meta.url).href}`;
  h.env.NODE = process.execPath;
  h.env.BIN = bin;
  writeAgent(h.env.HOME, 'bash-only', '---\ntools: [bash]\n---\nDelegate.');
  const parent = h.ok(['new', '--agent', 'bash-only', '--model', 'faux/faux-1']).trim();
  const cwd = h.json(parent, 'meta').cwd;
  const command = [
    'echo $$ > shell-pid',
    '"$NODE" "$BIN" new --parent "$SLOPQ_SESSION" > worker-id',
    '"$NODE" "$BIN" send "$(cat worker-id)" --parent "$SLOPQ_SESSION" "assigned task"',
  ].join('\n');
  h.ok(['send', parent, call('bash', { command })]);
  await until(() => h.messages(parent).some((message) => message.role === 'toolResult'));
  const worker = readFileSync(join(cwd, 'worker-id'), 'utf8').trim();
  assert.equal(h.json(worker, 'meta').parentId, parent);
  await until(() => existsSync(join(cwd, 'ready')));
  const shellPid = Number(readFileSync(join(cwd, 'shell-pid'), 'utf8'));
  await until(() => !existsSync(`/proc/${shellPid}`));
  const status = h.json(worker, 'status');
  assert.equal(status.state, 'running');
  const pid = status.state === 'running' ? status.pid : 0;
  try {
    process.kill(-shellPid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
  assert.ok(pid > 0 && existsSync(`/proc/${pid}`));
  writeFileSync(join(cwd, 'release'), '');
  await until(() =>
    h
      .messages(parent)
      .some((message) => message.role === 'user' && message.sender?.reason === 'stop'),
  );
  await h.idle(parent);
  await h.idle(worker);
  const reports = h
    .messages(parent)
    .filter((message) => message.role === 'user' && message.sender?.id === worker);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: worker,
    reason: 'stop',
  });
});

test('prompt prints the composed prompt without a model or session', async (t) => {
  const { env, ok, fail, json } = localHome(t);
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  writeAgent(env.HOME, 'default', '---\ntools: []\n---\nDefault prompt');
  writeAgent(env.HOME, 'writer', '---\ntools: []\n---\nWriter prompt');
  writeFileSync(join(cwd, 'AGENTS.md'), 'Project rules');

  const expected = (await sessionConfig({ model: 'faux/faux-1', agent: 'writer', cwd }))
    .systemPrompt;
  assert.equal(ok(['prompt', '--agent', 'writer', '--cwd', cwd]), `${expected}\n`);
  assert.equal(
    ok(['prompt']),
    `${(await sessionConfig({ model: 'faux/faux-1', cwd: env.HOME })).systemPrompt}\n`,
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));

  const id = ok(['new', '--agent', 'writer', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
  assert.equal(
    ok(['prompt', '--agent', 'writer', '--cwd', cwd]),
    `${json(id, 'meta').systemPrompt}\n`,
  );
  assert.match(fail(['prompt', '--agent', 'missing', '--cwd', cwd]), /Unknown agent: missing/);
});

test('invalid models and removed --thinking fail before creating state', async (t) => {
  const { env, agentDir, fail } = home(t);
  writeFileSync(join(agentDir, 'bad-model.md'), '---\nmodel: missing-provider\n---\nTest');
  for (const [args, message] of [
    [['new', '--agent', 'bad-model'], /Invalid model/],
    [['new', '--thinking', 'high', '--model', 'faux/faux-1'], /unknown option '--thinking'/],
    [['new', '--model', 'missing-provider'], /^slopq: Invalid model/],
    [
      ['run', '--thinking', 'high', '--model', 'faux/faux-1', 'text'],
      /unknown option '--thinking'/,
    ],
  ] as const) {
    assert.match(fail(args), message);
  }
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('run rejects removed --thinking without waiting for open stdin', async (t) => {
  const { env } = home(t);
  const child = spawn(
    process.execPath,
    [bin, 'run', '--thinking', 'huge', '--model', 'faux/faux-1', 'text'],
    { env },
  );
  t.after(() => child.kill());
  const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(10000) });
  assert.equal(code, 1);
});

test('invalid paths, agents and unknown sessions fail without creating sessions', async (t) => {
  const { fail, ok, agentDir } = home(t);
  writeFileSync(join(agentDir, 'bad.md'), '---\ntools: bash\n---\nTest');
  for (const args of [
    ['new', '--agent', '../bad', '--model', 'faux/faux-1'],
    ['new', '--agent', 'bad', '--model', 'faux/faux-1'],
    ['new', '--agent', 'missing', '--model', 'faux/faux-1'],
    ['new', '--cwd', 'missing', '--model', 'faux/faux-1'],
    ['wait', '00000000-0000-0000-0000-000000000000'],
    ['result', '00000000-0000-0000-0000-000000000000'],
    ['compact', '00000000-0000-0000-0000-000000000000'],
    ['run', 'no model'],
  ]) {
    assert.match(fail(args), /^slopq: /);
  }
  assert.equal(ok(['ls']), '');
});

test('attach without an ID selects the newest top-level session in the current directory', async (t) => {
  const { env, path } = localHome(t);
  const elsewhere = join(env.HOME, 'elsewhere');
  mkdirSync(elsewhere);
  const older = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const latest = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, latest);
  const other = await createSession({ cwd: elsewhere, model: 'faux/faux-1' });
  for (const [id, marker] of [
    [older.id, 'older\n'],
    [latest.id, 'latest\n'],
    [worker.id, 'worker\n'],
    [other.id, 'other\n'],
  ]) {
    writeFileSync(
      path(id, 'events.jsonl'),
      `${JSON.stringify({ type: 'text_start', id: `${marker.trim()}:0` })}\n`,
    );
    writeFileSync(
      path(id, 'messages.jsonl'),
      `${JSON.stringify({
        role: 'assistant',
        id: marker.trim(),
        content: [{ type: 'text', text: marker }],
        stopReason: 'stop',
        timestamp: 0,
      })}\n`,
    );
  }
  const now = Date.now() / 1000;
  function at(id: string, seconds: number) {
    const time = now - seconds;
    for (const name of ['status.json', 'events.jsonl']) utimesSync(path(id, name), time, time);
  }
  at(older.id, 400);
  at(latest.id, 300);
  at(worker.id, 200);
  at(other.id, 100);
  for (const [id, marker] of [
    ['', 'latest'],
    [older.id, 'older'],
  ] as const) {
    const screen = await attached(t, env, id);
    await until(() => screen.text().includes(marker));
    screen.type('\x03');
    await screen.done();
  }
});

test('ls hides unused sessions until prompted and bare attach skips them', async (t) => {
  const { env, fake, ok, path, idle, events } = home(t);
  fake();
  const options = ['--cwd', env.HOME, '--model', 'faux/faux-1'];
  const session = ok(['new', ...options]).trim();
  function ids() {
    return ok(['ls'])
      .split('\n')
      .filter(Boolean)
      .map((row) => row.split('\t')[0])
      .sort();
  }

  assert.equal(ok(['ls']), '');
  ok(['send', session, 'first prompt']);
  await idle(session);
  assert.deepEqual(ids(), [session]);
  ok(['clear', session]);
  assert.equal(events(session).at(-1)?.type, 'clear');
  assert.deepEqual(ids(), [session]);

  const unused = ok(['new', ...options]).trim();
  const screen = await attached(t, env, '');
  await until(() => screen.text().includes('[cleared]'));
  screen.type('\x03');
  await screen.done();
  const unusedScreen = await attached(t, env, unused);
  assert.doesNotMatch(unusedScreen.text(), /\[cleared\]/);
  unusedScreen.type('\x03');
  await unusedScreen.done();

  const queued = ok(['new', ...options]).trim();
  writeFileSync(path(queued, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  assert.deepEqual(ids(), [session, queued].sort());
  assert.match(ok(['ls']), new RegExp(`${queued}\tdefault\tpending\t`));
});

test('attach without an ID fails when the current directory has no top-level session', async (t) => {
  const { env, fail } = localHome(t);
  const elsewhere = join(env.HOME, 'elsewhere');
  mkdirSync(elsewhere);
  const parent = await createSession({ cwd: elsewhere, model: 'faux/faux-1' });
  await createSession({ cwd: env.HOME }, parent);
  assert.equal(fail(['attach']), 'slopq: No top-level session found in this directory\n');
});

test('attach requires a terminal on stdin and stdout and points to raw log commands', async (t) => {
  const { env, ok, fail } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const hint = /attach requires an interactive terminal; use slopq logs/;
  assert.match(fail(['attach', id], 'piped\n'), hint);
  for (const command of [
    `exec "$NODE" "$BIN" attach ${id} >/dev/null`,
    `exec "$NODE" "$BIN" attach ${id} </dev/null`,
  ]) {
    const result = scriptSync(command, { ...env, NODE: process.execPath, BIN: bin }, env.HOME);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(`${result.stdout}${result.stderr}`, hint);
  }
  assert.match(
    fail(['attach', '00000000-0000-0000-0000-000000000000']),
    /^slopq: Unknown session: 00000000-0000-0000-0000-000000000000\n$/,
  );
  assert.match(fail(['attach', '../bad']), /^slopq: Invalid session ID\n$/);
});

test('--dir is rejected as an unknown option', async (t) => {
  const { fail } = home(t);
  for (const args of [
    ['new', '--dir', 'config', '--model', 'faux/faux-1'],
    ['run', '--dir', 'config', '--model', 'faux/faux-1'],
  ]) {
    assert.match(fail(args), /unknown option '--dir'/);
  }
});

test('commands exit quietly when the stdout reader closes the pipe', async (t) => {
  const h = home(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const message = { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 };
  const event = { seq: 1, type: 'run_start', runId: 'epipe-run' };
  writeFileSync(h.path(id, 'messages.jsonl'), `${JSON.stringify(message)}\n`);
  writeFileSync(h.path(id, 'events.jsonl'), `${JSON.stringify(event)}\n`);
  for (const args of [
    ['--help'],
    ['ls'],
    ['logs', id],
    ['logs', id, '--type', 'message'],
    ['logs', id, '--type', 'event'],
  ]) {
    const result = await closedStdout(h, args);
    assert.equal(result.signal, null, args.join(' '));
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stderr, '', args.join(' '));
  }
  assert.equal(
    h.ok(['logs', id, '--type', 'message']),
    `${JSON.stringify({ type: 'message', message })}\n`,
  );

  const sessions = join(h.env.XDG_STATE_HOME, 'slopq/sessions');
  const before = readdirSync(sessions).length;
  const created = await closedStdout(h, ['new', '--model', 'faux/faux-1']);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(readdirSync(sessions).length, before + 1);

  const target = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const sent = await closedStdout(h, ['send', target, 'from closed pipe']);
  assert.equal(sent.code, 0, sent.stderr);
  h.ok(['wait', target]);
  assert.equal(h.ok(['result', target]), 'from closed pipe\n');

  const ran = await closedStdout(h, ['run', '--model', 'faux/faux-1', 'hello']);
  assert.equal(ran.code, 0, ran.stderr);
});

test('stdout errors other than EPIPE stay visible', async (t) => {
  const h = home(t);
  const fd = openSync('/dev/full', 'w');
  const child = spawn(process.execPath, [bin, '--help'], {
    env: h.env,
    cwd: h.env.HOME,
    stdio: ['ignore', fd, 'pipe'],
  });
  closeSync(fd);
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const [code] = await once(child, 'close', { signal: AbortSignal.timeout(15000) });
  assert.equal(code, 1);
  assert.match(stderr, /ENOSPC|no space left/);
});
