import assert from 'node:assert/strict';
import cp from 'node:child_process';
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
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters as plain } from 'node:util';

import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { listSessions, send, wait } from '../packages/cli/src/runner.ts';
import { createSession, loadSession, sessionDir } from '../packages/cli/src/session.ts';
import { Transcript } from '../packages/extensions/tui/src/transcript.ts';
import { firstText, holdRunnerLock, home, localHome, until, withEnv } from './support/home.ts';
import { session, running, rejects } from './support/runner-helpers.ts';

test('crash during tool: repair torn logs, skip committed IDs, preserve unconsumed requests, never resume effects', async (t) => {
  const s = session(t);
  s.hold('tool');
  const first = s.send('tool');
  await s.wait('tool-ready');
  const queued = s.send('pending');
  await s.wait(`steer-${queued}`);
  const waiter = assert.rejects(s.start('wait', s.id), {
    code: 1,
    stdout: '',
    stderr: /Previous run crashed/,
  });
  await s.wait('wait-busy');
  process.kill(running(s.status()).pid, 'SIGKILL');
  await waiter;
  await until(() => s.unlocked(s.id));
  s.release('tool');
  rejects(s, /Previous run crashed/, s.id, ['last']);
  assert.deepEqual(s.pending(), [queued]);
  // Also simulate a crash between the history append and inbox unlink.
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
  assert.match(s.events().find((e) => e.type === 'error')?.message ?? '', /Previous run crashed/);
  assert.deepEqual(
    s.events().map((e) => e.seq),
    s.events().map((_, i) => i + 1),
  );
});

test('failed launch after a crash marks dead calls and clears reasoning', async (t) => {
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

test('ls keeps a live runner running, shows a SIGKILLed runner as error, and stops waiting', async (t) => {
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
  assert.equal(await stateOf(worker.id), 'error');
  assert.equal(await stateOf(parent.id), 'idle');

  const missing = await createSession({ model: 'faux/faux-1' });
  writeFileSync(
    join(sessionDir(missing.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  assert.equal(await stateOf(missing.id), 'error');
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
