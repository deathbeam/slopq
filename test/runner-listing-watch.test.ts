import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { slopq } from '@slopq/cli';

import { listSessions } from '../packages/cli/src/runner.ts';
import {
  createSession,
  loadSession,
  sessionDir,
  writeJsonAtomic,
} from '../packages/cli/src/session.ts';
import { bin, holdDirLock, holdRunnerLock, localHome, until, wrapFlock } from './support/home.ts';

function replaceJson(path: string, value: unknown) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

function writePrompt(h: ReturnType<typeof localHome>, id: string, text: string) {
  writeFileSync(
    h.path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text }] })}\n`,
  );
}

test('ls yields sessions individually, watches changes and removals, and ends on abort', async (t) => {
  const { env, ok, path, markUsed } = localHome(t);
  const dir = join(env.HOME, 'dir');
  const other = join(env.HOME, 'other');
  mkdirSync(dir);
  mkdirSync(other);
  const first = ok(['new', '--model', 'faux/faux-1', '--cwd', dir]).trim();
  const second = ok(['new', '--model', 'faux/faux-1', '--cwd', dir]).trim();
  const outside = ok(['new', '--model', 'faux/faux-1', '--cwd', other]).trim();
  for (const id of [first, second, outside]) markUsed(id);
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ cwd: dir }))).map((row) => row.id).sort(),
    [first, second].sort(),
  );
  const controller = new AbortController();
  const iterator = slopq.ls({ cwd: dir, watch: true, signal: controller.signal });
  t.after(() => controller.abort());

  const initial = await Promise.all([iterator.next(), iterator.next()]);
  assert.deepEqual(
    initial.map(({ value }) => (value && 'id' in value ? value.id : undefined)).sort(),
    [first, second].sort(),
  );

  const third = ok(['new', '--model', 'faux/faux-1', '--cwd', dir]).trim();
  markUsed(third);
  await slopq.set(first, { title: 'Renamed' });
  replaceJson(path(second, 'status.json'), { state: 'error', message: 'failed' });
  const changed = await Promise.all([iterator.next(), iterator.next(), iterator.next()]);
  const rows = changed.map(({ value }) => {
    assert.ok(value && !('removed' in value));
    return value;
  });
  assert.deepEqual(rows.map((row) => row.id).sort(), [first, second, third].sort());
  assert.equal(rows.find((row) => row.id === first)?.title, 'Renamed');
  assert.equal(rows.find((row) => row.id === second)?.state, 'error');
  assert.ok(!rows.some((row) => row.id === outside));

  rmSync(sessionDir(third), { recursive: true, force: true });
  assert.deepEqual((await iterator.next()).value, { id: third, removed: true });

  const ending = iterator.next();
  controller.abort();
  assert.deepEqual(await ending, { value: undefined, done: true });
  assert.deepEqual(
    await Array.fromAsync(slopq.ls({ watch: true, signal: AbortSignal.abort() })),
    [],
  );
});

test('ls watch applies state and before filters after a held lock releases on the first round', async (t) => {
  const h = localHome(t);
  const cases = [
    { name: 'state', filter: { state: ['killed'] as const } },
    { name: 'before', filter: { before: Date.now() - 5000 } },
  ];
  for (const { name, filter } of cases) {
    const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
    h.markUsed(id);
    const release = holdDirLock(t, h.path(id));
    replaceJson(h.path(id, 'status.json'), { state: 'running', runId: 'held', pid: process.pid });
    if ('before' in filter) {
      const old = Date.now() / 1000 - 20;
      for (const file of ['status.json', 'events.jsonl']) utimesSync(h.path(id, file), old, old);
    }
    const guard = new AbortController();
    const timeout = setTimeout(() => guard.abort(), 6000);
    t.after(() => clearTimeout(timeout));
    const controller = new AbortController();
    t.after(() => controller.abort());
    const iterator = slopq.ls({
      watch: true,
      ...filter,
      signal: AbortSignal.any([controller.signal, guard.signal]),
    });
    const next = iterator.next();
    let settled = false;
    void next.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await sleep(150);
    assert.equal(settled, false, `${name} first round finished while the lock was held`);
    release();
    const killed = await Promise.race([
      next,
      sleep(700).then(() => assert.fail(`${name} first round waited for the next poll`)),
    ]);
    assert.ok(killed.value && !('removed' in killed.value));
    assert.equal(killed.value.id, id);
    assert.equal(killed.value.state, 'killed');
  }
});

test('ls watch removes a running session from a state filter after its runner lock releases', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const release = holdRunnerLock(t, h.path(id, 'lock'));
  replaceJson(h.path(id, 'status.json'), { state: 'running', runId: 'held', pid: process.pid });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const iterator = slopq.ls({ watch: true, state: ['running'], signal: controller.signal });
  const first = await iterator.next();
  assert.ok(first.value && !('removed' in first.value));
  assert.equal(first.value.id, id);
  assert.equal(first.value.state, 'running');
  release();
  const removed = await Promise.race([
    iterator.next(),
    sleep(3000).then(() => assert.fail('killed session stayed in the running filter')),
  ]);
  assert.deepEqual(removed.value, { id, removed: true });
});

test('ls --active watch reports a settled session as removed and back on new activity', async (t) => {
  const h = localHome(t);
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  for (const id of [first, second]) h.markUsed(id);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const iterator = slopq.ls({ active: true, watch: true, signal: controller.signal });
  const initial = await Promise.all([iterator.next(), iterator.next()]);
  assert.deepEqual(
    initial.map(({ value }) => (value && !('removed' in value) ? value.id : undefined)).sort(),
    [first, second].sort(),
  );
  await slopq.settle(first);
  const removed = await iterator.next();
  assert.deepEqual(removed.value, { id: first, removed: true });
  h.markUsed(first);
  writeJsonAtomic(h.path(first), 'status.json', { state: 'idle' });
  const readded = await iterator.next();
  assert.ok(readded.value && !('removed' in readded.value));
  assert.equal(readded.value.id, first);
});

test('ls watch re-sends a stopped row when only active changes on settle', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const iterator = slopq.ls({ watch: true, signal: controller.signal });
  const initial = await iterator.next();
  assert.ok(initial.value && !('removed' in initial.value));
  assert.equal(initial.value.id, id);
  assert.equal(initial.value.active, true);
  await slopq.settle(id);
  const changed = await Promise.race([
    iterator.next(),
    sleep(3000).then(() => assert.fail('settle did not send the changed active row')),
  ]);
  assert.ok(changed.value && !('removed' in changed.value));
  assert.equal(changed.value.id, id);
  assert.equal(changed.value.state, 'idle');
  assert.equal(changed.value.active, false);
});

test('ls --watch --active --json reports settled sessions as removed', async (t) => {
  const h = localHome(t);
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  for (const id of [first, second]) h.markUsed(id);
  const child = spawn(process.execPath, [bin, 'ls', '--watch', '--active', '--json'], {
    env: h.env,
    cwd: h.env.HOME,
  });
  t.after(() => child.kill());
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, 'close', { signal: AbortSignal.timeout(15000) });
  function rows() {
    return stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id: string; removed?: boolean });
  }
  await until(() => rows().length === 2);
  assert.deepEqual(
    rows()
      .map(({ id }) => id)
      .sort(),
    [first, second].sort(),
  );
  assert.ok(rows().every((row) => !row.removed));
  assert.equal(h.ok(['settle', first]), '');
  await until(() => rows().length === 3, 6000);
  assert.deepEqual(rows()[2], { id: first, removed: true });
  h.markUsed(first);
  writeJsonAtomic(h.path(first), 'status.json', { state: 'idle' });
  await until(() => rows().length === 4, 6000);
  assert.equal(rows()[3]?.id, first);
  assert.ok(!rows()[3]?.removed);
  child.kill('SIGINT');
  const [code] = await closed;
  assert.equal(code, 0);
  assert.equal(stderr, '');
});

test('ls rejects its first listing failure', async (t) => {
  const { ok, path } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(path(id, 'meta.json'), '{');
  await Promise.race([
    assert.rejects(slopq.ls({ watch: true }).next(), SyntaxError),
    sleep(500).then(() => assert.fail('watch did not reject its first failure')),
  ]);
  await Promise.race([
    assert.rejects(Array.fromAsync(slopq.ls()), SyntaxError),
    sleep(500).then(() => assert.fail('one-shot ls did not reject its first failure')),
  ]);
});

test('listSessions cache reuses an unchanged idle session', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writePrompt(h, id, 'first');
  const old = Date.now() / 1000 - 3;
  utimesSync(h.path(id), old, old);
  const cache = new Map();
  const [initial] = await listSessions(undefined, {}, cache);
  assert.equal(initial.prompt, 'first');
  const mtime = statSync(h.path(id)).mtimeMs;
  writeFileSync(h.path(id, 'meta.json'), '{');
  writeFileSync(h.path(id, 'status.json'), '{');
  writeFileSync(h.path(id, 'events.jsonl'), 'not json');
  writeFileSync(h.path(id, 'messages.jsonl'), 'not json');
  assert.equal(statSync(h.path(id)).mtimeMs, mtime);
  const [again] = await listSessions(undefined, {}, cache);
  assert.equal(again.title, initial.title);
  assert.equal(again.state, 'idle');
  assert.equal(again.activity, initial.activity);
  assert.equal(again.prompt, 'first');
});

test('listSessions cache sees title, message, clear, kill and worker changes', async (t) => {
  const h = localHome(t);
  const cache = new Map();
  const parent = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(parent);
  writePrompt(h, parent, 'parent');
  const idle = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(idle);
  writePrompt(h, idle, 'to clear');
  const worker = (await createSession({}, loadSession(parent))).id;
  h.markUsed(worker);
  writePrompt(h, worker, 'worker');
  let stamp = Date.now() / 1000 - 20;
  function age(id: string) {
    stamp += 1;
    utimesSync(h.path(id), stamp, stamp);
  }
  age(parent);
  age(idle);
  age(worker);

  let rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === parent)?.state, 'idle');
  assert.equal(rows.find((row) => row.id === worker)?.state, 'idle');

  await slopq.set(parent, { title: 'Renamed' });
  age(parent);
  rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === parent)?.title, 'Renamed');

  const release = holdRunnerLock(t, h.path(worker, 'lock'));
  replaceJson(h.path(worker, 'status.json'), { state: 'running', runId: 'held', pid: process.pid });
  writePrompt(h, worker, 'worker changed');
  age(worker);
  rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === worker)?.prompt, 'worker changed');
  assert.equal(rows.find((row) => row.id === parent)?.state, 'waiting');

  release();
  rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === worker)?.state, 'killed');
  assert.equal(rows.find((row) => row.id === parent)?.state, 'idle');

  await slopq.clear(idle);
  age(idle);
  rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === idle)?.prompt, '');
  assert.equal(rows.find((row) => row.id === idle)?.title, undefined);

  writeJsonAtomic(sessionDir(idle), join('inbox', 'queued'), { text: 'queued' });
  age(idle);
  rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === idle)?.state, 'pending');
  rmSync(h.path(idle, 'inbox/queued'));
  age(idle);
  rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === idle)?.state, 'idle');

  const added = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(added);
  rows = await listSessions(undefined, {}, cache);
  assert.ok(rows.some((row) => row.id === added));
});

test('listSessions cache drops a folder whose mtime was just touched', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const dir = h.path(id);
  const recent = new Date(Date.now() - 1000);
  utimesSync(dir, recent, recent);
  const mtime = statSync(dir).mtimeMs;
  const cache = new Map();
  assert.equal(
    (await listSessions(undefined, {}, cache)).find((row) => row.id === id)?.title,
    undefined,
  );
  await slopq.set(id, { title: 'Fresh' });
  utimesSync(dir, mtime / 1000, mtime / 1000);
  assert.equal(
    (await listSessions(undefined, {}, cache)).find((row) => row.id === id)?.title,
    'Fresh',
  );
});

test('listSessions cache skips killed sessions until a send changes the folder', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  replaceJson(h.path(id, 'status.json'), { state: 'running', runId: 'stale', pid: 999999 });
  const dir = h.path(id);
  const old = Date.now() / 1000 - 3;
  utimesSync(dir, old, old);
  const mtime = statSync(dir).mtimeMs;
  const probes = join(h.env.HOME, 'killed-probes');
  wrapFlock(h, 'killed-probe', `if test "$1" = "-x"; then echo x >> ${JSON.stringify(probes)}; fi`);
  function probeCount() {
    return existsSync(probes) ? readFileSync(probes, 'utf8').trim().split('\n').length : 0;
  }
  const cache = new Map();
  assert.equal(
    (await listSessions(undefined, {}, cache)).find((row) => row.id === id)?.state,
    'killed',
  );
  assert.equal(statSync(dir).mtimeMs, mtime);
  const count = probeCount();
  assert.ok(count > 0);
  assert.equal(
    (await listSessions(undefined, {}, cache)).find((row) => row.id === id)?.state,
    'killed',
  );
  assert.equal(statSync(dir).mtimeMs, mtime);
  assert.equal(probeCount(), count);
  await slopq.send(id, 'wake');
  await h.idle(id);
  assert.equal(
    (await listSessions(undefined, {}, cache)).find((row) => row.id === id)?.state,
    'idle',
  );
});

test('listSessions cache removes sessions that disappeared', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const old = Date.now() / 1000 - 3;
  utimesSync(h.path(id), old, old);
  const cache = new Map();
  await listSessions(undefined, {}, cache);
  assert.ok(cache.has(id));
  rmSync(sessionDir(id), { recursive: true, force: true });
  await listSessions(undefined, {}, cache);
  assert.equal(cache.has(id), false);
});

test('listSessions cache drops an unused parent after its worker finishes', async (t) => {
  const h = localHome(t);
  const parent = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const worker = (await createSession({}, loadSession(parent))).id;
  const release = holdRunnerLock(t, h.path(worker, 'lock'));
  replaceJson(h.path(worker, 'status.json'), { state: 'running', runId: 'held', pid: process.pid });
  const old = Date.now() / 1000 - 10;
  utimesSync(h.path(parent), old, old);
  utimesSync(h.path(worker), old - 1, old - 1);
  const cache = new Map();
  let rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === parent)?.state, 'waiting');
  release();
  rows = await listSessions(undefined, {}, cache);
  assert.equal(rows.find((row) => row.id === worker)?.state, 'killed');
  assert.equal(
    rows.find((row) => row.id === parent),
    undefined,
  );
});

test('ls --watch in a pipe prints the initial rows, then only new or changed rows', async (t) => {
  const h = localHome(t);
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const fourth = h.ok(['new', '--model', 'faux/faux-1']).trim();
  for (const id of [first, second, fourth]) h.markUsed(id);
  const child = spawn(process.execPath, [bin, 'ls', '--watch', '--state', 'idle'], {
    env: h.env,
    cwd: h.env.HOME,
  });
  t.after(() => child.kill());
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, 'close', { signal: AbortSignal.timeout(15000) });
  function lines() {
    return stdout.split('\n').filter(Boolean);
  }
  await until(() => lines().length === 3);
  assert.deepEqual(
    lines()
      .map((line) => line.split('\t')[0])
      .sort(),
    [first, second, fourth].sort(),
  );

  const third = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(third);
  await slopq.set(first, { title: 'Renamed' });
  replaceJson(h.path(second, 'status.json'), { state: 'error', message: 'failed' });
  replaceJson(h.path(fourth, 'status.json'), { state: 'idle' });
  await until(() => lines().length === 5, 6000);
  assert.deepEqual(
    lines()
      .slice(3)
      .map((line) => line.split('\t')[0])
      .sort(),
    [first, third].sort(),
  );
  assert.equal(lines().filter((line) => line.startsWith(`${second}\t`)).length, 1);
  assert.equal(lines().filter((line) => line.startsWith(`${fourth}\t`)).length, 1);
  assert.ok(
    lines()
      .slice(3)
      .some((line) => line.startsWith(`${first}\t`) && line.endsWith('\tRenamed')),
  );

  child.kill('SIGINT');
  const [code, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(stderr, '');
});

test('ls --watch --json prints changed rows and removed records', async (t) => {
  const h = localHome(t);
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  for (const id of [first, second]) h.markUsed(id);
  const child = spawn(process.execPath, [bin, 'ls', '--watch', '--json'], {
    env: h.env,
    cwd: h.env.HOME,
  });
  t.after(() => child.kill());
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, 'close', { signal: AbortSignal.timeout(15000) });
  function lines() {
    return stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id: string; removed?: boolean; title?: string });
  }
  await until(() => lines().length === 2);
  assert.deepEqual(
    lines()
      .map((row) => row.id)
      .sort(),
    [first, second].sort(),
  );
  assert.ok(lines().every((row) => !row.removed));

  await slopq.set(first, { title: 'Renamed' });
  await until(() => lines().length === 3, 6000);
  const changed = lines()[2];
  assert.equal(changed?.id, first);
  assert.equal(changed?.title, 'Renamed');

  rmSync(sessionDir(first), { recursive: true, force: true });
  await until(() => lines().length === 4, 6000);
  assert.deepEqual(lines()[3], { id: first, removed: true });

  child.kill('SIGINT');
  const [code, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(stderr, '');
});

test('ls --watch on a terminal moves a newly active session to the top', async (t) => {
  const h = localHome(t);
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  for (const id of [first, second]) h.markUsed(id);
  const older = Date.now() / 1000 - 20;
  const newer = Date.now() / 1000 - 10;
  for (const file of ['events.jsonl', 'status.json']) {
    utimesSync(h.path(first, file), older, older);
    utimesSync(h.path(second, file), newer, newer);
  }
  await slopq.settle(first);
  const rows = 10;
  const columns = 240;
  const child = spawn(
    'script',
    [
      '-qec',
      `stty rows ${rows} cols ${columns}; exec "$NODE" "$BIN" ls --watch --active`,
      '/dev/null',
    ],
    {
      env: { ...h.env, NODE: process.execPath, BIN: bin },
      cwd: h.env.HOME,
    },
  );
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  function screen() {
    const cells = Array.from({ length: rows }, () => Array<string>(columns).fill(' '));
    let row = 0;
    let column = 0;
    function eraseLine(from: number) {
      cells[row]?.fill(' ', from);
    }
    function eraseBelow(from: number) {
      eraseLine(from);
      for (let next = row + 1; next < rows; next++) cells[next]?.fill(' ');
    }
    for (let index = 0; index < output.length;) {
      const char = output[index]!;
      if (char === '\x1b' && output[index + 1] === '[') {
        let end = index + 2;
        while (end < output.length && !/[@-~]/.test(output[end]!)) end++;
        if (output[end] === 'H') {
          row = 0;
          column = 0;
        } else if (output[end] === 'K') eraseLine(column);
        else if (output[end] === 'J') eraseBelow(column);
        index = end + 1;
        continue;
      }
      if (char === '\r') column = 0;
      else if (char === '\n') {
        row = Math.min(rows - 1, row + 1);
        column = 0;
      } else if (char >= ' ') {
        if (row < rows && column < columns) cells[row]![column] = char;
        column++;
      }
      index++;
    }
    return cells.map((line) => line.join('').trimEnd());
  }
  function shownIds() {
    return screen().flatMap((line) => {
      const id = line.trim().split(/\s+/)[0];
      return id === first || id === second ? [id] : [];
    });
  }
  function erasesBeforeContent() {
    return output
      .split('\x1b[H')
      .slice(1)
      .some((frame) => {
        let erased = false;
        for (let index = 0; index < frame.length;) {
          const char = frame[index]!;
          if (char === '\x1b' && frame[index + 1] === '[') {
            let end = index + 2;
            while (end < frame.length && !/[@-~]/.test(frame[end]!)) end++;
            if (frame[end] === 'J') erased = true;
            index = end + 1;
            continue;
          }
          if (char === '\r' || char === '\n') {
            index++;
            continue;
          }
          if (erased) return true;
          index++;
        }
        return false;
      });
  }
  await until(() => shownIds().includes(second), 5000);
  assert.ok(!shownIds().includes(first));
  const longTitle = `long-${'x'.repeat(60)}-tail-marker`;
  await slopq.set(second, { title: longTitle });
  await until(() => screen().some((line) => line.includes(longTitle)), 5000);
  await slopq.set(second, { title: 'short-title' });
  await until(
    () =>
      screen().some((line) => line.includes('short-title')) &&
      !screen().some((line) => line.includes('tail-marker')),
    5000,
  );
  writeJsonAtomic(sessionDir(first), join('inbox', 'queued'), { text: 'queued' });
  await until(() => shownIds()[0] === first, 5000);
  writeJsonAtomic(sessionDir(second), join('inbox', 'queued'), { text: 'queued second' });
  await until(() => shownIds().length === 2, 5000);
  assert.deepEqual(new Set(shownIds()), new Set([first, second]));
  rmSync(sessionDir(first), { recursive: true, force: true });
  await until(() => shownIds().length === 1 && shownIds()[0] === second, 5000);
  assert.ok(screen().join('\n').includes(second));
  assert.ok(!screen().join('\n').includes(first));
  rmSync(sessionDir(second), { recursive: true, force: true });
  await until(() => screen().every((line) => line === ''), 5000);
  assert.ok(!erasesBeforeContent(), output);
  child.kill('SIGTERM');
  await once(child, 'close', { signal: AbortSignal.timeout(5000) }).catch(() => {});
});

test('ls --watch exits quietly when the pipe reader closes', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const child = spawn(process.execPath, [bin, 'ls', '--watch'], {
    env: h.env,
    cwd: h.env.HOME,
  });
  t.after(() => child.kill());
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, 'close', { signal: AbortSignal.timeout(15000) });
  await until(() => stdout.includes(id));
  const watched = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(watched);
  await until(() => stdout.includes(watched), 5000);
  assert.equal(child.exitCode, null, 'process is still watching before the pipe closes');
  child.stdout.destroy();
  const next = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(next);
  const [code, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(stderr, '');
});

test('ls --watch restores the terminal after SIGINT', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const pidFile = join(h.env.HOME, 'ls-watch-pid');
  const command = `before=$(stty -g); sh -c 'echo $$ > ${JSON.stringify(pidFile)}; exec "$NODE" "$BIN" ls --watch'; code=$?; test "$(stty -g)" = "$before" || { echo BAD_STTY; exit 99; }; exit "$code"`;
  const child = spawn('script', ['-qec', command, '/dev/null'], {
    env: { ...h.env, NODE: process.execPath, BIN: bin },
    cwd: h.env.HOME,
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, 'close', { signal: AbortSignal.timeout(10000) });
  await until(() => output.includes(id) && existsSync(pidFile), 5000);
  assert.ok(output.includes('\x1b[?1049h\x1b[?7l\x1b[?25l'));
  process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGINT');
  const [code, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  assert.ok(output.includes('\x1b[?7h\x1b[?25h\x1b[?1049l'));
  assert.ok(
    output.lastIndexOf('\x1b[?7h\x1b[?25h\x1b[?1049l') >
      output.indexOf('\x1b[?1049h\x1b[?7l\x1b[?25l'),
  );
});
