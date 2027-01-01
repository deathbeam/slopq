import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import { createSlopq } from '../packages/cli/src/api.ts';
import { createEventWriter, lastRecord } from '../packages/cli/src/log.ts';
import { type ListSessionsOptions, listSessions } from '../packages/cli/src/runner.ts';
import { createSession, cwdKey, loadSession, sessionDir } from '../packages/cli/src/session.ts';
import { bin, holdRunnerLock, home, localHome, scriptSync } from './support/home.ts';
import { assistantUsage, lines } from './support/transcript-fixture.ts';

async function createUsedSession(...args: Parameters<typeof createSession>) {
  const session = await createSession(...args);
  createEventWriter(sessionDir(session.id))({ type: 'clear' });
  return session;
}

test('ls orders status and event activity, shows one line of the first committed prompt and resets on clear', async (t) => {
  const { env, ok, path } = home(t);
  const cwd = join(env.HOME, 'a\tb\nc');
  mkdirSync(cwd);
  const first = ok(['new', '--agent', 'worker', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/faux-1']).trim();
  createEventWriter(path(first))({ type: 'clear' });
  createEventWriter(path(second))({ type: 'clear' });
  const history = path(first, 'messages.jsonl');
  assert.deepEqual(lastRecord(history), { record: undefined, end: 0, torn: false });
  function user(text: string) {
    return JSON.stringify({ role: 'user', content: [{ type: 'text', text }] });
  }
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
  assert.equal(ok(['ls']), `${other}${worker}Hello world ${'😀'.repeat(67)}…\n`);
  ok(['clear', first]);
  const cleared = ok(['ls']).split('\n')[0].split('\t');
  assert.equal(cleared[0], first);
  assert.match(cleared[3], /^\d+s$/);
  assert.equal(cleared[5], '');
});

test('ls shows a corrupt status as error and keeps other sessions visible', async (t) => {
  const { ok, path } = localHome(t);
  const parent = await createUsedSession({ model: 'faux/faux-1' });
  const healthy = await createUsedSession({ model: 'faux/faux-1' });
  const damagedWorker = await createUsedSession({}, loadSession(parent.id));
  const damaged = await createUsedSession({ model: 'faux/faux-1' });
  const missing = await createUsedSession({ model: 'faux/faux-1' });
  writeFileSync(path(damagedWorker.id, 'status.json'), '{');
  writeFileSync(path(damaged.id, 'status.json'), '{');
  rmSync(path(missing.id, 'status.json'));
  const rows = (await listSessions()).map(({ id, state }) => `${id}\t${state}`).sort();
  assert.deepEqual(
    rows,
    [
      `${parent.id}\tidle`,
      `${healthy.id}\tidle`,
      `${damagedWorker.id}\terror`,
      `${damaged.id}\terror`,
    ].sort(),
  );
  const listing = ok(['ls']);
  assert.match(listing, new RegExp(`${damaged.id}\tdefault\terror\t`));
  assert.match(listing, new RegExp(`${healthy.id}\tdefault\tidle\t`));
  assert.match(listing, new RegExp(`${damagedWorker.id}\tdefault\terror\t`));
  assert.doesNotMatch(listing, new RegExp(missing.id));
});

test('ls reads workers before parents at every depth and computes waiting before scoping', async (t) => {
  const { env, path } = localHome(t);
  const parent = await createUsedSession({ model: 'faux/faux-1' });
  const child = await createUsedSession({}, loadSession(parent.id));
  const worker = await createUsedSession({}, loadSession(child.id));
  const order: string[] = [];
  const readFile = fs.readFileSync;
  const readDir = fsp.readdir;
  const sessions = join(env.XDG_STATE_HOME, 'slopq', 'sessions');
  const labels = new Map([
    [path(parent.id, 'status.json'), 'parent'],
    [path(child.id, 'status.json'), 'child'],
    [path(worker.id, 'status.json'), 'worker'],
  ]);
  t.mock.method(fs, 'readFileSync', ((file: unknown, options?: unknown) => {
    if (typeof file === 'string') {
      const label = labels.get(file);
      if (label) order.push(label);
    }
    return (readFile as (...args: unknown[]) => unknown)(file, options);
  }) as typeof fs.readFileSync);
  t.mock.method(fsp, 'readdir', (async (dir: string) =>
    dir === sessions ? [parent.id, child.id, worker.id] : readDir(dir)) as typeof fsp.readdir);
  syncBuiltinESMExports();
  try {
    assert.equal((await listSessions()).length, 3);
    assert.deepEqual(order, ['worker', 'child', 'parent']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  writeFileSync(path(worker.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  holdRunnerLock(t, path(worker.id, 'lock'));
  assert.deepEqual(
    (await listSessions(parent.id)).map(({ id, state }) => [id, state]),
    [[child.id, 'waiting']],
  );
  const states = new Map((await listSessions()).map(({ id, state }) => [id, state]));
  assert.equal(states.get(worker.id), 'pending');
  assert.equal(states.get(child.id), 'waiting');
  assert.equal(states.get(parent.id), 'waiting');
});

test('ls leaves session files unchanged and probes only running or pending sessions', async (t) => {
  const { env, ok, path } = localHome(t);
  const idle = await createUsedSession({ model: 'faux/faux-1' });
  const pending = await createUsedSession({ model: 'faux/faux-1' });
  writeFileSync(path(pending.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const errored = await createUsedSession({ model: 'faux/faux-1' });
  writeFileSync(
    path(errored.id, 'status.json'),
    JSON.stringify({ state: 'error', message: 'failed' }),
  );
  const root = join(env.XDG_STATE_HOME, 'slopq', 'sessions');
  function snapshot() {
    const result: Record<string, string> = {};
    function walk(dir: string, rel: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        const key = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          result[key] = `link:${readlinkSync(file)}`;
          continue;
        }
        const info = statSync(file);
        result[key] = entry.isDirectory()
          ? `dir:${info.mode}:${info.mtimeMs}`
          : `file:${info.mode}:${info.mtimeMs}:${readFileSync(file).toString('base64')}`;
        if (entry.isDirectory()) walk(file, key);
      }
    }
    walk(root, '');
    return result;
  }
  let before = snapshot();
  const listing = ok(['ls']);
  assert.match(listing, /\tidle\t/);
  assert.match(listing, /\tpending\t/);
  assert.match(listing, /\terror\t/);
  assert.deepEqual(snapshot(), before);
  const spawnMock = t.mock.method(cp, 'spawn');
  syncBuiltinESMExports();
  try {
    const rows = (await listSessions()).map(({ id, state }) => `${id}\t${state}`);
    assert.equal(spawnMock.mock.callCount(), 1);
    assert.deepEqual(
      rows.sort(),
      [`${idle.id}\tidle`, `${pending.id}\tpending`, `${errored.id}\terror`].sort(),
    );
    assert.deepEqual(snapshot(), before);
    rmSync(path(pending.id, 'inbox/queued'));
    before = snapshot();
    spawnMock.mock.resetCalls();
    assert.deepEqual(
      (await listSessions()).map(({ id, state }) => `${id}\t${state}`).sort(),
      [`${idle.id}\tidle`, `${pending.id}\tidle`, `${errored.id}\terror`].sort(),
    );
    assert.equal(spawnMock.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(snapshot(), before);
});

test('ls shows killed for a running status with no lock and does not create the lock', async (t) => {
  const { ok, path } = localHome(t);
  const id = (await createUsedSession({ model: 'faux/faux-1' })).id;
  writeFileSync(
    path(id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  assert.equal((await listSessions()).find((row) => row.id === id)?.state, 'killed');
  assert.match(ok(['ls', '--state', 'killed']), new RegExp(id));
  assert.equal(ok(['ls', '--state', 'error']), '');
  assert.ok(!existsSync(path(id, 'lock')));
});

test('ls --active lists working sessions and unsettled chats', async (t) => {
  const { env, ok, path } = localHome(t);
  const otherDir = join(env.HOME, 'other');
  mkdirSync(otherDir);
  const options = { cwd: env.HOME, model: 'faux/faux-1' };
  const idle = await createUsedSession(options);
  const errored = await createUsedSession(options);
  writeFileSync(
    path(errored.id, 'status.json'),
    JSON.stringify({ state: 'error', message: 'failed' }),
  );
  const killed = await createUsedSession(options);
  writeFileSync(
    path(killed.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  const running = await createUsedSession(options);
  writeFileSync(
    path(running.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'live', pid: process.pid }),
  );
  holdRunnerLock(t, path(running.id, 'lock'));
  const pending = await createUsedSession(options);
  writeFileSync(path(pending.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const waiting = await createUsedSession(options);
  const activeWorker = await createUsedSession({}, loadSession(waiting.id));
  writeFileSync(
    path(activeWorker.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'live', pid: process.pid }),
  );
  holdRunnerLock(t, path(activeWorker.id, 'lock'));
  const idleWorker = await createUsedSession({}, loadSession(idle.id));
  const settled = await createUsedSession(options);
  await slopq.settle(settled.id);
  const revived = await createUsedSession(options);
  await slopq.settle(revived.id);
  const revivedWorker = await createUsedSession({}, loadSession(revived.id));
  writeFileSync(
    path(revivedWorker.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'live', pid: process.pid }),
  );
  holdRunnerLock(t, path(revivedWorker.id, 'lock'));
  const other = await createUsedSession({ cwd: otherDir, model: 'faux/faux-1' });
  const neverPrompted = await createSession({ model: 'faux/faux-1' });
  assert.ok(!('settled' in JSON.parse(readFileSync(path(idle.id, 'meta.json'), 'utf8'))));

  const expected = [
    idle.id,
    errored.id,
    killed.id,
    running.id,
    pending.id,
    waiting.id,
    activeWorker.id,
    revived.id,
    revivedWorker.id,
    other.id,
  ].sort();
  function ids(rows: readonly { id: string }[]) {
    return rows.map(({ id }) => id).sort();
  }
  function cliIds(...args: string[]) {
    return ok(['ls', ...args])
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t')[0])
      .sort();
  }
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ active: true }))), expected);
  assert.deepEqual(ids(await listSessions(undefined, { active: true })), expected);
  assert.deepEqual(cliIds('--active'), expected);
  const jsonRows = ok(['ls', '--active', '--json'])
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as { id: string; state: string; prompt: string });
  assert.deepEqual(jsonRows.map(({ id }) => id).sort(), expected);
  assert.ok(
    jsonRows.every((row) => typeof row.state === 'string' && typeof row.prompt === 'string'),
  );
  assert.deepEqual(cliIds('--active', '--state', 'error'), [errored.id]);
  assert.deepEqual(
    cliIds('--active', '--state', 'idle', 'error', 'killed'),
    [idle.id, errored.id, killed.id, other.id].sort(),
  );
  assert.deepEqual(cliIds('--active', '--cwd', otherDir), [other.id]);
  assert.deepEqual(
    cliIds('--active', '--parent', waiting.id),
    [waiting.id, activeWorker.id].sort(),
  );
  // Saved sessions without the mark stay readable and count as not settled.
  assert.equal((await slopq.get(idle.id)).id, idle.id);
  assert.ok(!expected.includes(settled.id));
  assert.ok(!expected.includes(idleWorker.id));
  assert.ok(!expected.includes(neverPrompted.id));
  assert.match(ok(['ls', '--active']), new RegExp(revived.id));
});

test('ls rows carry active for working, unsettled and settled sessions', async (t) => {
  const { ok, path } = localHome(t);
  const working = await createUsedSession({ model: 'faux/faux-1' });
  writeFileSync(
    path(working.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'live', pid: process.pid }),
  );
  holdRunnerLock(t, path(working.id, 'lock'));
  const unsettled = await createUsedSession({ model: 'faux/faux-1' });
  const settled = await createUsedSession({ model: 'faux/faux-1' });
  await slopq.settle(settled.id);
  const rows = await Array.fromAsync(slopq.ls());
  const active = new Map(rows.map((row) => [row.id, row.active]));
  assert.equal(active.get(working.id), true);
  assert.equal(active.get(unsettled.id), true);
  assert.equal(active.get(settled.id), false);
  const jsonRows = ok(['ls', '--json'])
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as { id: string; active?: unknown });
  assert.equal(jsonRows.find((row) => row.id === working.id)?.active, true);
  assert.equal(jsonRows.find((row) => row.id === unsettled.id)?.active, true);
  assert.equal(jsonRows.find((row) => row.id === settled.id)?.active, false);
});

test('settle hides stopped sessions until new activity, accepts many, and refuses active or worker sessions', async (t) => {
  const { env, fail, json, ok, path } = localHome(t);
  const first = await createUsedSession({ model: 'faux/faux-1' });
  const second = await createUsedSession({ model: 'faux/faux-1' });
  const old = Date.now() / 1000 - 60;
  for (const name of ['status.json', 'events.jsonl']) {
    utimesSync(path(first.id, name), old, old);
    utimesSync(path(second.id, name), old, old);
  }
  async function active() {
    return (await Array.fromAsync(slopq.ls({ active: true }))).map(({ id }) => id).sort();
  }

  await slopq.settle(first.id);
  assert.deepEqual(await active(), [second.id]);
  assert.equal(typeof json(first.id, 'meta').settled, 'number');
  // Settling again keeps it hidden.
  await slopq.settle(first.id);
  assert.deepEqual(await active(), [second.id]);

  // A new reply brings it back.
  createEventWriter(path(first.id))({ type: 'text_start', id: 'new:0' });
  assert.deepEqual(await active(), [first.id, second.id].sort());

  // Settling many at once from a pipe hides them.
  const piped = cp.spawnSync('xargs', [process.execPath, bin, 'settle'], {
    env,
    cwd: env.HOME,
    input: `${first.id}\n${second.id}\n`,
    encoding: 'utf8',
  });
  assert.equal(piped.status, 0, piped.stderr);
  assert.deepEqual(await active(), []);

  // The CLI accepts several ids and prints help with variadic session completion.
  assert.deepEqual(await active(), []);
  const help = ok(['settle', '--help']);
  assert.match(help, /<id\.\.\.>/);
  assert.match(help, /ls --active/);
  const missing = fail(['settle']);
  assert.match(missing, /missing required argument/);

  const worker = await createUsedSession({}, loadSession(first.id));
  assert.match(fail(['settle', worker.id]), /worker/);
  await assert.rejects(slopq.settle(worker.id), /worker/);
  const unhandled = await createUsedSession({ model: 'faux/faux-1' });
  assert.match(fail(['settle', unhandled.id, worker.id]), /worker/);
  // The refused batch did not settle earlier ids.
  assert.ok((await active()).includes(unhandled.id));

  const parent = await createUsedSession({ model: 'faux/faux-1' });
  const running = await createUsedSession({ model: 'faux/faux-1' });
  writeFileSync(
    path(running.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'live', pid: process.pid }),
  );
  holdRunnerLock(t, path(running.id, 'lock'));
  await assert.rejects(slopq.settle(running.id), /running/);
  assert.match(fail(['settle', running.id]), /running/);

  const pending = await createUsedSession({ model: 'faux/faux-1' });
  writeFileSync(path(pending.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  await assert.rejects(slopq.settle(pending.id), /pending/);

  const child = await createUsedSession({}, loadSession(parent.id));
  writeFileSync(
    path(child.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'live', pid: process.pid }),
  );
  holdRunnerLock(t, path(child.id, 'lock'));
  await assert.rejects(slopq.settle(parent.id), /waiting/);
  assert.match(fail(['settle', parent.id]), /waiting/);

  await assert.rejects(slopq.settle([]), /at least one session ID/);
  const scoped = createSlopq(loadSession(parent.id));
  await assert.rejects(scoped.settle(parent.id), /Not a worker of this session/);
  await assert.rejects(scoped.settle(child.id), /worker/);
  assert.match(fail(['settle', 'not-a-session-id']), /Invalid session ID/);
});

test('settle hides killed and error sessions with queued inbox files until another message is queued', async (t) => {
  const { path } = localHome(t);
  const old = Date.now() / 1000 - 100;
  const killed = await createUsedSession({ model: 'faux/faux-1' });
  const errored = await createUsedSession({ model: 'faux/faux-1' });
  writeFileSync(
    path(killed.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  writeFileSync(
    path(errored.id, 'status.json'),
    JSON.stringify({ state: 'error', message: 'failed' }),
  );
  for (const session of [killed, errored]) {
    for (const name of ['status.json', 'events.jsonl'])
      utimesSync(path(session.id, name), old, old);
    writeFileSync(path(session.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  }
  async function active() {
    return (await Array.fromAsync(slopq.ls({ active: true }))).map(({ id }) => id).sort();
  }
  assert.deepEqual(await active(), [killed.id, errored.id].sort());
  await slopq.settle([killed.id, errored.id]);
  assert.deepEqual(await active(), []);
  const later = Date.now() / 1000 + 10;
  for (const session of [killed, errored]) {
    writeFileSync(path(session.id, 'inbox/next'), JSON.stringify({ text: 'next' }));
    utimesSync(path(session.id, 'inbox'), later, later);
  }
  assert.deepEqual(await active(), [killed.id, errored.id].sort());
});

test('a fork of a settled session is listed by ls --active', async (t) => {
  const { ok } = localHome(t);
  const source = await createUsedSession({ model: 'faux/faux-1' });
  await slopq.settle(source.id);
  assert.deepEqual(await Array.fromAsync(slopq.ls({ active: true })), []);
  const forked = ok(['fork', source.id]).trim();
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ active: true }))).map(({ id }) => id),
    [forked],
  );
});

test('ls filters by cwd and state for API and CLI and validates before listing', async (t) => {
  const { env, cli, ok, path } = localHome(t);
  const root = env.HOME;
  for (const cwd of ['', null, 1]) {
    // @ts-expect-error cwd must be a nonempty string.
    await assert.rejects(Array.fromAsync(slopq.ls({ cwd })), {
      name: 'TypeError',
      message: 'Expected a directory path',
    });
  }
  writeFileSync(join(root, 'file'), '');
  await assert.rejects(Array.fromAsync(slopq.ls({ cwd: join(root, 'file') })), /Not a directory/);

  const dir = join(root, 'work');
  const nested = join(dir, 'nested');
  mkdirSync(nested, { recursive: true });
  const link = join(root, 'work-link');
  symlinkSync(dir, link);
  const rootIdle = (await createUsedSession({ cwd: root, model: 'faux/faux-1' })).id;
  const dirIdle = (await createUsedSession({ cwd: dir, model: 'faux/faux-1' })).id;
  const dirPending = (await createUsedSession({ cwd: dir, model: 'faux/faux-1' })).id;
  writeFileSync(path(dirPending, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const dirWaiting = (await createUsedSession({ cwd: dir, model: 'faux/faux-1' })).id;
  const nestedPending = (await createUsedSession({ cwd: nested }, loadSession(dirWaiting))).id;
  writeFileSync(path(nestedPending, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  holdRunnerLock(t, path(nestedPending, 'lock'));
  function sorted(...values: string[]) {
    return [...values].sort();
  }
  function ids(rows: readonly { id: string }[]) {
    return rows.map(({ id }) => id).sort();
  }
  function cliIds(text: string) {
    return text
      ? text
          .trimEnd()
          .split('\n')
          .map((line) => line.split('\t')[0])
          .sort()
      : [];
  }
  const all = sorted(rootIdle, dirIdle, dirPending, dirWaiting, nestedPending);
  const inDir = sorted(dirIdle, dirPending, dirWaiting);

  assert.deepEqual(ids(await Array.fromAsync(slopq.ls())), all);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ cwd: root }))), [rootIdle]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ cwd: link }))), inDir);
  const filter: ListSessionsOptions = { cwd: dir, state: ['idle', 'waiting'] };
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls(filter))), sorted(dirIdle, dirWaiting));
  assert.deepEqual(
    ids(await Array.fromAsync(slopq.ls({ state: ['idle', 'pending'] }))),
    sorted(rootIdle, dirIdle, dirPending, nestedPending),
  );
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ state: [] }))), []);
  assert.deepEqual(ids(await Array.fromAsync(createSlopq(loadSession(dirWaiting)).ls())), [
    nestedPending,
  ]);
  assert.deepEqual(
    ids(await Array.fromAsync(createSlopq(loadSession(dirWaiting)).ls({ cwd: dir }))),
    [],
  );

  assert.deepEqual(cliIds(ok(['ls'])), all);
  assert.deepEqual(cliIds(ok(['ls', '--cwd', '.'])), [rootIdle]);
  assert.deepEqual(cliIds(ok(['ls', '--cwd', link])), inDir);
  assert.deepEqual(
    cliIds(ok(['ls', '--state', 'idle', '--state', 'pending'])),
    sorted(rootIdle, dirIdle, dirPending, nestedPending),
  );
  assert.deepEqual(
    cliIds(ok(['ls', '--cwd', dir, '--state', 'idle', '--state', 'waiting'])),
    sorted(dirIdle, dirWaiting),
  );
  assert.equal(ok(['ls', '--cwd', join(root, 'missing')]), '');
  assert.equal(ok(['ls', '--state', 'running']), '');
  const badState = cli(['ls', '--state', 'bogus']);
  assert.equal(badState.status, 1);
  assert.equal(badState.stdout, '');
  assert.match(
    badState.stderr,
    /Allowed choices are running, pending, waiting, idle, error, killed/,
  );
  for (const args of [
    ['ls', 'extra'],
    ['ls', '--bogus'],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: /);
  }

  const gone = join(root, 'gone');
  mkdirSync(gone);
  const goneId = (await createUsedSession({ cwd: gone, model: 'faux/faux-1' })).id;
  rmSync(gone, { recursive: true });
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ cwd: gone }))), [goneId]);
  assert.deepEqual(cliIds(ok(['ls', '--cwd', gone])), [goneId]);
});

test('cwd index matches the full scan and derives waiting through other-cwd workers', async (t) => {
  const h = localHome(t);
  const dir = join(h.env.HOME, 'dir');
  const other = join(h.env.HOME, 'other');
  mkdirSync(dir);
  mkdirSync(other);
  const parent = await createUsedSession({ cwd: dir, model: 'faux/faux-1' });
  const worker = await createUsedSession({ cwd: other }, loadSession(parent.id));
  await createUsedSession({ cwd: dir, model: 'faux/faux-1' });
  writeFileSync(
    h.path(worker.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  holdRunnerLock(t, h.path(worker.id, 'lock'));

  const expected = (await listSessions()).filter((row) => row.cwd === dir);
  const actual = await listSessions(undefined, { cwd: dir });
  assert.deepEqual(actual, expected);
  assert.equal(actual.find((row) => row.id === parent.id)?.state, 'waiting');
  assert.ok(!actual.some((row) => row.id === worker.id));
});

test('cwd index collisions do not leak rows between directories', async (t) => {
  const h = localHome(t);
  const first = join(h.env.HOME, 'a/b');
  const second = join(h.env.HOME, 'a-b');
  mkdirSync(first, { recursive: true });
  mkdirSync(second);
  assert.equal(cwdKey(first), cwdKey(second));
  const one = await createUsedSession({ cwd: first, model: 'faux/faux-1' });
  const two = await createUsedSession({ cwd: second, model: 'faux/faux-1' });

  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ cwd: first }))).map((row) => row.id),
    [one.id],
  );
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ cwd: second }))).map((row) => row.id),
    [two.id],
  );
});

test('cwd index skips entries whose session is missing and does not fall back when the index is missing', async (t) => {
  const h = localHome(t);
  const dir = join(h.env.HOME, 'dir');
  mkdirSync(dir);
  const deleted = await createUsedSession({ cwd: dir, model: 'faux/faux-1' });
  rmSync(h.path(deleted.id), { recursive: true });
  assert.deepEqual(await Array.fromAsync(slopq.ls({ cwd: dir })), []);

  const existing = await createUsedSession({ cwd: dir, model: 'faux/faux-1' });
  const index = join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(dir));
  rmSync(index, { recursive: true });
  assert.deepEqual(
    (await listSessions()).map((row) => row.id),
    [existing.id],
  );
  assert.deepEqual(await Array.fromAsync(slopq.ls({ cwd: dir })), []);
});

test('ls filters a parent and its direct workers and intersects with the bound scope', async (t) => {
  const { env, cli, ok, path } = localHome(t);
  const dir = join(env.HOME, 'dir');
  const other = join(env.HOME, 'other');
  mkdirSync(dir);
  mkdirSync(other);
  const rootA = (await createUsedSession({ cwd: dir, model: 'faux/faux-1' })).id;
  const childA = (await createUsedSession({ cwd: dir }, loadSession(rootA))).id;
  const grandA = (await createUsedSession({ cwd: other }, loadSession(childA))).id;
  writeFileSync(path(grandA, 'status.json'), JSON.stringify({ state: 'error' }));
  const rootB = (await createUsedSession({ cwd: dir, model: 'faux/faux-1' })).id;
  function ids(rows: readonly { id: string }[]) {
    return rows.map(({ id }) => id);
  }
  function cliIds(text: string) {
    return text
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t')[0]);
  }
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: rootA }))), [rootA, childA]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: rootA, cwd: dir }))), [
    rootA,
    childA,
  ]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: rootA, cwd: other }))), []);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: rootA, state: ['idle'] }))), [
    rootA,
    childA,
  ]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: rootA, state: ['pending'] }))), []);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: childA, cwd: dir }))), [childA]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: childA, cwd: other }))), [grandA]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: childA, state: ['idle'] }))), [
    childA,
  ]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: childA, state: ['error'] }))), [
    grandA,
  ]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: grandA }))), [grandA]);
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: 'unknown' }))), []);
  assert.deepEqual(
    ids(await Array.fromAsync(slopq.ls({ parent: '00000000-0000-0000-0000-000000000000' }))),
    [],
  );
  assert.deepEqual(cliIds(ok(['ls', '--parent', rootA])), [rootA, childA]);
  assert.deepEqual(cliIds(ok(['ls', '--parent', rootA, '--cwd', dir])), [rootA, childA]);
  assert.deepEqual(cliIds(ok(['ls', '--parent', rootA, '--state', 'idle'])), [rootA, childA]);
  assert.equal(ok(['ls', '--parent', 'unknown']), '');
  const bound = createSlopq(loadSession(rootA));
  assert.deepEqual(ids(await Array.fromAsync(bound.ls())), [childA]);
  assert.deepEqual(ids(await Array.fromAsync(bound.ls({ parent: rootA }))), [childA]);
  assert.deepEqual(ids(await Array.fromAsync(bound.ls({ parent: rootB }))), []);
  assert.deepEqual(ids(await Array.fromAsync(bound.ls({ parent: rootA, cwd: other }))), []);
  rmSync(path(rootA), { recursive: true });
  assert.deepEqual(ids(await Array.fromAsync(slopq.ls({ parent: rootA }))), []);
  assert.ok(ids(await Array.fromAsync(slopq.ls())).includes(childA));

  const expected = (await listSessions())
    .filter((row) => row.id === childA || row.parentId === childA)
    .toSorted((a, b) => a.id.localeCompare(b.id));
  writeFileSync(path(rootB, 'meta.json'), '{');
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ parent: childA }))).toSorted((a, b) =>
      a.id.localeCompare(b.id),
    ),
    expected,
  );
  await assert.rejects(listSessions(), SyntaxError);

  const bad = cli(['ls', '--parent']);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^error: option '--parent <id>' argument missing/);
});

test('ls --active combines with filters and renders a terminal tree', async (t) => {
  const { env, ok, path } = localHome(t);
  const options = { cwd: env.HOME, model: 'faux/faux-1' };
  const running = await createUsedSession(options);
  const waiting = await createUsedSession(options);
  const pendingWorker = await createUsedSession({}, waiting);
  const idleWorker = await createUsedSession({}, waiting);
  const finished = await createUsedSession(options);
  const idle = await createUsedSession(options);
  const errored = await createUsedSession(options);
  writeFileSync(
    path(running.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  holdRunnerLock(t, path(running.id, 'lock'));
  writeFileSync(path(pendingWorker.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  holdRunnerLock(t, path(pendingWorker.id, 'lock'));
  writeFileSync(path(errored.id, 'status.json'), JSON.stringify({ state: 'error' }));
  const now = Date.now() / 1000;
  function at(id: string, seconds: number, pending = false) {
    const time = now - seconds;
    for (const name of ['status.json', 'events.jsonl']) utimesSync(path(id, name), time, time);
    if (pending) utimesSync(path(id, 'inbox'), time, time);
  }
  at(idleWorker.id, 1);
  at(waiting.id, 60);
  at(running.id, 10);
  at(pendingWorker.id, 15, true);
  at(finished.id, 30);
  at(errored.id, 40);
  at(idle.id, 50);
  function ids(text: string) {
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t')[0]);
  }
  const expected = [running.id, pendingWorker.id, finished.id, errored.id, idle.id, waiting.id];
  assert.deepEqual(ids(ok(['ls', '--active'])), expected);
  assert.deepEqual(ids(ok(['ls', '--active', '--cwd', env.HOME])), expected);
  assert.deepEqual(ids(ok(['ls', '--active', '--state', 'idle'])), [finished.id, idle.id]);
  assert.deepEqual(ids(ok(['ls', '--active', '--state', 'error'])), [errored.id]);
  assert.deepEqual(ids(ok(['ls', '--active', '--parent', waiting.id])), [
    waiting.id,
    pendingWorker.id,
  ]);
  assert.deepEqual(ids(ok(['ls', '--active', '--parent', finished.id])), [finished.id]);

  const terminal = scriptSync(
    'exec "$NODE" "$BIN" ls --active',
    { ...env, NODE: process.execPath, BIN: bin },
    env.HOME,
  );
  if (terminal.error) throw terminal.error;
  assert.equal(terminal.status, 0, terminal.stderr || terminal.stdout);
  const rows = terminal.stdout.replace(/\r\n/g, '\n').trimEnd().split('\n');
  assert.match(rows[0], /^id\s+agent\s+state\s+age\s+cwd\s+title$/);
  assert.deepEqual(
    rows.slice(1).map((row) => /[0-9a-f-]{36}/.exec(row)?.[0]),
    [running.id, waiting.id, pendingWorker.id, finished.id, errored.id, idle.id],
  );
  assert.ok(rows.every((row) => !row.includes('\t')));

  at(idle.id, 1);
  at(idleWorker.id, 2);
  assert.deepEqual(ids(ok(['ls', '--active'])), [
    idle.id,
    running.id,
    pendingWorker.id,
    finished.id,
    errored.id,
    waiting.id,
  ]);
  at(errored.id, 1);
  at(idle.id, 2);
  at(idleWorker.id, 3);
  assert.deepEqual(ids(ok(['ls', '--active'])), [
    errored.id,
    idle.id,
    running.id,
    pendingWorker.id,
    finished.id,
    waiting.id,
  ]);
});

test('ls renders a terminal tree ordered by newest subtree activity and keeps pipes flat', async (t) => {
  const { env, ok, path } = localHome(t);
  const dir = join(env.HOME, 'dir');
  const other = join(env.HOME, 'other');
  mkdirSync(dir);
  mkdirSync(other);
  const P = (await createUsedSession({ cwd: dir, model: 'faux/faux-1' })).id;
  const C1 = (await createUsedSession({ cwd: dir }, loadSession(P))).id;
  const G1 = (await createUsedSession({ cwd: dir }, loadSession(C1))).id;
  const C2 = (await createUsedSession({ cwd: dir }, loadSession(P))).id;
  const Q = (await createUsedSession({ cwd: dir, model: 'faux/faux-1' })).id;
  const H = (await createUsedSession({ cwd: other, model: 'faux/faux-1' })).id;
  const V = (await createUsedSession({ cwd: dir }, loadSession(H))).id;
  const D = (await createUsedSession({ cwd: dir, model: 'faux/faux-1' })).id;
  const M = (await createUsedSession({ cwd: dir }, loadSession(D))).id;
  rmSync(path(D), { recursive: true });
  const now = Date.now() / 1000;
  function at(id: string, seconds: number) {
    const time = now - seconds;
    for (const name of ['status.json', 'events.jsonl']) utimesSync(path(id, name), time, time);
  }
  at(P, 90);
  at(C1, 50);
  at(G1, 10);
  at(C2, 70);
  at(Q, 20);
  at(H, 5);
  at(V, 40);
  at(M, 25);
  const labels = new Map([
    [P, 'P'],
    [C1, 'C1'],
    [G1, 'G1'],
    [C2, 'C2'],
    [Q, 'Q'],
    [H, 'H'],
    [V, 'V'],
    [M, 'M'],
  ]);
  function shape(text: string) {
    const [header, ...rows] = text.split('\n');
    assert.match(header, /^id\s+agent\s+state\s+age\s+cwd\s+title$/);
    return rows.map((line) => {
      const match = /^([│├└─ ]*)([0-9a-f-]{36})\s/.exec(line);
      assert.ok(match, line);
      const label = labels.get(match[2]);
      assert.ok(label, line);
      return `${match[1]}${label}`;
    });
  }
  function tty(command: string, extra: NodeJS.ProcessEnv = {}) {
    const child = scriptSync(
      `exec "$NODE" "$BIN" ${command}`,
      { ...env, ...extra, NODE: process.execPath, BIN: bin },
      env.HOME,
    );
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr || child.stdout);
    return child.stdout.replace(/\r\n/g, '\n').replace(/\n$/, '');
  }
  const flat = ok(['ls']).split('\n').slice(0, -1);
  assert.deepEqual(
    flat.map((line) => line.split('\t')[0]),
    [H, G1, Q, M, V, C1, C2, P],
  );
  assert.ok(flat.every((line) => line.split('\t').length === 6));
  assert.ok(!flat.some((line) => /[├└│─]/.test(line)));
  const tree = tty('ls --cwd "$DIR"', { DIR: dir });
  assert.ok(!tree.includes('\t'));
  assert.ok(tree.includes('  '));
  assert.ok(tree.includes('~/dir'));
  assert.ok(!tree.includes(dir));
  assert.deepEqual(shape(tree), ['P', '├─ C1', '│  └─ G1', '└─ C2', 'Q', 'M', 'V']);
  const parentFlat = ok(['ls', '--parent', P]).split('\n').slice(0, -1);
  assert.deepEqual(
    parentFlat.map((line) => line.split('\t')[0]),
    [P, C1, C2],
  );
  assert.ok(parentFlat.every((line) => line.split('\t').length === 6));
  assert.ok(!parentFlat.some((line) => /[├└│─]/.test(line)));
  const workers = tty('ls --parent "$P"', { P });
  assert.deepEqual(shape(workers), ['P', '├─ C1', '└─ C2']);
});

test('ls date filters propagate activity through unused idle sessions', async (t) => {
  const { path } = localHome(t);
  const root = await createUsedSession({ model: 'faux/faux-1' });
  const middle = await createSession({}, loadSession(root.id));
  const grandchild = await createUsedSession({}, loadSession(middle.id));
  const now = Date.now();
  const cutoff = now - 5000;
  const old = now - 10000;
  const recent = now - 1000;
  function at(id: string, time: number) {
    for (const name of ['status.json', 'events.jsonl'])
      utimesSync(path(id, name), time / 1000, time / 1000);
  }
  async function ids() {
    return (await Array.fromAsync(slopq.ls({ after: cutoff }))).map(({ id }) => id).sort();
  }

  at(root.id, old);
  at(middle.id, old);
  at(grandchild.id, recent);
  assert.deepEqual(await ids(), [root.id, grandchild.id].sort());

  at(middle.id, recent);
  at(grandchild.id, old);
  assert.deepEqual(await ids(), [root.id, grandchild.id].sort());
});

test('ls date filters use whole-tree activity before cwd and parent filters', async (t) => {
  const { env, ok, path } = localHome(t);
  const dir = join(env.HOME, 'dir');
  const other = join(env.HOME, 'other');
  mkdirSync(dir);
  mkdirSync(other);
  const root = await createUsedSession({ cwd: dir, model: 'faux/faux-1' });
  const worker = await createUsedSession({ cwd: other }, loadSession(root.id));
  const old = await createUsedSession({ cwd: dir, model: 'faux/faux-1' });
  const now = Date.now();
  const cutoff = now - 5000;
  for (const [id, time] of [
    [root.id, now - 10000],
    [worker.id, now - 1000],
    [old.id, now - 10000],
  ] as const) {
    for (const name of ['status.json', 'events.jsonl'])
      utimesSync(path(id, name), time / 1000, time / 1000);
  }

  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ after: cutoff }))).map(({ id }) => id),
    [worker.id, root.id],
  );
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ before: cutoff }))).map(({ id }) => id),
    [old.id],
  );
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ after: now - 20000, before: cutoff }))).map(({ id }) => id),
    [old.id],
  );
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ after: cutoff, cwd: dir }))).map(({ id }) => id),
    [root.id],
  );
  assert.equal(
    ok(['ls', '--after', new Date(cutoff).toISOString(), '--cwd', dir]).split('\t')[0],
    root.id,
  );
});

test('ls date filters keep active trees and honor inclusive after and exclusive before', async (t) => {
  const { env, ok, path } = localHome(t);
  const active = await createUsedSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = await createUsedSession({}, loadSession(active.id));
  const idle = await createUsedSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const now = Date.now();
  const old = now - 10000;
  const cutoff = now - 5000;
  for (const id of [active.id, worker.id, idle.id]) {
    for (const name of ['status.json', 'events.jsonl'])
      utimesSync(path(id, name), old / 1000, old / 1000);
  }
  writeFileSync(path(worker.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  utimesSync(path(worker.id, 'inbox'), old / 1000, old / 1000);

  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ after: cutoff }))).map(({ id }) => id).sort(),
    [active.id, worker.id].sort(),
  );
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ before: cutoff }))).map(({ id }) => id),
    [idle.id],
  );
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ after: cutoff, state: ['idle'] }))).map(({ id }) => id),
    [active.id],
  );
  assert.deepEqual(
    ok(['ls', '--after', new Date(cutoff).toISOString(), '--active'])
      .trimEnd()
      .split('\n')
      .map((line) => line.split('\t')[0])
      .sort(),
    [active.id, worker.id].sort(),
  );
  assert.deepEqual(
    ok(['ls', '--before', new Date(cutoff).toISOString(), '--active'])
      .trimEnd()
      .split('\n')
      .map((line) => line.split('\t')[0])
      .sort(),
    [idle.id],
  );

  const boundary = Math.floor(now / 1000) * 1000 - 20000;
  for (const name of ['status.json', 'events.jsonl'])
    utimesSync(path(idle.id, name), boundary / 1000, boundary / 1000);
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ after: boundary, before: boundary + 1 }))).map(
      ({ id }) => id,
    ),
    [idle.id],
  );
  assert.deepEqual(await Array.fromAsync(slopq.ls({ before: boundary })), []);
  assert.match(ok(['ls', '--after', new Date(boundary).toISOString()]), new RegExp(idle.id));
  assert.equal(ok(['ls', '--before', new Date(boundary).toISOString()]), '');
});

test('pending input protects error and stale-running trees in date filters', async (t) => {
  const { path } = localHome(t);
  const roots = [
    await createUsedSession({ model: 'faux/faux-1' }),
    await createUsedSession({ model: 'faux/faux-1' }),
  ];
  const old = Date.now() / 1000 - 10000;
  const cutoff = Date.now() - 5000;
  for (const [index, root] of roots.entries()) {
    writeFileSync(
      path(root.id, 'status.json'),
      JSON.stringify(
        index === 0
          ? { state: 'error', message: 'failed' }
          : { state: 'running', runId: 'stale', pid: 999999 },
      ),
    );
    writeFileSync(path(root.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
    for (const name of ['status.json', 'events.jsonl', 'inbox'])
      utimesSync(path(root.id, name), old, old);
    assert.equal((await Array.fromAsync(slopq.ls({ before: cutoff, parent: root.id }))).length, 0);
    assert.equal((await Array.fromAsync(slopq.ls({ after: cutoff, parent: root.id }))).length, 1);
    assert.equal(
      (await Array.fromAsync(slopq.ls({ parent: root.id })))[0].state,
      index === 0 ? 'error' : 'killed',
    );
  }
});

test('ls and usage reject ambiguous numeric dates and timezones without times', async (t) => {
  const { cli, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  createEventWriter(path(id))({ type: 'clear' });
  for (const [command, flag] of [
    ['ls', '--before'],
    ['usage', '--after'],
  ]) {
    for (const input of ['2026-13-01', '12/01/2026', '1.12.2026', '2026-12-20 UTC']) {
      const result = cli([command, flag, input]);
      assert.equal(result.status, 1, `${command} ${input}`);
      assert.equal(result.stdout, '', `${command} ${input}`);
    }
  }
  assert.ok(existsSync(path(id)));
});

test('ls and usage keep the elapsed meaning of attached ago', async (t) => {
  const { cli, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  createEventWriter(path(id))({ type: 'clear' });
  const exact = Date.now() - 14 * 86_400_000;
  const midnight = new Date(exact);
  midnight.setHours(0, 0, 0, 0);
  const timestamp = midnight.getTime() + Math.floor((exact - midnight.getTime()) / 2);
  for (const name of ['status.json', 'events.jsonl'])
    utimesSync(path(id, name), timestamp / 1000, timestamp / 1000);
  writeFileSync(
    path(id, 'messages.jsonl'),
    lines(assistantUsage(timestamp, { cost: 1, input: 1 })),
  );

  for (const input of ['2weeksago', '2 weeksago']) {
    for (const command of ['ls', 'usage']) {
      const result = cli([command, '--after', input]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '', `${command} ${input}`);
    }
  }
});

test('ls date filters keep orphans with a shared missing parent separate', async (t) => {
  const { path, json } = localHome(t);
  const missing = '00000000-0000-0000-0000-000000000000';
  const oldRoot = await createUsedSession({ model: 'faux/faux-1' });
  const oldChild = await createUsedSession({}, loadSession(oldRoot.id));
  const recent = await createUsedSession({ model: 'faux/faux-1' });
  for (const [session, parentId] of [
    [oldRoot, missing],
    [oldChild, oldRoot.id],
    [recent, missing],
  ] as const) {
    writeFileSync(
      path(session.id, 'meta.json'),
      JSON.stringify({ ...json(session.id, 'meta'), parentId }),
    );
  }
  const now = Date.now();
  const cutoff = now - 5000;
  for (const [id, time] of [
    [oldRoot.id, now - 10000],
    [oldChild.id, now - 10000],
    [recent.id, now - 1000],
  ] as const) {
    for (const name of ['status.json', 'events.jsonl'])
      utimesSync(path(id, name), time / 1000, time / 1000);
  }
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ after: cutoff }))).map(({ id }) => id),
    [recent.id],
  );
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ before: cutoff }))).map(({ id }) => id).sort(),
    [oldRoot.id, oldChild.id].sort(),
  );
});

test('ls --json prints full session objects and applies --active', async (t) => {
  const h = localHome(t);
  const first = await createUsedSession({
    cwd: h.env.HOME,
    model: 'faux/faux-1',
    title: 'One',
  });
  const longPrompt = 'long prompt '.repeat(20).trim();
  writeFileSync(
    h.path(first.id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: longPrompt }], timestamp: 1 })}\n`,
  );
  const second = await createUsedSession({ cwd: h.env.HOME, model: 'faux/faux-2' });
  const old = Date.now() / 1000 - 60;
  for (const name of ['status.json', 'events.jsonl']) utimesSync(h.path(first.id, name), old, old);
  writeFileSync(h.path(second.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));

  const rows = h
    .ok(['ls', '--json'])
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(rows.map((row) => row.id).sort(), [first.id, second.id].sort());
  const row = rows.find((entry) => entry.id === first.id);
  assert.ok(row);
  assert.equal(row.agent, 'default');
  assert.equal(row.model, 'faux/faux-1');
  assert.equal(row.cwd, h.env.HOME);
  assert.equal(row.state, 'idle');
  assert.equal(row.prompt, longPrompt);
  assert.equal(row.title, 'One');
  assert.equal(typeof row.activity, 'number');
  assert.equal('parentId' in row, false);

  await slopq.settle(first.id);
  const active = h
    .ok(['ls', '--active', '--json'])
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as { id: string });
  assert.deepEqual(
    active.map((entry) => entry.id),
    [second.id],
  );
});
