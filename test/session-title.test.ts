import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { fauxProvider } from '@earendil-works/pi-ai';
import { type EditSessionOptions, slopq } from '@slopq/cli';

import { createSlopq } from '../packages/cli/src/api.ts';
import { getRuntime } from '../packages/cli/src/extensions.ts';
import { createSession, loadSession } from '../packages/cli/src/session.ts';
import { localHome, writeAgent } from './support/home.ts';
import { running, session } from './support/runner-helpers.ts';

function user(text: string) {
  return JSON.stringify({
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: 1,
  });
}

test('the CLI creates, edits, lists, searches and clears titles in meta.json', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1', '--title', '  First\n  title  ']).trim();
  assert.equal(loadSession(id).title, 'First title');
  assert.equal(JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8')).title, 'First title');
  assert.ok(h.ok(['ls']).includes('First title'));

  assert.equal(h.ok(['edit', id, '--title', 'Second\t title']).trim(), '');
  assert.equal(loadSession(id).title, 'Second title');
  assert.equal(JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8')).title, 'Second title');
  assert.ok(h.ok(['ls']).includes('Second title'));
  assert.equal(
    (await Array.fromAsync(slopq.ls())).find((row) => row.id === id)?.title,
    'Second title',
  );
  assert.equal(slopq.session(id).title, 'Second title');
  const searched = await slopq.search('Second');
  assert.equal(searched.find((row) => row.id === id)?.match, 'title');
  assert.ok(h.ok(['search', 'Second']).includes('Second title'));

  await slopq.clear(id);
  assert.equal(loadSession(id).title, undefined);
  assert.ok(!('title' in JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8'))));
  assert.equal((await Array.fromAsync(slopq.ls())).find((row) => row.id === id)?.title, undefined);
});

test('new takes a title while workers do not inherit it and scoped edit checks parents', async (t) => {
  const h = localHome(t);
  const parent = await slopq.new({ cwd: h.env.HOME, model: 'faux/faux-1', title: 'Parent title' });
  assert.equal(loadSession(parent).title, 'Parent title');
  const child = await createSession({ model: 'faux/faux-1' }, loadSession(parent));
  assert.equal(loadSession(child.id).title, undefined);
  assert.ok(!('title' in JSON.parse(readFileSync(h.path(child.id, 'meta.json'), 'utf8'))));

  const scoped = createSlopq(loadSession(parent));
  const scopedChild = await scoped.new({ model: 'faux/faux-1' });
  assert.equal(loadSession(scopedChild).title, undefined);
  const worker = await scoped.new({ model: 'faux/faux-1', title: 'Worker title' });
  assert.equal(loadSession(worker).title, 'Worker title');
  const before = JSON.parse(readFileSync(h.path(worker, 'meta.json'), 'utf8'));
  await scoped.edit(worker, { title: 'Worker edited' });
  assert.equal(loadSession(worker).title, 'Worker edited');
  const after = JSON.parse(readFileSync(h.path(worker, 'meta.json'), 'utf8'));
  assert.equal(after.parentId, before.parentId);
  assert.equal(after.cwd, before.cwd);

  const foreign = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  await assert.rejects(scoped.edit(foreign.id, { title: 'Nope' }), /Not a worker of this session/);
  assert.equal(loadSession(foreign.id).title, undefined);
  await assert.rejects(scoped.edit(parent, { title: 'Nope' }), /Not a worker of this session/);
  assert.equal(loadSession(parent).title, 'Parent title');
  const grandchild = await createSession({ model: 'faux/faux-1' }, loadSession(child.id));
  await assert.rejects(
    scoped.edit(grandchild.id, { title: 'Nope' }),
    /Not a worker of this session/,
  );
});

test('edit rejects unknown ids, blank titles and no options, and ownership and cwd cannot change', async (t) => {
  const h = localHome(t);
  const id = await slopq.new({ cwd: h.env.HOME, model: 'faux/faux-1' });
  h.markUsed(id);
  const withoutTitle = JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8'));
  await assert.rejects(
    slopq.edit('00000000-0000-0000-0000-000000000000', { title: 'Title' }),
    /Unknown session/,
  );
  await assert.rejects(slopq.edit(id, {}), /--title <title>/);
  await assert.rejects(slopq.edit(id, { title: ' \n\t ' }), /Title must not be blank/);
  // @ts-expect-error Title must be text.
  await assert.rejects(slopq.edit(id, { title: 42 }), /Expected title text/);
  assert.equal(loadSession(id).title, undefined);

  await slopq.edit(id, {
    title: 'Named',
    cwd: '/elsewhere',
    parentId: '00000000-0000-0000-0000-000000000000',
  } as EditSessionOptions);
  const edited = JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8'));
  assert.equal(edited.title, 'Named');
  assert.equal(edited.cwd, withoutTitle.cwd);
  assert.equal(edited.parentId, undefined);

  assert.match(h.fail(['edit', id]), /--title <title>/);
  assert.match(h.fail(['edit', id, '--title', '   ']), /Title must not be blank/);
  assert.match(
    h.fail(['edit', '00000000-0000-0000-0000-000000000000', '--title', 'Title']),
    /Unknown session/,
  );
  assert.match(h.fail(['rename', 'Title', id]), /unknown command 'rename'/);
  assert.match(
    h.fail(['new', '--model', 'faux/faux-1', '--title', '  ']),
    /Title must not be blank/,
  );
  assert.equal((await Array.fromAsync(slopq.ls())).length, 1);
  assert.match(h.fail(['run', 'hi', '--title', 'Title']), /unknown option '--title'/);
});

test('search matches title or first prompt when untitled and titled prompts fall through to messages', async (t) => {
  const h = localHome(t);
  const titled = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1', title: 'Release' });
  writeFileSync(h.path(titled.id, 'messages.jsonl'), `${user('needle in first prompt')}\n`);
  h.markUsed(titled.id);
  const titledMatch = await createSession({
    cwd: h.env.HOME,
    model: 'faux/faux-1',
    title: 'Needle title',
  });
  writeFileSync(h.path(titledMatch.id, 'messages.jsonl'), `${user('start')}\n`);
  h.markUsed(titledMatch.id);
  const untitled = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  writeFileSync(h.path(untitled.id, 'messages.jsonl'), `${user('needle in untitled prompt')}\n`);
  h.markUsed(untitled.id);

  const results = new Map((await slopq.search('needle')).map((result) => [result.id, result]));
  assert.equal(results.get(titled.id)?.match, 'user');
  assert.match(results.get(titled.id)?.excerpt ?? '', /needle in first prompt/);
  assert.equal(results.get(titledMatch.id)?.match, 'title');
  assert.equal(results.get(titledMatch.id)?.title, 'Needle title');
  assert.equal(results.get(untitled.id)?.match, 'title');
  assert.equal(results.get(untitled.id)?.title, undefined);
  assert.equal(results.get(untitled.id)?.prompt, 'needle in untitled prompt');
});

test('concurrent title, model and agent edits all survive', async (t) => {
  const h = localHome(t);
  writeAgent(h.env.HOME, 'two', '---\ntools: []\n---\nTwo prompt');
  const id = await slopq.new({ cwd: h.env.HOME, model: 'faux/faux-1', title: 'Start' });
  h.markUsed(id);
  const runtime = await getRuntime();
  runtime.registry.setProvider(
    fauxProvider({ provider: 'faux', models: [{ id: 'faux-1' }, { id: 'faux-2' }] }).provider,
  );
  async function slowPrompt() {
    await sleep(100);
  }
  runtime.hooks.buildSystemPrompt.push(slowPrompt);
  t.after(() => {
    const index = runtime.hooks.buildSystemPrompt.indexOf(slowPrompt);
    if (index !== -1) runtime.hooks.buildSystemPrompt.splice(index, 1);
  });
  await Promise.all([
    slopq.edit(id, { title: 'Edited title' }),
    slopq.edit(id, { model: 'faux/faux-2:high' }),
    slopq.edit(id, { agent: 'two' }),
  ]);
  const meta = JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8'));
  assert.equal(meta.title, 'Edited title');
  assert.equal(meta.model, 'faux/faux-2:high');
  assert.equal(meta.agent, 'two');
  assert.equal('thinking' in meta, false);
  assert.deepEqual(meta.tools, []);
  assert.match(meta.systemPrompt, /Two prompt/);
  assert.deepEqual(
    readdirSync(h.path(id)).filter((name) => name.startsWith('.')),
    [],
  );
});

test('edit works during a run and the runner does not overwrite it', async (t) => {
  const s = session(t);
  s.hold('tool');
  t.after(() => rmSync(s.file('tool'), { force: true }));
  s.send('tool');
  await s.wait('tool-ready');
  assert.equal(running(s.status()).state, 'running');

  s.ok(['edit', s.id, '--title', 'During run']);
  assert.equal(s.json(s.id, 'meta').title, 'During run');
  assert.equal(s.status().state, 'running');

  s.release('tool');
  await s.idle();
  assert.equal(s.json(s.id, 'meta').title, 'During run');
});
