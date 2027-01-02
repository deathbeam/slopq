import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createSlopq } from '../packages/cli/src/api.ts';
import { createSession, cwdKey, loadSession, rm, sessionDir } from '../packages/cli/src/session.ts';
import {
  backgroundCli,
  holdDirLock,
  holdRunnerLock,
  localHome,
  raceTimeout,
  until,
  wrapFlock,
} from './support/home.ts';

async function newSession(h: ReturnType<typeof localHome>, parent?: string) {
  const args = ['new', '--model', 'faux/faux-1'];
  if (parent) args.push('--parent', parent);
  const id = h.ok(args).trim();
  await h.markUsed(id);
  return id;
}

function cwdLink(h: ReturnType<typeof localHome>, id: string, cwd = h.env.HOME) {
  return join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(cwd), id);
}

function workerLink(h: ReturnType<typeof localHome>, parent: string, child: string) {
  return join(h.path(parent, 'workers'), child);
}

test('rm deletes an idle session and a tree with grandchildren without following symlinks', async (t) => {
  const h = localHome(t);
  h.fake();
  const parent = await newSession(h);
  const child = await newSession(h, parent);
  const grandchild = await newSession(h, child);
  const image = join(h.env.XDG_STATE_HOME, 'slopq', 'images', `${'a'.repeat(64)}.png`);
  mkdirSync(join(h.env.XDG_STATE_HOME, 'slopq', 'images'), { recursive: true });
  writeFileSync(image, 'shared image');
  const outside = join(h.env.HOME, 'outside.txt');
  writeFileSync(outside, 'keep me');
  symlinkSync(outside, h.path(grandchild, 'outside-link'));

  for (const id of [parent, child, grandchild]) {
    assert.ok(lstatSync(cwdLink(h, id)).isSymbolicLink());
  }
  assert.equal(h.ok(['rm', parent, parent]), '');
  for (const id of [parent, child, grandchild]) {
    assert.equal(existsSync(h.path(id)), false);
    assert.equal(existsSync(cwdLink(h, id)), false);
  }
  assert.equal(h.ok(['ls']), '');
  assert.equal(readFileSync(outside, 'utf8'), 'keep me');
  assert.equal(readFileSync(image, 'utf8'), 'shared image');
});

test('a running session in a tree blocks rm and deletes nothing', async (t) => {
  const h = localHome(t);
  h.fake();
  const parent = await newSession(h);
  const child = await newSession(h, parent);
  const grandchild = await newSession(h, child);

  // A held owner lock is the truth even when status.json still says idle.
  const releaseLock = holdRunnerLock(t, h.path(child, 'lock'));
  try {
    const stderr = h.fail(['rm', parent]);
    assert.match(stderr, new RegExp(child));
    assert.match(stderr, /session is busy/);
    for (const id of [parent, child, grandchild]) assert.ok(existsSync(h.path(id)));
  } finally {
    releaseLock();
  }
});

test('rm waits for a briefly held directory gate and then succeeds', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = await newSession(h);
  const release = holdDirLock(t, h.path(id));
  const timer = setTimeout(release, 100);
  try {
    await rm(id);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(existsSync(h.path(id)), false);
  assert.equal(existsSync(cwdLink(h, id)), false);
});

test('rm fails without deleting when a directory gate stays held past the timeout', async (t) => {
  const h = localHome(t);
  h.fake();
  const parent = await newSession(h);
  const child = await newSession(h, parent);
  const release = holdDirLock(t, h.path(child));
  try {
    await assert.rejects(rm(parent), new RegExp(`Cannot remove session ${child}: session is busy`));
    assert.ok(existsSync(h.path(parent)));
    assert.ok(existsSync(h.path(child)));
  } finally {
    release();
  }
  assert.ok(h.unlocked(parent));
  assert.ok(h.unlocked(child));
});

test('overlapping rm calls both finish', async (t) => {
  const h = localHome(t);
  h.fake();
  const first = await newSession(h);
  const second = await newSession(h);
  const solo = await newSession(h);
  const results = await raceTimeout(
    Promise.allSettled([rm([first, second]), rm([second, first])]),
    30000,
    () => {
      throw new Error('rm deadlocked');
    },
  );
  assert.equal(results.length, 2);
  assert.ok(results.some((result) => result.status === 'fulfilled'));
  assert.equal(existsSync(h.path(first)), false);
  assert.equal(existsSync(h.path(second)), false);
  const same = await raceTimeout(Promise.allSettled([rm(solo), rm(solo)]), 30000, () => {
    throw new Error('rm deadlocked');
  });
  assert.equal(same.length, 2);
  assert.ok(same.some((result) => result.status === 'fulfilled'));
  assert.equal(existsSync(h.path(solo)), false);
});

test('rm deletes a killed session with stale running status and stale queued messages', async (t) => {
  const h = localHome(t);
  h.fake();
  const killed = h.ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    h.path(killed, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'dead', pid: 999999 }),
  );
  writeFileSync(h.path(killed, 'inbox/queued'), JSON.stringify({ text: 'stale' }));
  assert.equal(h.ok(['rm', killed]), '');
  assert.equal(existsSync(h.path(killed)), false);

  const failed = h.ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    h.path(failed, 'status.json'),
    JSON.stringify({ state: 'error', message: 'failed' }),
  );
  writeFileSync(h.path(failed, 'inbox/queued'), JSON.stringify({ text: 'stale' }));
  assert.equal(h.ok(['rm', failed]), '');
  assert.equal(existsSync(h.path(failed)), false);
});

test('queued messages in an idle or pending session block rm and delete nothing', async (t) => {
  const h = localHome(t);
  h.fake();
  const good = await newSession(h);
  const queued = h.ok(['new', '--model', 'faux/faux-1']).trim();
  await h.markUsed(queued);
  writeFileSync(h.path(queued, 'inbox/queued'), JSON.stringify({ text: 'waiting' }));

  const stderr = h.fail(['rm', good, queued]);
  assert.match(stderr, new RegExp(queued));
  assert.match(stderr, /inbox has queued messages/);
  assert.ok(existsSync(h.path(good)));
  assert.ok(existsSync(h.path(queued)));
  assert.ok(h.unlocked(good));
  assert.ok(h.unlocked(queued));

  rmSync(h.path(queued, 'inbox/queued'));
  assert.equal(h.ok(['rm', good, queued]), '');
});

test('rm validates every ID before deleting, and parent plus worker is one tree', async (t) => {
  const h = localHome(t);
  h.fake();
  assert.match(h.fail(['rm']), /missing required argument/);
  const good = await newSession(h);
  const unknown = randomUUID();
  const unknownError = h.fail(['rm', good, unknown]);
  assert.match(unknownError, new RegExp(unknown));
  assert.ok(existsSync(h.path(good)));
  assert.match(h.fail(['rm', good, 'not-a-session-id']), /Invalid session ID/);
  assert.ok(existsSync(h.path(good)));

  const parent = await newSession(h);
  const child = await newSession(h, parent);
  const grandchild = await newSession(h, child);
  assert.equal(h.ok(['rm', grandchild, parent, child, parent]), '');
  for (const id of [parent, child, grandchild]) assert.equal(existsSync(h.path(id)), false);
});

test('a scoped client removes only direct workers and their subtrees', async (t) => {
  const h = localHome(t);
  h.fake();
  const parent = await newSession(h);
  const child = await newSession(h, parent);
  const grandchild = await newSession(h, child);
  const sibling = await newSession(h, parent);
  const other = await newSession(h);
  const scoped = createSlopq(loadSession(parent));

  await assert.rejects(scoped.rm(parent), /Not a worker of this session/);
  await assert.rejects(scoped.rm(grandchild), /Not a worker of this session/);
  await assert.rejects(scoped.rm(other), /Not a worker of this session/);
  for (const id of [parent, child, grandchild, sibling, other]) assert.ok(existsSync(h.path(id)));

  await scoped.rm(child);
  assert.ok(existsSync(h.path(parent)));
  assert.ok(existsSync(h.path(sibling)));
  assert.ok(existsSync(h.path(other)));
  assert.equal(existsSync(h.path(child)), false);
  assert.equal(existsSync(h.path(grandchild)), false);
  assert.equal(existsSync(workerLink(h, parent, child)), false);
  assert.equal(existsSync(workerLink(h, parent, grandchild)), false);
  assert.equal(existsSync(cwdLink(h, child)), false);
  assert.equal(existsSync(cwdLink(h, grandchild)), false);
  assert.ok(lstatSync(workerLink(h, parent, sibling)).isSymbolicLink());
  assert.ok(lstatSync(cwdLink(h, parent)).isSymbolicLink());
  assert.ok(lstatSync(cwdLink(h, sibling)).isSymbolicLink());
  assert.ok(lstatSync(cwdLink(h, other)).isSymbolicLink());
});

test('rm and listings tolerate dangling worker and cwd links', async (t) => {
  const h = localHome(t);
  h.fake();
  const parent = await newSession(h);
  const child = await newSession(h, parent);
  const dangling = randomUUID();
  mkdirSync(h.path(parent, 'workers'), { recursive: true });
  symlinkSync(`../../${dangling}`, workerLink(h, parent, dangling));
  const index = join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(h.env.HOME));
  mkdirSync(index, { recursive: true });
  symlinkSync(`../../sessions/${dangling}`, join(index, dangling));

  assert.equal(h.ok(['rm', parent]), '');
  assert.equal(existsSync(h.path(parent)), false);
  assert.equal(existsSync(h.path(child)), false);
  assert.equal(h.ok(['ls']), '');
  assert.equal(h.ok(['ls', '--cwd', h.env.HOME]), '');
});

test('a send racing with rm fails and never reports a deleted message', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = await newSession(h);
  wrapFlock(
    h,
    'rm-send-race',
    `if [ "$SLOW_FLOCK" = "send" ] && [ ! -e "$HOME/send-release" ]; then : > "$HOME/send-ready"; while [ ! -e "$HOME/send-release" ]; do sleep 0.01; done; fi`,
  );
  const cli = backgroundCli(t, { ...h.env, SLOW_FLOCK: 'send' }, ['send', id, 'hello']);
  await until(() => existsSync(join(h.env.HOME, 'send-ready')));
  assert.equal(h.ok(['rm', id]), '');
  writeFileSync(join(h.env.HOME, 'send-release'), '');
  const [code] = await cli.closed;
  assert.notEqual(code, 0);
  assert.equal(cli.stdout, '');
  assert.match(cli.stderr, /Unknown session|ENOENT|No such file/);
  assert.equal(existsSync(h.path(id)), false);
});

test('an I/O error during rm surfaces and earlier deletions stay deleted', async (t) => {
  const h = localHome(t);
  h.fake();
  const ids = [await newSession(h), await newSession(h)].sort();
  const broken = ids[0]!;
  const good = ids[1]!;
  const protectedDir = join(h.path(broken, 'protected'));
  mkdirSync(protectedDir);
  writeFileSync(join(protectedDir, 'file'), 'locked');
  chmodSync(protectedDir, 0o500);
  try {
    const stderr = h.fail(['rm', good, broken]);
    assert.match(stderr, /EACCES|Permission denied/);
    const removed = [good, broken].filter((id) => !existsSync(h.path(id)));
    assert.deepEqual(removed, [good]);
    assert.equal(existsSync(cwdLink(h, good)), false);
  } finally {
    chmodSync(protectedDir, 0o700);
    rmSync(h.path(broken), { recursive: true, force: true });
  }
});

test('ls and get tolerate a session directory with missing files', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = await newSession(h);
  rmSync(h.path(id, 'messages.jsonl'));
  rmSync(h.path(id, 'events.jsonl'));
  assert.equal(h.ok(['ls']), '');
  assert.match(h.ok(['get', id]), new RegExp(`^id\\t${id}`, 'm'));
});

test('ls --watch --json emits removed records for rm', async (t) => {
  const h = localHome(t);
  h.fake();
  const first = await newSession(h);
  const second = await newSession(h);
  const child = await newSession(h, first);
  const cli = backgroundCli(t, h.env, ['ls', '--watch', '--json']);
  function rows() {
    return cli.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id: string; removed?: boolean });
  }
  await until(() => rows().length === 3);
  assert.equal(h.ok(['rm', first]), '');
  await until(() => {
    const removed = rows()
      .filter((row) => row.removed)
      .map((row) => row.id);
    return removed.includes(first) && removed.includes(child) && !removed.includes(second);
  });
  cli.child.kill('SIGINT');
  const [code] = await cli.closed;
  assert.equal(code, 0);
  assert.equal(cli.stderr, '');
});

test('rm leaves isolated worker clones on disk', async (t) => {
  const h = localHome(t);
  h.fake();
  const clone = join(h.env.HOME, 'project', '.slopq', 'worktrees', randomUUID());
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, 'work.txt'), 'unapplied');
  const worker = await createSession({ cwd: clone, model: 'faux/faux-1' });
  await rm(worker.id);
  assert.equal(existsSync(sessionDir(worker.id)), false);
  assert.equal(readFileSync(join(clone, 'work.txt'), 'utf8'), 'unapplied');
});
