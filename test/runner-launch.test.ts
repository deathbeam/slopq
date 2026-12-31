import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { once } from 'node:events';
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters as plain } from 'node:util';

import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { listSessions, send, wait } from '../packages/cli/src/runner.ts';
import { createSession, loadSession, sessionDir } from '../packages/cli/src/session.ts';
import { Transcript } from '../packages/extensions/tui/src/transcript.ts';
import { holdDirectoryGate } from './support/attach-helpers.ts';
import { firstText, holdRunnerLock, home, localHome, until, withEnv } from './support/home.ts';
import { session, running, rejects } from './support/runner-helpers.ts';

test('kill -9 during tool: repair torn logs, skip committed IDs, preserve unconsumed requests, never resume effects', async (t) => {
  const s = session(t);
  s.hold('tool');
  const first = s.send('tool');
  await s.wait('tool-ready');
  const queued = s.send('pending');
  await s.wait(`steer-${queued}`);
  const waiter = assert.rejects(s.start('wait', s.id), {
    code: 1,
    stdout: '',
    stderr: /Previous run was killed/,
  });
  await s.wait('wait-busy');
  process.kill(running(s.status()).pid, 'SIGKILL');
  await waiter;
  await until(() => s.unlocked(s.id));
  s.release('tool');
  rejects(s, /Previous run was killed/, s.id, ['last']);
  assert.deepEqual(s.pending(), [queued]);
  // Also simulate a kill between the history append and inbox unlink.
  writeFileSync(s.path(`inbox/${first}`), JSON.stringify({ text: 'tool' }));
  for (const log of ['messages', 'events'])
    appendFileSync(s.path(`${log}.jsonl`), Buffer.from('{"torn":"😀').subarray(0, -1));
  const next = s.send('next');
  await s.idle();
  assert.equal(readFileSync(s.file('effects'), 'utf8').match(/called\n/g)?.length, 1);
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map((m) => m.requestId),
    [first, queued, next],
  );
  assert.match(
    s.events().find((e) => e.type === 'error')?.message ?? '',
    /Previous run was killed/,
  );
  assert.deepEqual(
    s.events().map((e) => e.seq),
    s.events().map((_, i) => i + 1),
  );
});

test('failed launch after a kill marks dead calls and clears reasoning', async (t) => {
  const s = session(t);
  const cwd = s.file('work');
  mkdirSync(cwd);
  writeFileSync(s.path('meta.json'), JSON.stringify({ ...s.json(s.id, 'meta'), cwd }));
  appendFileSync(
    s.path('events.jsonl'),
    `${JSON.stringify({ seq: 1, type: 'tool_execution_start', toolCallId: 'done', toolName: 'done' })}\n`,
  );
  s.hold('tool');
  s.send('live-tool');
  await s.wait('tool-ready');
  assert.equal(existsSync(s.path('live.json')), false);
  appendFileSync(
    s.path('events.jsonl'),
    `${JSON.stringify({ seq: s.events().length + 1, type: 'tool_execution_end', toolCallId: 'done', toolName: 'done', isError: false })}\n`,
  );
  const { runId, pid } = running(s.status());
  process.kill(pid, 'SIGKILL');
  await until(() => s.unlocked(s.id));

  const log = s.path('runner.log');
  rmSync(log, { force: true });
  mkdirSync(log);
  const failed = s.cli(['send', s.id, 'failed']);
  assert.equal(failed.status, 1);
  const failure = s.events().at(-1);
  assert.ok(failure?.type === 'error');
  assert.match(failure.message ?? '', /EISDIR/);
  assert.equal(failure.runId, runId);
  assert.equal(existsSync(s.path('live.json')), false);

  rmSync(log, { recursive: true });
  rmSync(s.file('tool-ready'));
  s.send('tool');
  await s.wait('tool-ready');
  withEnv(t, s.env);
  const transcript = new Transcript();
  for await (const event of slopq.events(s.id)) transcript.apply({ type: 'event', event });
  for await (const message of slopq.messages(s.id)) transcript.apply({ type: 'message', message });
  const rows = transcript.render(120);
  function tones(name: string) {
    return rows
      .filter((line) => plain(line).includes(name))
      .map((line) => line.match(/\x1b\[38;5;(\d+)m/)?.[1]);
  }
  assert.deepEqual(tones('gate'), ['1', '3']);
  assert.deepEqual(tones('done'), ['2']);
  s.release('tool');
  await s.idle();
});

test('launch failure preserves the original error when status is unreadable', async (t) => {
  const s = session(t);
  const cwd = s.file('unreadable-status-work');
  mkdirSync(cwd);
  writeFileSync(s.path('meta.json'), JSON.stringify({ ...s.json(s.id, 'meta'), cwd }));
  writeFileSync(s.path('status.json'), '{');
  mkdirSync(s.path('runner.log'));
  s.cli(['send', s.id, 'failed']);
  const failure = s.events().at(-1);
  assert.ok(failure?.type === 'error');
  assert.match(failure.message ?? '', /EISDIR/);
  assert.equal(failure.runId, undefined);
});

test('missing cwd, model and runner startup failures are visible and release ownership', async (t) => {
  const s = session(t);
  s.send('success');
  await s.idle();
  assert.equal(await s.start('last', s.id), 'success');
  s.fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: 'model failed' })]);
  s.send('fail');
  delete s.env.NODE_OPTIONS;
  rejects(s, /model failed/);
  assert.equal(s.events().find((e) => e.type === 'error')?.message, 'model failed');
  const cwd = s.file('work');
  mkdirSync(cwd);
  const gone = s.ok(['new', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
  rmSync(cwd, { recursive: true });
  const failed = s.cli(['send', gone, 'fail']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /ENOENT.*work/);
  assert.deepEqual(s.pending(gone), []);
  assert.deepEqual(s.json(gone, 'status'), { state: 'idle' });
  assert.equal(s.ok(['wait', gone]), '');
  s.fake();
  const bad = s.ok(['new', '--model', 'faux/missing']).trim();
  s.ok(['send', bad, 'fail']);
  delete s.env.NODE_OPTIONS;
  rejects(s, /Unknown model/, bad);
  assert.ok(s.unlocked(bad));
  assert.match(s.cli(['clear', bad]).stderr, /busy/);
  assert.deepEqual(
    s.events(bad).map(({ time: _time, ...event }) => event),
    [{ seq: 1, type: 'error', message: 'Unknown model: faux/missing' }],
  );
  assert.equal(typeof s.events(bad)[0]?.time, 'number');
  assert.equal(s.pending(bad).length, 1);
  assert.match(s.ok(['ls']), new RegExp(`^${bad}\\tdefault\\terror\\t`, 'm'));
});

test('a metadata change that breaks the agent during the last run leaves the session idle', async (t) => {
  const s = session(t);
  s.hold('tool');
  t.after(() => rmSync(s.file('tool'), { force: true }));
  s.send('tool');
  await s.wait('tool-ready');
  const meta = JSON.parse(readFileSync(s.path('meta.json'), 'utf8'));
  writeFileSync(s.path('meta.json'), JSON.stringify({ ...meta, model: 'faux/missing' }));
  s.release('tool');
  await until(() => s.unlocked(s.id) && s.status().state !== 'running');
  assert.deepEqual(s.status(), { state: 'idle' });
  assert.equal(
    s.events().some((event) => event.type === 'error'),
    false,
  );
});

test('background retry diagnostics sanitize non-TTY runner.log output', async (t) => {
  const s = session(t);
  s.settings({ retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 } });
  s.fake([
    fauxAssistantMessage([], {
      stopReason: 'error',
      errorMessage: 'bad\x1b[31m\x07\u202e\nforged',
    }),
    fauxAssistantMessage('recovered'),
  ]);
  s.send('goal');
  await s.idle();
  const log = readFileSync(s.path('runner.log'), 'utf8');
  assert.match(log, /slopq: retry attempt 1\/1 in 0ms: bad forged/);
  for (const control of ['\x1b', '\x07', '\u202e']) assert.ok(!log.includes(control));
  assert.doesNotMatch(log, /\nforged/);
  assert.equal(
    s.events().some((event) => JSON.stringify(event).includes('slopq: retry')),
    false,
  );
  assert.equal(await s.start('last', s.id), 'recovered');
  const events = s.events();
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 0);
  const saved = s.messages().at(-1);
  assert.ok(saved?.role === 'assistant' && saved.id);
  assert.deepEqual(
    events.filter((event) => event.type === 'text_start').map((event) => event.id),
    [`${saved.id}:0`],
  );
  assert.equal(existsSync(s.path('live.json')), false);
});

test('ls reports waiting, then pending and running after a worker report arrives', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  s.markUsed(parent.id);
  s.markUsed(worker.id);
  async function stateOf(id: string) {
    return (await listSessions()).find((row) => row.id === id)?.state;
  }
  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'queued' }));
  const release = holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  assert.equal(await stateOf(worker.id), 'pending');
  assert.equal(await stateOf(parent.id), 'waiting');
  rmSync(join(sessionDir(worker.id), 'inbox', 'queued'));
  assert.equal(await stateOf(parent.id), 'idle');
  release();

  s.hold('tool');
  await send(worker.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  assert.equal(await stateOf(worker.id), 'running');
  assert.equal(await stateOf(parent.id), 'waiting');
  const workerPid = running(s.json(worker.id, 'status')).pid;

  s.hold('publish');
  s.hold('launch');
  s.release('tool');
  await s.wait('publish-ready');
  s.release('publish');
  await s.wait('launch-ready');
  assert.equal(await stateOf(worker.id), 'running');
  assert.equal(await stateOf(parent.id), 'pending');

  s.hold('final');
  s.release('launch');
  await s.wait('final-ready');
  assert.equal(await stateOf(parent.id), 'running');
  const parentPid = running(s.json(parent.id, 'status')).pid;

  s.release('final');
  await until(
    () =>
      s.json(parent.id, 'status').state === 'idle' &&
      !s.pending(parent.id).length &&
      s.unlocked(parent.id),
  );
  await until(() => !existsSync(`/proc/${parentPid}`));
  assert.equal(await stateOf(parent.id), 'idle');
  await until(
    () =>
      s.json(worker.id, 'status').state === 'idle' &&
      !s.pending(worker.id).length &&
      s.unlocked(worker.id),
  );
  await until(() => !existsSync(`/proc/${workerPid}`));
  assert.equal(await stateOf(worker.id), 'idle');
});

for (const [path, after] of [
  ['the lock-free path', 1],
  ['the directory gate', 3],
] as const) {
  test(`ls never shows idle when the owner starts a run between two reads on ${path}`, async (t) => {
    const h = localHome(t);
    const { id } = await createSession({ model: 'faux/faux-1' });
    const queued = h.path(id, 'inbox/queued');
    writeFileSync(queued, JSON.stringify({ text: 'queued' }));
    holdRunnerLock(t, h.path(id, 'lock'));
    const { readdirSync, readFileSync } = fs;
    let reads = 0;
    let gated: boolean | undefined;
    function step() {
      if (++reads !== after) return;
      gated = cp.spawnSync('flock', ['-n', h.path(id), 'true']).status === 1;
      // The order drain uses: status first, then consume the request.
      writeFileSync(
        h.path(id, 'status.json'),
        JSON.stringify({ state: 'running', runId: 'live', pid: process.pid }),
      );
      rmSync(queued);
    }
    t.mock.method(fs, 'readdirSync', ((dir: string) => {
      const names = readdirSync(dir);
      if (dir === h.path(id, 'inbox')) step();
      return names;
    }) as typeof fs.readdirSync);
    t.mock.method(fs, 'readFileSync', ((file: unknown, options?: unknown) => {
      const data = (readFileSync as (...args: unknown[]) => unknown)(file, options);
      if (file === h.path(id, 'status.json')) step();
      return data;
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    try {
      const [row] = await listSessions();
      assert.equal(gated, after === 3);
      assert.equal(row.state, 'running');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test('ls keeps a live runner running, shows a SIGKILLed runner as killed, and stops waiting', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  s.markUsed(parent.id);
  s.markUsed(worker.id);
  async function stateOf(id: string) {
    return (await listSessions()).find((row) => row.id === id)?.state;
  }
  s.hold('tool');
  await send(worker.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  assert.equal(await stateOf(worker.id), 'running');
  assert.equal(await stateOf(parent.id), 'waiting');
  const pid = running(s.json(worker.id, 'status')).pid;
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(worker.id));
  assert.equal(s.json(worker.id, 'status').state, 'running');
  assert.equal(await stateOf(worker.id), 'killed');
  assert.equal(await stateOf(parent.id), 'idle');

  const missing = await createSession({ model: 'faux/faux-1' });
  writeFileSync(
    join(sessionDir(missing.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  assert.equal(await stateOf(missing.id), 'killed');
  assert.ok(!existsSync(join(sessionDir(missing.id), 'lock')));
});

test('ls skips a session that disappears while it is being read', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const alive = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const victim = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  s.markUsed(s.id);
  s.markUsed(alive.id);
  s.markUsed(victim.id);
  const victimStatus = join(sessionDir(victim.id), 'status.json');
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((file: unknown, options?: unknown) => {
    if (file === victimStatus) {
      rmSync(sessionDir(victim.id), { recursive: true, force: true });
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return (readFile as (...args: unknown[]) => unknown)(file, options);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await listSessions()).map((row) => row.id).sort(), [alive.id, s.id].sort());
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait reports Unknown session when its session disappears', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  s.ok(['clear', s.id]);
  s.hold('observe');
  const waiter = s.start('wait', s.id);
  await s.wait('observe-ready');
  rmSync(sessionDir(s.id), { recursive: true, force: true });
  s.release('observe');
  await assert.rejects(waiter, {
    code: 1,
    stdout: '',
    stderr: new RegExp(`Unknown session: ${s.id}`),
  });
});

test('wait keeps flock helper errors instead of treating sessions as gone', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const victim = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  s.env.PATH = '';
  function check(error: unknown) {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^flock -x: spawn flock ENOENT$/);
    assert.ok(
      error.cause instanceof Error && 'code' in error.cause && error.cause.code === 'ENOENT',
    );
    return true;
  }
  await assert.rejects(wait(victim.id), check);
  assert.ok(existsSync(sessionDir(victim.id)));
});

test('a delegated spawn fails directly even when the parent is gone', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const cwd = s.file('removed');
  mkdirSync(cwd);
  const worker = await createSession({ cwd, model: 'faux/faux-1' }, loadSession(parent.id));
  rmSync(cwd, { recursive: true });
  rmSync(sessionDir(parent.id), { recursive: true });

  await assert.rejects(send(worker.id, 'delegated', { id: parent.id }), /spawn.*ENOENT/);
  assert.equal(s.pending(worker.id).length, 1);
  assert.equal(s.unlocked(worker.id), true);
});

test('a failed direct wake reports a concurrent delegated request once', async (t) => {
  const h = home(t);
  h.fake();
  withEnv(t, h.env);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const cwd = join(h.env.HOME, 'removed');
  mkdirSync(cwd);
  const worker = await createSession({ cwd }, parent);
  rmSync(cwd, { recursive: true });

  // Make the first open slower so a racing helper could otherwise take the delegated wake.
  const { open } = fsp;
  let first = true;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (first && args[0] === h.path(worker.id)) {
      first = false;
      await sleep(50);
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  let delegated: string | undefined;
  try {
    [, delegated] = await Promise.all([
      assert.rejects(send(worker.id, 'direct'), /spawn.*ENOENT/),
      send(worker.id, 'delegated', { id: parent.id }),
    ]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(delegated && h.pending(worker.id).includes(delegated));
  assert.equal(h.pending(worker.id).length, 2);
  assert.equal(h.events(worker.id).filter((event) => event.type === 'error').length, 1);
  await h.idle(parent.id);
  const reports = h.messages(parent.id).filter((message) => message.role === 'user');
  assert.equal(reports.length, 1);
  assert.match(firstText(reports[0]), /spawn.*ENOENT/);
  assert.deepEqual(reports[0].role === 'user' && reports[0].sender, {
    id: worker.id,
    reason: 'error',
  });
});

test('a detached startup report stays queued once when the parent cannot start', async (t) => {
  const h = home(t);
  h.fake();
  withEnv(t, h.env);
  const cwd = join(h.env.HOME, 'removed');
  mkdirSync(cwd);
  const parent = await createSession({ cwd, model: 'faux/faux-1' });
  const worker = await createSession({ cwd: h.env.HOME, model: 'faux/missing' }, parent);
  rmSync(cwd, { recursive: true });
  writeFileSync(h.path(worker.id, 'inbox/00-direct'), JSON.stringify({ text: 'older direct' }));

  const request = await send(worker.id, 'delegated', { id: parent.id });
  assert.ok(request);
  await until(() => h.json(worker.id, 'status').state === 'error' && h.unlocked(worker.id));
  assert.deepEqual(h.pending(worker.id), ['00-direct', request].sort());
  const parentPending = h.pending(parent.id);
  assert.equal(parentPending.length, 1);
  const report = JSON.parse(readFileSync(h.path(parent.id, `inbox/${parentPending[0]}`), 'utf8'));
  assert.match(report.text, /Unknown model/);
  assert.deepEqual(report.sender, { id: worker.id, reason: 'error' });
  assert.equal(h.unlocked(worker.id), true);
  assert.equal(h.unlocked(parent.id), true);
});

test('invalid retry settings fail before input is committed', async (t) => {
  const s = session(t);
  s.settings({ retry: { maxRetries: -1 } });
  const first = s.send('original');
  await until(() => s.status().state === 'error' && s.unlocked(s.id));
  assert.deepEqual(s.status(), {
    state: 'error',
    message: 'Invalid settings: retry.maxRetries must be a non-negative integer',
  });
  assert.deepEqual(s.pending(), [first]);
  assert.deepEqual(s.messages(), []);

  s.settings({ retry: { maxRetries: 0 } });
  const next = s.send('wake');
  await s.idle();
  assert.deepEqual(s.pending(), []);
  assert.deepEqual(
    s
      .messages()
      .filter((message) => message.role === 'user')
      .map((message) => message.requestId),
    [first, next],
  );
  assert.deepEqual(
    s.messages().map((message) => message.role),
    ['user', 'user', 'assistant'],
  );
  assert.deepEqual(s.messages().map(firstText), ['original', 'wake', 'wake']);
});

test('malformed settings leave non-combo input pending until the next send', async (t) => {
  const s = session(t);
  const path = join(s.env.XDG_CONFIG_HOME, 'slopq', 'settings.json');
  writeFileSync(path, '{"secret":"private"');
  const firstResult = s.cli(['send', s.id, 'original']);
  assert.equal(firstResult.status, 0, firstResult.stderr);
  const first = firstResult.stdout.trim();
  assert.equal(firstResult.stdout, `${first}\n`);
  assert.match(first, /^\d{13}-[0-9a-f-]{36}$/);
  assert.equal(firstResult.stderr.match(/slopq: warning:/g)?.length, 1, firstResult.stderr);
  assert.match(firstResult.stderr, /Invalid JSON in settings/);
  assert.doesNotMatch(firstResult.stderr, /private/);
  await until(() => s.unlocked(s.id));
  const status = s.status();
  assert.equal(status.state, 'error');
  const message = status.state === 'error' ? (status.message ?? '') : '';
  assert.ok(message.endsWith(`Invalid JSON in settings ${path}`), message);
  assert.doesNotMatch(message, /private/);
  assert.deepEqual(s.pending(), [first]);
  assert.deepEqual(s.messages(), []);

  writeFileSync(path, '{"combo":{"models":{"unused":false}}}');
  const next = s.send('wake');
  await s.idle();
  const messages = s.messages();
  assert.deepEqual(
    messages.filter((m) => m.role === 'user').map((m) => m.requestId),
    [first, next],
  );
  assert.deepEqual(
    messages.map((message) => message.role),
    ['user', 'user', 'assistant'],
  );
  assert.deepEqual(messages.map(firstText), ['original', 'wake', 'wake']);
});

async function parented(t: TestContext) {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  s.setParent(s.id, parent.id);
  return { s, parent };
}

function fromWorker(s: ReturnType<typeof session>, parentId: string, workerId: string) {
  return s
    .messages(parentId)
    .filter((message) => message.role === 'user' && message.sender?.id === workerId);
}

function holdWorker(s: ReturnType<typeof session>) {
  s.extension(
    'zhold.mjs',
    `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
export default api => api.on('beforeModelCall', async (_input, ctx) => {
  const hold = process.env.HOME + '/hold-' + ctx.session.id;
  if (!existsSync(hold)) return;
  writeFileSync(process.env.HOME + '/held-' + ctx.session.id, '');
  while (existsSync(hold)) await sleep(10);
});`,
  );
}

function hold(s: ReturnType<typeof session>, id: string) {
  writeFileSync(s.file(`hold-${id}`), '');
}

function releaseHold(s: ReturnType<typeof session>, id: string) {
  rmSync(s.file(`hold-${id}`), { force: true });
}

async function held(s: ReturnType<typeof session>, id: string) {
  await until(() => existsSync(s.file(`held-${id}`)));
}

function pauseStartup(s: ReturnType<typeof session>, id: string) {
  s.env.START_HOLD_ID = id;
  s.preload(`import { existsSync, writeFileSync } from 'node:fs';
if (process.argv[2] === process.env.START_HOLD_ID) {
  writeFileSync(process.env.HOME + '/started-' + process.argv[2], String(process.pid));
  const word = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 15000;
  while (existsSync(process.env.HOME + '/start-hold') && Date.now() < deadline)
    Atomics.wait(word, 0, 0, 10);
}`);
  writeFileSync(s.file('start-hold'), '');
  return async () => {
    await until(() => existsSync(s.file(`started-${id}`)));
    return Number(readFileSync(s.file(`started-${id}`), 'utf8'));
  };
}

function resumeStartup(s: ReturnType<typeof session>) {
  rmSync(s.file('start-hold'), { force: true });
}

async function nested(t: TestContext, s: ReturnType<typeof session>) {
  withEnv(t, s.env);
  const middle = await createSession({}, loadSession(s.id));
  const sub = await createSession({}, loadSession(middle.id));
  return { middle, sub };
}

function failingExtension(action: string) {
  return `import { writeFileSync } from 'node:fs';
export default api => {
  api.on('beforeModelCall', async (_input, ctx) => {
    if (ctx.session.id !== process.env.SLOPQ_FAIL_ID) return;
    writeFileSync(process.env.HOME + '/runner-pid', String(process.pid));
    ${action}
    await new Promise(resolve => setTimeout(resolve, 60000));
  });
};`;
}

function failWhenFile(name: string) {
  return `import { existsSync } from 'node:fs';
export default api => api.on('beforeModelCall', async (_input, ctx) => {
  if (ctx.session.id !== process.env.SLOPQ_FAIL_ID) return;
  setInterval(() => {
    if (existsSync(process.env.HOME + '/${name}')) throw new Error('late boom');
  }, 5);
});`;
}

async function runnerPid(s: ReturnType<typeof session>) {
  const file = s.file('runner-pid');
  await until(() => existsSync(file));
  return Number(readFileSync(file, 'utf8'));
}

async function waitGone(s: ReturnType<typeof session>, id: string, pid: number, timeout = 5000) {
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(id), timeout);
}

async function idleOf(s: ReturnType<typeof session>, id: string) {
  await until(
    () => !s.pending(id).length && s.json(id, 'status').state === 'idle' && s.unlocked(id),
  );
}

async function errorOf(s: ReturnType<typeof session>, id: string) {
  await until(() => {
    try {
      const status = s.json(id, 'status');
      return status.state === 'error' && !status.owesReport && s.unlocked(id);
    } catch {
      return false;
    }
  });
}

async function blockedOnParent(t: TestContext) {
  const { s, parent } = await parented(t);
  const gate = holdDirectoryGate(t, sessionDir(parent.id), s.env.HOME);
  await until(() => existsSync(gate.ready));
  await send(s.id, 'normal', { id: parent.id });
  await until(() => s.events().some((event) => event.type === 'run_end'));
  const { pid } = running(s.status());
  return { s, parent, pid, gate };
}

test('an error inside slopq after the parent message is saved sends one error report', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.preload(`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.argv[2] === process.env.SLOPQ_FAIL_ID)
  fs.writeFileSync(process.env.HOME + '/runner-pid', String(process.pid));
const appendFileSync = fs.appendFileSync;
fs.appendFileSync = (path, data, ...rest) => {
  if (typeof path === 'string' && path.includes('/sessions/' + process.env.SLOPQ_FAIL_ID + '/events.jsonl') && typeof data === 'string' && data.includes('"type":"run_end"'))
    throw new Error('injected event write failure');
  return appendFileSync(path, data, ...rest);
};
syncBuiltinESMExports();`);
  await send(s.id, 'task', { id: parent.id });
  const pid = await runnerPid(s);
  await waitGone(s, s.id, pid);
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'error',
  });
  assert.equal(firstText(reports[0]), 'injected event write failure');
  assert.deepEqual(s.status(), { state: 'error', message: 'injected event write failure' });
  assert.equal((await listSessions()).find((row) => row.id === s.id)?.state, 'error');
});

test('an uncaught error from an extension timer sends one error report', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.extension(
    'ztimer.mjs',
    failingExtension(`setTimeout(() => { throw new Error('timer boom'); }, 10);`),
  );
  await send(s.id, 'task', { id: parent.id });
  const pid = await runnerPid(s);
  await waitGone(s, s.id, pid);
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'error',
  });
  assert.equal(firstText(reports[0]), 'timer boom');
  assert.deepEqual(s.status(), { state: 'error', message: 'timer boom' });
  assert.equal((await listSessions()).find((row) => row.id === s.id)?.state, 'error');
});

test('an extension timer that throws at load time sends one report and does not loop', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.extension(
    'zload.mjs',
    `export default () => {};
if (process.argv[2] === process.env.SLOPQ_FAIL_ID)
  setTimeout(() => { throw new Error('load timer boom'); }, 0);`,
  );
  await send(s.id, 'task', { id: parent.id });
  await errorOf(s, s.id);
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'error',
  });
  assert.equal(firstText(reports[0]), 'load timer boom');
  assert.deepEqual(s.status(), { state: 'error', message: 'load timer boom' });
  assert.equal(s.events().filter((event) => event.type === 'error').length, 1);
});

test('an unhandled rejection sends one error report', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.extension('zreject.mjs', failingExtension(`void Promise.reject(new Error('rejection boom'));`));
  await send(s.id, 'task', { id: parent.id });
  const pid = await runnerPid(s);
  await waitGone(s, s.id, pid);
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'error',
  });
  assert.equal(firstText(reports[0]), 'rejection boom');
  assert.deepEqual(s.status(), { state: 'error', message: 'rejection boom' });
});

test('SIGTERM during a model call exits with code 1 and leaves the run killed until resumed', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.extension(
    'zhang.mjs',
    failingExtension(`writeFileSync(process.env.HOME + '/model-call-started', '');`),
  );
  writeFileSync(
    s.path('inbox/000-parent'),
    JSON.stringify({ text: 'task', sender: { id: parent.id } }),
  );
  const lockFd = fs.openSync(s.path('lock'), 'a', 0o600);
  try {
    const runner = fileURLToPath(new URL('../packages/cli/bin/runner.ts', import.meta.url));
    const child = cp.spawn(process.execPath, [runner, s.id], {
      cwd: s.env.HOME,
      env: s.env,
      stdio: ['ignore', 'ignore', 'ignore', lockFd],
    });
    const closed = once(child, 'close');
    await until(() => existsSync(s.file('model-call-started')));
    assert.equal(s.status().owesReport, true);
    child.kill('SIGTERM');
    const [code, signal] = await closed;
    assert.equal(signal, null);
    assert.equal(code, 1);
  } finally {
    fs.closeSync(lockFd);
  }
  assert.equal(s.status().state, 'running');
  assert.equal(s.status().owesReport, true);
  assert.equal((await listSessions()).find((row) => row.id === s.id)?.state, 'killed');
  rejects(s, /Previous run was killed/, s.id, ['last']);
  assert.equal(fromWorker(s, parent.id, s.id).length, 0);
  delete s.env.SLOPQ_FAIL_ID;
  await send(s.id, 'continue');
  await s.idle();
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'stop',
  });
  assert.equal(firstText(reports[0]), 'continue');
  assert.match(
    s.events().find((event) => event.type === 'error')?.message ?? '',
    /Previous run was killed/,
  );
});

for (const [label, wrapper] of [
  ['without wrapper', undefined],
  ['with wrapper', ['/bin/sh', '-c', '"$@"', 'wrapper']],
] as const) {
  test(`SIGTERM kills a running bash tool ${label} and leaves the run killed`, async (t) => {
    const s = session(t);
    withEnv(t, s.env);
    const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
    const worker = await createSession(
      { agent: 'worker', model: 'faux/faux-1', cwd: s.env.HOME },
      parent,
    );
    if (wrapper) s.settings({ bash: { wrapper } });
    s.env.NODE_OPTIONS = `--import=${new URL('./support/tools-fixture.ts', import.meta.url)}`;
    const command = `trap '' INT TERM; sleep 20 & echo "$$ $!" > pids; wait`;
    await send(worker.id, JSON.stringify(fauxToolCall('bash', { command })), { id: parent.id });
    const pidsFile = join(s.env.HOME, 'pids');
    await until(() => existsSync(pidsFile) && readFileSync(pidsFile, 'utf8').includes('\n'));
    const [shell, child] = readFileSync(pidsFile, 'utf8').trim().split(' ').map(Number);
    const { pid } = running(s.json(worker.id, 'status'));
    try {
      process.kill(pid, 'SIGTERM');
      await waitGone(s, worker.id, pid);
      assert.ok(!existsSync(`/proc/${shell}`));
      await until(() => !existsSync(`/proc/${child}`), 1000);
      assert.equal(s.json(worker.id, 'status').state, 'running');
      assert.equal(s.json(worker.id, 'status').owesReport, true);
      assert.equal((await listSessions()).find((row) => row.id === worker.id)?.state, 'killed');
      assert.equal(fromWorker(s, parent.id, worker.id).length, 0);
    } finally {
      for (const target of [-shell, shell, child]) {
        try {
          process.kill(target, 'SIGKILL');
        } catch {}
      }
    }
  });
}

test('SIGTERM while waiting for the parent gate leaves the report owed until the next send', async (t) => {
  const { s, parent, pid, gate } = await blockedOnParent(t);
  process.kill(pid, 'SIGTERM');
  await until(() => !existsSync(`/proc/${pid}`));
  await gate.release();
  assert.equal(s.json(s.id, 'status').state, 'running');
  assert.equal(s.json(s.id, 'status').owesReport, true);
  assert.equal((await listSessions()).find((row) => row.id === s.id)?.state, 'killed');
  assert.equal(fromWorker(s, parent.id, s.id).length, 0);
  await send(s.id, 'continue');
  await s.idle();
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'stop',
  });
  assert.equal(firstText(reports[0]), 'continue');
});

test('a message sent during a delayed replacement start runs once without another send', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.extension('zlatefail.mjs', failWhenFile('fail-now'));
  s.preload(`import { writeFileSync } from 'node:fs';
if (process.argv[3] === 'handover') {
  writeFileSync(process.env.HOME + '/replacement-started', '');
  const deadline = Date.now() + 400;
  while (Date.now() < deadline) {}
}`);
  const gate = holdDirectoryGate(t, sessionDir(parent.id), s.env.HOME);
  await until(() => existsSync(gate.ready));
  await send(s.id, 'normal', { id: parent.id });
  await until(() => s.events().some((event) => event.type === 'run_end'));
  s.hold('fail-now');
  await s.wait('replacement-started');
  s.release('fail-now');
  assert.equal((await listSessions()).find((row) => row.id === s.id)?.state, 'running');
  const during = await send(s.id, 'during');
  assert.ok(during);
  assert.deepEqual(s.pending(), [during]);
  await gate.release();
  await s.idle();
  const users = s.messages().filter((message) => message.role === 'user');
  assert.equal(users.filter((message) => firstText(message) === 'during').length, 1);
  assert.deepEqual(users.map(firstText), ['normal', 'during']);
  assert.equal(s.events().filter((event) => event.type === 'run_start').length, 2);
  assert.equal(existsSync(join(sessionDir(s.id), 'handover')), false);
  await idleOf(s, parent.id);
  assert.equal(fromWorker(s, parent.id, s.id).length, 1);
  assert.deepEqual(s.status(), { state: 'idle' });
});

test('a torn last line in messages.jsonl does not lose the owed report', async (t) => {
  const { s, parent } = await parented(t);
  s.hold('tool');
  await send(s.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  const { pid } = running(s.status());
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(s.id));
  appendFileSync(s.path('messages.jsonl'), Buffer.from('{"torn":"😀').subarray(0, -1));
  s.release('tool');
  await send(s.id, 'continue');
  await s.idle();
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'stop',
  });
  assert.equal(firstText(reports[0]), 'continue');
  assert.deepEqual(s.status(), { state: 'idle' });
});

test('normal, interrupted and model-error worker reports are unchanged', async (t) => {
  const { s, parent } = await parented(t);
  await send(s.id, 'normal', { id: parent.id });
  await s.idle();
  await idleOf(s, parent.id);
  assert.deepEqual(s.status(), { state: 'idle' });
  assert.deepEqual(
    fromWorker(s, parent.id, s.id).map(
      (message) => message.role === 'user' && [firstText(message), message.sender?.reason],
    ),
    [['normal', 'stop']],
  );

  await send(s.id, 'live-long', { id: parent.id });
  await s.idle();
  await idleOf(s, parent.id);
  assert.deepEqual(
    fromWorker(s, parent.id, s.id)
      .slice(-1)
      .map((message) => message.role === 'user' && [firstText(message), message.sender?.reason]),
    [['live failed', 'error']],
  );
  assert.deepEqual(s.status(), { state: 'idle' });

  s.hold('tool');
  await send(s.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  s.ok(['interrupt', s.id]);
  await s.wait('aborted');
  s.release('tool');
  await s.idle();
  await idleOf(s, parent.id);
  assert.deepEqual(s.status(), { state: 'idle' });
  assert.deepEqual(
    fromWorker(s, parent.id, s.id).map(
      (message) => message.role === 'user' && [firstText(message), message.sender?.reason],
    ),
    [
      ['normal', 'stop'],
      ['live failed', 'error'],
      ['', 'aborted'],
    ],
  );
});

test('a user message to a worker that owes nothing sends no report', async (t) => {
  const { s, parent } = await parented(t);
  await send(s.id, 'direct');
  await s.idle();
  assert.equal(s.messages().length, 2);
  assert.equal(fromWorker(s, parent.id, s.id).length, 0);
  assert.deepEqual(s.status(), { state: 'idle' });
});

test('two parent messages in one drain send one report', async (t) => {
  const { s, parent } = await parented(t);
  s.hold('tool');
  await send(s.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  const second = await send(s.id, 'second', { id: parent.id });
  await s.wait(`steer-${second}`);
  s.release('tool');
  await s.idle();
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'stop',
  });
  assert.deepEqual(
    s
      .messages()
      .filter((message) => message.role === 'user')
      .map(firstText),
    ['tool', 'second'],
  );
});

test('a report to a deleted parent forgets the debt and keeps the first error', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.extension(
    'ztimer.mjs',
    failingExtension(`setTimeout(() => { throw new Error('timer boom'); }, 10);`),
  );
  rmSync(sessionDir(parent.id), { recursive: true, force: true });
  await send(s.id, 'task', { id: parent.id });
  const pid = await runnerPid(s);
  await waitGone(s, s.id, pid);
  assert.deepEqual(s.status(), {
    state: 'error',
    message: 'timer boom',
  });
});

test('two user messages in a row to a worker whose parent is gone end idle', async (t) => {
  const { s, parent } = await parented(t);
  s.hold('tool');
  await send(s.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  const { pid } = running(s.status());
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(s.id));
  s.release('tool');
  rmSync(sessionDir(parent.id), { recursive: true, force: true });
  await send(s.id, 'one');
  await until(() => {
    try {
      return (
        s.json(s.id, 'status').state !== 'running' &&
        s.unlocked(s.id) &&
        s.messages().filter((message) => message.role === 'user').length >= 2
      );
    } catch {
      return false;
    }
  }, 5000);
  assert.deepEqual(s.status(), { state: 'idle' });
  await send(s.id, 'two');
  await s.idle();
  assert.deepEqual(s.status(), { state: 'idle' });
  assert.deepEqual(
    s
      .messages()
      .filter((message) => message.role === 'user')
      .map(firstText),
    ['tool', 'one', 'two'],
  );
  assert.equal(
    s
      .events()
      .some((event) => event.type === 'error' && /Unknown session/.test(event.message ?? '')),
    false,
  );
});

test('an undeliverable report to an existing parent stays owed in the error status', async (t) => {
  const { s, parent } = await parented(t);
  s.hold('tool');
  await send(s.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  const { pid } = running(s.status());
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(s.id));
  s.release('tool');
  rmSync(join(sessionDir(parent.id), 'inbox'), { recursive: true, force: true });
  await send(s.id, 'continue');
  await until(() => {
    try {
      const status = s.status();
      return (
        status.state !== 'running' &&
        s.unlocked(s.id) &&
        s.messages().filter((message) => message.role === 'user').length >= 2
      );
    } catch {
      return false;
    }
  }, 5000);
  const status = s.status();
  assert.equal(status.state, 'error');
  assert.match(status.state === 'error' ? (status.message ?? '') : '', /ENOENT/);
  assert.equal(status.owesReport, true);
});

test('a kill between the message and the debt write keeps the report owed', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.env.SLOPQ_PARENT_ID = parent.id;
  s.preload(`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const appendFileSync = fs.appendFileSync;
let killed = false;
fs.appendFileSync = (path, data, ...rest) => {
  const result = appendFileSync(path, data, ...rest);
  if (!killed && process.argv[2] === process.env.SLOPQ_FAIL_ID && typeof path === 'string' && path.endsWith('/messages.jsonl') && typeof data === 'string' && data.includes('"sender":{"id":"' + process.env.SLOPQ_PARENT_ID + '"')) {
    killed = true;
    process.kill(process.pid, 'SIGKILL');
  }
  return result;
};
syncBuiltinESMExports();`);
  const request = await send(s.id, 'task', { id: parent.id });
  let pid = 0;
  await until(() => {
    try {
      const status = s.json(s.id, 'status');
      if (status.state !== 'running') return false;
      pid = status.pid;
      return true;
    } catch {
      return false;
    }
  });
  await waitGone(s, s.id, pid);
  assert.ok(request);
  assert.ok(s.pending().includes(request));
  await send(s.id, 'continue');
  await s.idle();
  await idleOf(s, parent.id);
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'stop',
  });
  assert.equal(firstText(reports[0]), 'continue');
  assert.deepEqual(s.status(), { state: 'idle' });
});

test('a late timer after the run exits the runner without a replacement', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_FAIL_ID = s.id;
  s.extension(
    'zlate.mjs',
    `import { writeFileSync } from 'node:fs';
export default api => api.on('beforeModelCall', async (_input, ctx) => {
  if (ctx.session.id !== process.env.SLOPQ_FAIL_ID) return;
  writeFileSync(process.env.HOME + '/runner-pid', String(process.pid));
  setInterval(() => { throw new Error('late timer'); }, 1000);
});`,
  );
  await send(s.id, 'quick');
  await s.idle();
  const pid = await runnerPid(s);
  await waitGone(s, s.id, pid, 5000);
  assert.deepEqual(s.status(), { state: 'idle' });
  assert.equal(fromWorker(s, parent.id, s.id).length, 0);
});

test('clear drops an owed report', async (t) => {
  const { s, parent } = await parented(t);
  s.hold('tool');
  await send(s.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  const { pid } = running(s.status());
  assert.equal(s.status().owesReport, true);
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(s.id));
  s.release('tool');
  s.ok(['clear', s.id]);
  assert.deepEqual(s.status(), { state: 'idle' });
  await send(s.id, 'after clear');
  await s.idle();
  assert.equal(fromWorker(s, parent.id, s.id).length, 0);
  assert.deepEqual(s.status(), { state: 'idle' });
});

test('an error worker retry defers the middle report while the retry runner starts', async (t) => {
  const s = session(t);
  holdWorker(s);
  const { middle, sub } = await nested(t, s);
  writeFileSync(
    join(sessionDir(sub.id), 'status.json'),
    JSON.stringify({ state: 'error', message: 'old startup failure' }),
  );
  const started = pauseStartup(s, sub.id);
  t.after(() => resumeStartup(s));
  await send(sub.id, 'sub answer', { id: middle.id });
  await started();
  assert.equal(s.json(sub.id, 'status').state, 'error');
  assert.equal(s.pending(sub.id).length, 1);

  await send(middle.id, 'middle start', { id: s.id });
  await idleOf(s, middle.id);
  assert.deepEqual(s.pending(s.id), []);
  assert.equal(fromWorker(s, s.id, middle.id).length, 0);
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle', owesReport: true });

  resumeStartup(s);
  await idleOf(s, sub.id);
  await idleOf(s, middle.id);
  await s.idle();
  await idleOf(s, middle.id);

  const reports = fromWorker(s, s.id, middle.id);
  assert.equal(reports.length, 1);
  assert.equal(firstText(reports[0]), `[worker ${sub.id} stop] sub answer`);
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle' });
});

test('a sub runner killed at startup does not defer the middle report forever', async (t) => {
  const s = session(t);
  const { middle, sub } = await nested(t, s);
  const started = pauseStartup(s, sub.id);
  t.after(() => resumeStartup(s));
  await send(sub.id, 'sub task', { id: middle.id });
  const pid = await started();
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(sub.id));
  assert.deepEqual(s.json(sub.id, 'status'), { state: 'idle' });
  assert.equal(s.pending(sub.id).length, 1);
  assert.equal((await listSessions()).find((row) => row.id === sub.id)?.state, 'pending');
  resumeStartup(s);

  await send(middle.id, 'middle start', { id: s.id });
  await idleOf(s, middle.id);
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle' });
  await s.idle();
  await idleOf(s, middle.id);

  const reports = fromWorker(s, s.id, middle.id);
  assert.equal(reports.length, 1);
  assert.equal(firstText(reports[0]), 'middle start');
});

test('a corrupt worker metadata does not block the middle report', async (t) => {
  const s = session(t);
  const { middle, sub } = await nested(t, s);
  const grandchild = await createSession({}, loadSession(sub.id));
  writeFileSync(join(sessionDir(grandchild.id), 'meta.json'), '{');
  await send(middle.id, 'middle start', { id: s.id });
  await idleOf(s, middle.id);
  await s.idle();
  await idleOf(s, middle.id);

  const reports = fromWorker(s, s.id, middle.id);
  assert.equal(reports.length, 1);
  assert.equal(firstText(reports[0]), 'middle start');
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle' });
});

test('a killed sub resumed with a plain send reports through the middle once', async (t) => {
  const s = session(t);
  holdWorker(s);
  const { middle, sub } = await nested(t, s);
  hold(s, sub.id);
  await send(sub.id, 'sub task', { id: middle.id });
  await held(s, sub.id);
  await send(middle.id, 'middle start', { id: s.id });
  await idleOf(s, middle.id);
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle', owesReport: true });
  const { pid } = running(s.json(sub.id, 'status'));
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(sub.id));
  releaseHold(s, sub.id);

  await send(sub.id, 'continue');
  await idleOf(s, sub.id);
  await idleOf(s, middle.id);
  await s.idle();
  await idleOf(s, middle.id);

  assert.equal(fromWorker(s, middle.id, sub.id).length, 1);
  const reports = fromWorker(s, s.id, middle.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: middle.id,
    reason: 'stop',
  });
  assert.equal(firstText(reports[0]), `[worker ${sub.id} stop] continue`);
  assert.deepEqual(s.json(sub.id, 'status'), { state: 'idle' });
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle' });
});

test('a middle worker waits for two subs that finish at different times', async (t) => {
  const s = session(t);
  holdWorker(s);
  const { middle, sub } = await nested(t, s);
  const second = await createSession({}, loadSession(middle.id));
  hold(s, sub.id);
  hold(s, second.id);
  await send(sub.id, 'one', { id: middle.id });
  await held(s, sub.id);
  await send(second.id, 'two', { id: middle.id });
  await held(s, second.id);
  await send(middle.id, 'middle start', { id: s.id });
  await idleOf(s, middle.id);
  assert.deepEqual(s.pending(s.id), []);
  assert.equal(fromWorker(s, s.id, middle.id).length, 0);
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle', owesReport: true });

  releaseHold(s, sub.id);
  await idleOf(s, sub.id);
  await until(() =>
    s
      .messages(middle.id)
      .some((message) => message.role === 'user' && message.sender?.id === sub.id),
  );
  await idleOf(s, middle.id);
  assert.deepEqual(s.pending(s.id), []);
  assert.equal(fromWorker(s, s.id, middle.id).length, 0);
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle', owesReport: true });

  releaseHold(s, second.id);
  await idleOf(s, second.id);
  await idleOf(s, middle.id);
  await s.idle();
  await idleOf(s, middle.id);

  const reports = fromWorker(s, s.id, middle.id);
  assert.equal(reports.length, 1);
  assert.equal(firstText(reports[0]), `[worker ${second.id} stop] two`);
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle' });
  assert.deepEqual(s.json(sub.id, 'status'), { state: 'idle' });
  assert.deepEqual(s.json(second.id, 'status'), { state: 'idle' });
});

test('a sub messaged directly by a person owes nothing and does not defer the report', async (t) => {
  const s = session(t);
  holdWorker(s);
  const { middle, sub } = await nested(t, s);
  hold(s, sub.id);
  await send(sub.id, 'direct');
  await held(s, sub.id);
  assert.equal(s.json(sub.id, 'status').owesReport, undefined);

  await send(middle.id, 'middle start', { id: s.id });
  await idleOf(s, middle.id);
  await s.idle();
  const reports = fromWorker(s, s.id, middle.id);
  assert.equal(reports.length, 1);
  assert.equal(firstText(reports[0]), 'middle start');
  assert.deepEqual(s.json(middle.id, 'status'), { state: 'idle' });

  releaseHold(s, sub.id);
  await idleOf(s, sub.id);
  assert.equal(fromWorker(s, s.id, middle.id).length, 1);
  assert.equal(
    s
      .messages(middle.id)
      .filter((message) => message.role === 'user' && message.sender?.id === sub.id).length,
    0,
  );
});

test('a worker report queued after the last turn defers the middle report', async (t) => {
  const { s, parent } = await parented(t);
  s.env.SLOPQ_ID = s.id;
  s.preload(`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { appendFileSync } = fs;
let done = false;
fs.appendFileSync = (path, data, ...rest) => {
  appendFileSync(path, data, ...rest);
  if (done || !String(path).includes(process.env.SLOPQ_ID + '/events.jsonl')) return;
  if (!String(data).includes('"type":"run_end"')) return;
  done = true;
  const request = { text: 'late', sender: { id: 'sub', reason: 'stop' } };
  fs.writeFileSync(path.replace('events.jsonl', 'inbox/0-report'), JSON.stringify(request));
};
syncBuiltinESMExports();`);
  await send(s.id, 'task', { id: parent.id });
  await s.idle();
  await idleOf(s, parent.id);
  assert.deepEqual(fromWorker(s, parent.id, s.id).map(firstText), ['[worker sub stop] late']);
});

test('a middle worker defers while its sub waits for its own worker', async (t) => {
  const s = session(t);
  holdWorker(s);
  const { middle, sub } = await nested(t, s);
  const leaf = await createSession({}, loadSession(sub.id));
  hold(s, leaf.id);
  await send(leaf.id, 'deep', { id: sub.id });
  await held(s, leaf.id);
  await send(sub.id, 'sub start', { id: middle.id });
  await idleOf(s, sub.id);
  await send(middle.id, 'middle start', { id: s.id });
  await idleOf(s, middle.id);
  assert.equal(fromWorker(s, s.id, middle.id).length, 0);

  releaseHold(s, leaf.id);
  for (const id of [leaf.id, sub.id, middle.id, s.id]) await idleOf(s, id);
  assert.deepEqual(fromWorker(s, s.id, middle.id).map(firstText), [
    `[worker ${sub.id} stop] [worker ${leaf.id} stop] deep`,
  ]);
});

test('a malformed inbox request does not replace the worker error report', async (t) => {
  const { s, parent } = await parented(t);
  writeFileSync(s.path('inbox/0-bad'), JSON.stringify({ text: 42 }));
  await send(s.id, 'task', { id: parent.id });
  await until(() => s.unlocked(s.id));
  assert.deepEqual(s.status(), { state: 'error', message: 'Expected prompt text' });
  await errorOf(s, s.id);
  await idleOf(s, parent.id);
  const errors = s.events().filter((event) => event.type === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.type === 'error' && errors[0].message, 'Expected prompt text');
  const reports = fromWorker(s, parent.id, s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'error',
  });
  assert.equal(firstText(reports[0]), 'Expected prompt text');
});
