import assert from 'node:assert/strict';
import fs, { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';

import { clear, createSlopq } from '../packages/cli/src/api.ts';
import { listSessions, readSessionState, send, wait } from '../packages/cli/src/runner.ts';
import {
  createSession,
  loadSession,
  type SessionMessage,
  sessionDir,
} from '../packages/cli/src/session.ts';
import {
  firstText,
  holdRunnerLock,
  home,
  localHome,
  until,
  withEnv,
  wrapFlock,
} from './support/home.ts';
import { session, gate } from './support/runner-helpers.ts';

function flockPids(file: string) {
  return existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(Number)
    : [];
}

async function waitForFlock(file: string, match: (pids: number[]) => boolean) {
  await until(() => match(flockPids(file)));
}

function armFlockProbe(h: ReturnType<typeof home>, target: string, name: string) {
  const pids = join(h.env.HOME, `${name}-pids`);
  h.env.WAIT_TARGET = target;
  wrapFlock(
    h,
    `${name}-probe`,
    `if test -e "$HOME/${name}-armed" && test "$1" = "-x" && test "$(readlink /proc/self/fd/3)" = "$WAIT_TARGET"; then echo $PPID >> ${JSON.stringify(pids)}; fi`,
  );
  writeFileSync(join(h.env.HOME, `${name}-armed`), '');
  return pids;
}

test('send behind an idle waiter wakes its own runner and commits once', async (t) => {
  const s = session(t);
  const first = s.send('first');
  await s.idle();
  s.hold('observe');
  const waiter = s.start('wait', s.id);
  await s.wait('observe-ready');
  s.hold('contend');
  const sender = s.start('send', s.id, 'second');
  await s.wait('send-blocked');
  assert.deepEqual(s.pending(), []);
  s.release('observe');
  assert.equal(await waiter, '');
  const second = await sender;
  await s.idle();
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map((m) => m.requestId),
    [first, second],
  );
});

test('a probe surviving SIGKILL of the observer keeps send behind the directory gate', async (t) => {
  const s = session(t);
  s.ok(['clear', s.id]); // Create the runner lock without starting a runner.
  s.hold('probe');
  let helper: string | undefined;
  let sender: Promise<string>;
  try {
    await assert.rejects(s.start('wait', s.id), { signal: 'SIGKILL' });
    helper = readFileSync(s.file('probe-ready'), 'utf8').trim();
    s.hold('contend');
    sender = s.start('send', s.id, 'after kill');
    await until(() => existsSync(s.file('send-blocked')) || s.pending().length);
    assert.ok(
      existsSync(s.file('send-blocked')),
      'sender acquired the gate while the probe was still held',
    );
    assert.deepEqual(s.pending(), []);
    assert.ok(existsSync(`/proc/${helper}`));
  } finally {
    s.release('probe');
    if (helper) await until(() => !existsSync(`/proc/${helper}`));
  }
  const request = await sender;
  await s.idle();
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map((m) => m.requestId),
    [request],
  );
});

test('an idle parent waiter stays for a future worker report', async (t) => {
  const s = session(t, 'orchestrator');
  s.env.NODE_OPTIONS = `${gate} --import=${new URL('./support/tools-fixture.ts', import.meta.url)}`;
  const first = s.send(
    JSON.stringify(fauxToolCall('worker', { task: 'assigned task', model: 'faux/faux-1' })),
  );
  await s.idle();
  await s.wait('ready');
  const worker = firstText(s.messages().at(-1));
  s.hold('observe');
  const waiter = s.start('wait', s.id);
  await s.wait('observe-ready');
  s.hold('contend');
  s.hold('release');
  await s.wait(`${worker}-blocked`);
  assert.deepEqual(s.pending(), []);
  s.release('observe');
  assert.equal(await waiter, '');
  // The report must already be handled, rather than arriving after wait returns.
  const users = s.messages().filter((m) => m.role === 'user');
  assert.equal(users.length, 2);
  assert.equal(users[0].requestId, first);
  assert.match(firstText(users[1]), /^done/);
  assert.deepEqual(users[1].role === 'user' && users[1].sender, {
    id: worker,
    reason: 'stop',
  });
  assert.equal(await s.start('result', s.id), 'ack');
  assert.equal(await s.start('wait', worker), '');
  await s.idle();
});

test('readSessionState follows worker links, skips dangling links and honors parentId', async (t) => {
  const h = localHome(t);
  const root = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  function state() {
    return readSessionState(root, { nonblocking: true });
  }

  assert.equal(await state(), 'idle');

  const worker = await createSession({}, loadSession(root.id));
  writeFileSync(
    join(sessionDir(worker.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'worker', pid: process.pid }),
  );
  const release = holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  assert.equal(await state(), 'waiting');
  release();
  writeFileSync(join(sessionDir(worker.id), 'status.json'), JSON.stringify({ state: 'idle' }));

  const nested = await createSession({}, loadSession(worker.id));
  writeFileSync(
    join(sessionDir(nested.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'nested', pid: process.pid }),
  );
  holdRunnerLock(t, join(sessionDir(nested.id), 'lock'));
  assert.equal(await state(), 'waiting');

  rmSync(sessionDir(nested.id), { recursive: true });
  writeFileSync(join(sessionDir(worker.id), 'workers', 'invalid'), '');
  assert.equal(await state(), 'idle');

  const other = await createSession({ model: 'faux/faux-1' });
  const misplaced = await createSession({}, loadSession(other.id));
  fs.symlinkSync(`../../${misplaced.id}`, join(sessionDir(root.id), 'workers', misplaced.id));
  writeFileSync(
    join(sessionDir(misplaced.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'misplaced', pid: process.pid }),
  );
  holdRunnerLock(t, join(sessionDir(misplaced.id), 'lock'));
  assert.equal(await state(), 'idle');

  rmSync(sessionDir(worker.id), { recursive: true });
  assert.equal(await state(), 'idle');
});

test('wait includes active workers for CLI and client until the parent handles the report', async (t) => {
  const s = session(t, 'orchestrator');
  withEnv(t, s.env);
  s.env.NODE_OPTIONS = `${gate} --import=${new URL('./support/tools-fixture.ts', import.meta.url)}`;
  s.send(JSON.stringify(fauxToolCall('worker', { task: 'assigned task', model: 'faux/faux-1' })));
  await s.idle();
  await s.wait('ready');
  const worker = firstText(s.messages().at(-1));
  assert.equal(s.json(worker, 'status').state, 'running');
  const pids = armFlockProbe(s, sessionDir(s.id), 'wait-workers');

  let cliReturned = false;
  let clientReturned = false;
  const cliWaiter = s.start('wait', s.id).then((value) => {
    cliReturned = true;
    return value;
  });
  const clientWaiter = createSlopq()
    .wait(s.id)
    .then(() => {
      clientReturned = true;
    });
  await waitForFlock(
    pids,
    (list) => list.includes(process.pid) && list.some((pid) => pid !== process.pid),
  );
  const returnedWhileWorkerRan = [cliReturned, clientReturned];
  s.hold('release');
  await Promise.all([cliWaiter, clientWaiter]);

  assert.deepEqual(returnedWhileWorkerRan, [false, false]);
  assert.equal(await s.start('result', s.id), 'ack');
  assert.equal(s.json(worker, 'status').state, 'idle');
});

test('wait and ls include a running grandchild below an idle worker', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  s.env.NODE_OPTIONS = `${gate} --import=${new URL('./support/tools-fixture.ts', import.meta.url)}`;
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  const grandchild = await createSession({}, loadSession(worker.id));
  await send(grandchild.id, 'assigned task', { id: worker.id });
  await s.wait('ready');

  async function stateOf(id: string) {
    return (await listSessions()).find((row) => row.id === id)?.state;
  }
  const before = [await stateOf(grandchild.id), await stateOf(worker.id), await stateOf(parent.id)];
  const pids = armFlockProbe(s, sessionDir(grandchild.id), 'wait-grandchild');
  let returned = false;
  let scopedReturned = false;
  const waiter = s.start('wait', parent.id).then((value) => {
    returned = true;
    return value;
  });
  const scopedWaiter = createSlopq(loadSession(parent.id))
    .wait(worker.id)
    .then(() => {
      scopedReturned = true;
    });
  await waitForFlock(
    pids,
    (list) => list.includes(process.pid) && list.some((pid) => pid !== process.pid),
  );
  const returnedWhileGrandchildRan = [returned, scopedReturned];
  s.hold('release');
  await Promise.all([waiter, scopedWaiter]);

  assert.deepEqual(before, ['running', 'waiting', 'waiting']);
  assert.deepEqual(returnedWhileGrandchildRan, [false, false]);
  assert.equal(s.json(grandchild.id, 'status').state, 'idle');
  assert.equal(s.json(worker.id, 'status').state, 'idle');
  assert.equal(await s.start('result', worker.id), 'ack');
  const workerMessages = readFileSync(join(sessionDir(worker.id), 'messages.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as SessionMessage);
  const workerReport = workerMessages.at(-2);
  assert.ok(workerReport?.role === 'user');
  assert.match(firstText(workerReport), /^done/);
  assert.deepEqual(workerReport.sender, { id: grandchild.id, reason: 'stop' });
});

test('wait ignores worker failures and killed runs but preserves the parent error', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  s.markUsed(parent.id);
  const client = createSlopq();
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(
    join(sessionDir(worker.id), 'status.json'),
    JSON.stringify({ state: 'error', message: 'worker failed' }),
  );
  await client.wait(parent.id);

  const grandchild = await createSession({}, loadSession(worker.id));
  writeFileSync(
    join(sessionDir(grandchild.id), 'inbox', 'queued'),
    JSON.stringify({ text: 'work' }),
  );
  holdRunnerLock(t, join(sessionDir(grandchild.id), 'lock'));
  const states = new Map((await listSessions()).map(({ id, state }) => [id, state]));
  assert.equal(states.get(worker.id), 'error');
  assert.equal(states.get(parent.id), 'idle');
  await client.wait(parent.id);

  writeFileSync(
    join(sessionDir(worker.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'killed', pid: 999999 }),
  );
  assert.equal((await listSessions()).find((row) => row.id === worker.id)?.state, 'killed');
  await assert.rejects(client.wait(worker.id), /Previous run was killed/);
  await client.wait(parent.id);

  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'work' }));
  holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  writeFileSync(
    join(sessionDir(parent.id), 'status.json'),
    JSON.stringify({ state: 'error', message: 'parent failed' }),
  );
  await assert.rejects(client.wait(parent.id), /parent failed/);
});

test('wait ignores an orphaned worker inbox but the worker itself still fails', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  s.markUsed(parent.id);
  const client = createSlopq();
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'work' }));
  const states = new Map((await listSessions()).map(({ id, state }) => [id, state]));
  assert.equal(states.get(worker.id), 'pending');
  assert.equal(states.get(parent.id), 'idle');
  await client.wait(parent.id);
  await assert.rejects(client.wait(worker.id), /Queued messages are not being processed/);
});

test('wait carries a live grandchild through an orphaned pending worker', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  const grandchild = await createSession({}, loadSession(worker.id));
  s.markUsed(parent.id);
  s.markUsed(grandchild.id);
  const client = createSlopq();
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'work' }));
  writeFileSync(
    join(sessionDir(grandchild.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const release = holdRunnerLock(t, join(sessionDir(grandchild.id), 'lock'));
  async function stateOf(id: string) {
    return (await listSessions()).find((row) => row.id === id)?.state;
  }
  const before = [await stateOf(grandchild.id), await stateOf(worker.id), await stateOf(parent.id)];
  const pids = armFlockProbe(s, sessionDir(parent.id), 'wait-orphaned');
  let returned = false;
  const waiter = client.wait(parent.id).then(() => {
    returned = true;
  });
  await waitForFlock(pids, (list) => list.filter((pid) => pid === process.pid).length >= 2);
  const returnedWhileGrandchildRan = returned;
  writeFileSync(join(sessionDir(grandchild.id), 'status.json'), JSON.stringify({ state: 'idle' }));
  release();
  await waiter;

  assert.deepEqual(
    { before, returnedWhileGrandchildRan },
    { before: ['running', 'pending', 'waiting'], returnedWhileGrandchildRan: false },
  );
  assert.deepEqual(
    [await stateOf(grandchild.id), await stateOf(worker.id), await stateOf(parent.id)],
    ['idle', 'pending', 'idle'],
  );
});

test('wait rechecks a new grandchild before returning', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  const grandchild = await createSession({}, loadSession(worker.id));
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(
    join(sessionDir(grandchild.id), 'inbox', 'queued'),
    JSON.stringify({ text: 'work' }),
  );
  holdRunnerLock(t, join(sessionDir(grandchild.id), 'lock'));

  const readDir = fsp.readdir;
  let sessionReads = 0;
  t.mock.method(fsp, 'readdir', (async (dir: string) => {
    if (dir === join(sessionDir(worker.id), 'workers') && ++sessionReads === 1) return [];
    return readDir(dir);
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  const pids = armFlockProbe(s, sessionDir(parent.id), 'wait-recheck');
  let returned = false;
  const waiter = createSlopq()
    .wait(parent.id)
    .then(() => {
      returned = true;
    });
  try {
    await until(() => sessionReads >= 2);
    await waitForFlock(pids, (list) => list.filter((pid) => pid === process.pid).length >= 2);
    const returnedBeforeDelete = returned;
    rmSync(sessionDir(grandchild.id), { recursive: true, force: true });
    await waiter;
    assert.equal(returnedBeforeDelete, false);
  } finally {
    rmSync(sessionDir(grandchild.id), { recursive: true, force: true });
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait compares session IDs for a new worker before its first message', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  const readDir = fsp.readdir;
  let sessionReads = 0;
  t.mock.method(fsp, 'readdir', (async (dir: string) => {
    if (dir === join(sessionDir(parent.id), 'workers') && ++sessionReads === 1) return [];
    return readDir(dir);
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  try {
    await createSlopq().wait(parent.id);
    assert.equal(sessionReads, 4);
    assert.deepEqual(s.pending(worker.id), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait does not reuse a snapshot across clear', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('old'))}\n`,
  );
  const readDir = fsp.readdir;
  let sessionReads = 0;
  t.mock.method(fsp, 'readdir', (async (dir: string) => {
    if (dir === join(sessionDir(parent.id), 'workers') && ++sessionReads === 2)
      await clear(parent.id);
    return readDir(dir);
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  try {
    await createSlopq().wait(parent.id);
    assert.equal(sessionReads, 4);
    assert.equal(readFileSync(join(sessionDir(parent.id), 'messages.jsonl'), 'utf8'), '');
    assert.equal(s.events(parent.id).at(-1)?.type, 'clear');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait rechecks the tree if the root changed after both snapshots', async (t) => {
  const h = localHome(t);
  const { id } = await createSession({ model: 'faux/faux-1' });
  const { stat } = fsp;
  let markers = 0;
  t.mock.method(fsp, 'stat', (async (path: string) => {
    const result = await stat(path);
    if (path === h.path(id, 'events.jsonl') && ++markers === 2) await clear(id);
    return result;
  }) as typeof fsp.stat);
  syncBuiltinESMExports();
  try {
    await wait(id);
    assert.equal(markers, 6); // Two snapshots and a gated root check, twice.
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait rejects when its signal aborts, including while it sleeps', async (t) => {
  localHome(t);
  const { id } = await createSession({ model: 'faux/faux-1' });
  holdRunnerLock(t, join(sessionDir(id), 'lock'));
  const controller = new AbortController();
  const waiter = createSlopq().wait(id, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(waiter, { name: 'AbortError' });
});

test('wait tolerates a worker deleted while it is active', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'work' }));
  holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  const pids = armFlockProbe(s, sessionDir(parent.id), 'wait-deleted');
  let returned = false;
  const waiter = createSlopq()
    .wait(parent.id)
    .then(() => {
      returned = true;
    });
  await waitForFlock(pids, (list) => list.filter((pid) => pid === process.pid).length >= 2);
  const returnedBeforeDelete = returned;
  rmSync(sessionDir(worker.id), { recursive: true, force: true });
  await waiter;
  assert.equal(returnedBeforeDelete, false);
});
