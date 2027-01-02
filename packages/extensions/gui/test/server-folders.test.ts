import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { getGui, request, startGui } from '../../../../test/support/gui.ts';
import { localHome } from '../../../../test/support/home.ts';

test('folder suggestions return matching subfolders with env, hidden and symlink rules', async (t) => {
  const h = localHome(t);
  h.fake();
  const home = h.env.HOME;
  const work = join(home, 'work');
  mkdirSync(join(home, 'alpha'));
  mkdirSync(join(home, 'alpine'));
  mkdirSync(join(work, 'nested'), { recursive: true });
  mkdirSync(join(work, '.secret'));
  mkdirSync(join(work, 'locked'));
  writeFileSync(join(home, 'alpha.txt'), 'not a folder');
  writeFileSync(join(work, 'file.txt'), 'not a folder');
  symlinkSync(join(home, 'alpha'), join(work, 'link'));
  symlinkSync(join(work, 'missing'), join(work, 'broken'));
  symlinkSync(join(work, 'file.txt'), join(work, 'filelink'));
  const many = join(home, 'many');
  mkdirSync(many);
  for (let index = 0; index < 105; index++)
    mkdirSync(join(many, `f${String(index).padStart(3, '0')}`));
  h.env.WORK = work;
  const gui = await startGui(t, h.env);
  function list(text: string) {
    return getGui(gui, `/api/folders?text=${encodeURIComponent(text)}`);
  }
  try {
    const homeList = await list('~/');
    assert.equal(homeList.status, 200);
    const homeNames = JSON.parse(homeList.body) as string[];
    assert.ok(homeNames.includes('~/alpha/'));
    assert.ok(homeNames.includes('~/alpine/'));
    assert.ok(homeNames.includes('~/work/'));
    assert.ok(!homeNames.includes('~/.agents/'));
    assert.ok(!homeNames.includes('~/alpha.txt/'));

    const prefixed = await list('~/al');
    assert.equal(prefixed.status, 200);
    assert.deepEqual(JSON.parse(prefixed.body), ['~/alpha/', '~/alpine/']);

    const bareTilde = await list('~');
    assert.equal(bareTilde.status, 200);
    const tildeNames = JSON.parse(bareTilde.body) as string[];
    assert.ok(tildeNames.includes('~/alpha/'));
    assert.ok(tildeNames.includes('~/work/'));

    const workList = await list('~/work/');
    assert.equal(workList.status, 200);
    assert.deepEqual(JSON.parse(workList.body), [
      '~/work/link/',
      '~/work/locked/',
      '~/work/nested/',
    ]);

    const envList = await list('$WORK/');
    assert.equal(envList.status, 200);
    assert.deepEqual(JSON.parse(envList.body), ['$WORK/link/', '$WORK/locked/', '$WORK/nested/']);

    const hidden = await list('~/work/.');
    assert.equal(hidden.status, 200);
    assert.deepEqual(JSON.parse(hidden.body), ['~/work/.secret/']);

    const nested = await list('~/work/NE');
    assert.equal(nested.status, 200);
    assert.deepEqual(JSON.parse(nested.body), ['~/work/nested/']);

    const relative = await list('./al');
    assert.equal(relative.status, 200);
    assert.deepEqual(JSON.parse(relative.body), ['./alpha/', './alpine/']);

    const relativeDir = await list('work/');
    assert.equal(relativeDir.status, 200);
    assert.deepEqual(JSON.parse(relativeDir.body), ['work/link/', 'work/locked/', 'work/nested/']);

    const plain = await list('al');
    assert.equal(plain.status, 200);
    assert.deepEqual(JSON.parse(plain.body), []);

    const bounded = await list('~/many/');
    assert.equal(bounded.status, 200);
    const boundedNames = JSON.parse(bounded.body) as string[];
    assert.equal(boundedNames.length, 100);
    assert.equal(boundedNames[0], '~/many/f000/');

    const missing = await list('~/missing/');
    assert.equal(missing.status, 400);
    assert.match(JSON.parse(missing.body).error, /Folder not found/);

    if (process.getuid?.() !== 0) {
      chmodSync(join(work, 'locked'), 0o000);
      try {
        const listed = await list('~/work/');
        assert.ok((JSON.parse(listed.body) as string[]).includes('~/work/locked/'));
        const denied = await list('~/work/locked/');
        assert.equal(denied.status, 400);
        assert.match(JSON.parse(denied.body).error, /permission denied|EACCES/i);
      } finally {
        chmodSync(join(work, 'locked'), 0o755);
      }
    }

    const tooLong = await list(`/${'a'.repeat(4096)}`);
    assert.equal(tooLong.status, 400);
    assert.match(JSON.parse(tooLong.body).error, /too long/);

    const unauthorized = await request(gui.port, `/api/folders?text=${encodeURIComponent('~/')}`);
    assert.equal(unauthorized.status, 401);
  } finally {
    await gui.stop();
  }
});

test('folder suggestions list recent session folders and skip workers', async (t) => {
  const h = localHome(t);
  h.fake();
  const home = h.env.HOME;
  const project = join(home, 'project');
  const other = join(home, 'other');
  const workerDir = join(other, 'worker');
  for (const directory of [project, other, workerDir]) mkdirSync(directory, { recursive: true });
  const first = h.ok(['new', '--model', 'faux/faux-1', '--cwd', project]).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1', '--cwd', other]).trim();
  const worker = h.ok(['new', '--model', 'faux/faux-1', '--cwd', workerDir]).trim();
  h.setParent(worker, first);
  for (const [id, offset] of [
    [first, 10_000],
    [second, 20_000],
    [worker, 30_000],
  ] as const) {
    await h.markUsed(id);
    const time = new Date(Date.now() + offset);
    utimesSync(h.path(id, 'events.jsonl'), time, time);
  }
  const gui = await startGui(t, h.env);
  function list(text: string) {
    return getGui(gui, `/api/folders?text=${encodeURIComponent(text)}`);
  }
  try {
    const all = await list('');
    assert.equal(all.status, 200);
    assert.deepEqual(JSON.parse(all.body), [other, project]);

    const filtered = await list('proj');
    assert.equal(filtered.status, 200);
    assert.deepEqual(JSON.parse(filtered.body), [project]);

    const workerOnly = await list('worker');
    assert.equal(workerOnly.status, 200);
    assert.deepEqual(JSON.parse(workerOnly.body), []);
  } finally {
    await gui.stop();
  }
});
