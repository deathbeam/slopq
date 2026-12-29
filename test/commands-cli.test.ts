import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import { createSession, sessionConfig } from '../packages/cli/src/session.ts';
import { attached } from './support/attach-helpers.ts';
import { bin, home, localHome, scriptSync, until, writeAgent, writeSkill } from './support/home.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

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
  const guidance = /Select a model with --model provider\/model or configure the agent/;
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
  assert.equal(h.ok(['run', 'hello', '--agent', 'worker', '--model', 'local/one']), 'hello:\n');
  const id = h.ok(['new', '--agent', 'tester', '--model', 'local/one']).trim();
  assert.deepEqual(h.json(id, 'meta').tools, ['present', 'missing']);
  h.ok(['send', id, 'hello']);
  h.ok(['wait', id]);
  assert.equal(h.ok(['last', id]), 'hello:present\n');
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
  const id = h.ok(['new', '--agent', 'worker', '--model', 'local/one']).trim();
  h.markUsed(id);
  h.ok(['uninstall', '@slopq/bash']);
  assert.match(h.ok(['ls']), new RegExp(`^${id}\tworker\tidle`, 'm'));
  assert.equal(h.ok(['messages', id]), '');
  assert.ok(h.ok(['events', id]).includes('text_start'));
  assert.deepEqual(h.json(id, 'meta').tools, ['bash', 'plan_get']);
  h.ok(['send', id, 'hello']);
  h.ok(['wait', id]);
  assert.equal(h.ok(['last', id]), 'hello:plan_get\n');
  h.extension(
    'bash.mjs',
    `export default api => api.registerTool({
      name: 'bash', description: 'Restore bash', parameters: { type: 'object', properties: {} },
      async execute() { return { content: [{ type: 'text', text: 'ok' }] }; },
    });`,
  );
  h.ok(['send', id, 'again']);
  h.ok(['wait', id]);
  assert.equal(h.ok(['last', id]), 'again:bash,plan_get\n');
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
  assert.match(
    h.ok(['prompt', '--agent', 'worker', '--cwd', cwd]),
    /Skills to read|available_skills/,
  );
  const id = h.ok(['new', '--agent', 'worker', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
  assert.match(h.json(id, 'meta').systemPrompt, /available_skills/);
  localProvider(
    h,
    `getCurrentSystemPrompt(messages).includes('Skills to read') ? 'skills' : 'no-skills'`,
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
    ['last', '00000000-0000-0000-0000-000000000000'],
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
  ])
    writeFileSync(
      path(id, 'events.jsonl'),
      `${JSON.stringify({ type: 'text_delta', delta: marker })}\n`,
    );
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
  const hint = /attach requires an interactive terminal; use slopq events or slopq messages/;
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
