import assert from 'node:assert/strict';
import { utimesSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import { slopq, type SessionDetails } from '@slopq/cli';

import { createSlopq } from '../packages/cli/src/api.ts';
import { createSession, loadSession } from '../packages/cli/src/session.ts';
import { holdRunnerLock, localHome, writeAgent } from './support/home.ts';

test('get prints readable fields and --json adds metadata and systemPrompt', async (t) => {
  const h = localHome(t);
  h.fake();
  writeAgent(h.env.HOME, 'tester', '---\ntools: [bash, plan_get]\n---\nTOP SECRET PROMPT');
  const id = h
    .ok(['new', '--agent', 'tester', '--model', 'faux/faux-1', '--title', 'Release check'])
    .trim();
  writeFileSync(
    h.path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'why did we drop it?' }], timestamp: 1 })}\n`,
  );
  const events = h.path(id, 'events.jsonl');
  writeFileSync(events, `${JSON.stringify({ seq: 1, type: 'clear' })}\n`);
  const activity = Date.now() - 5000;
  utimesSync(events, activity / 1000, activity / 1000);
  utimesSync(h.path(id, 'status.json'), activity / 1000, activity / 1000);

  const text = h.ok(['get', id]);
  assert.ok(!text.includes('TOP SECRET PROMPT'));
  assert.ok(!text.includes('why did we drop it?'));
  const rows = text
    .trimEnd()
    .split('\n')
    .map((line) => line.split('\t'));
  assert.deepEqual(
    rows.map((row) => row[0]),
    ['id', 'state', 'agent', 'model', 'cwd', 'parent', 'title', 'tools', 'last activity'],
  );
  const fields = new Map(rows.map((row): [string, string] => [row[0] ?? '', row[1] ?? '']));
  assert.equal(fields.get('id'), id);
  assert.equal(fields.get('state'), 'idle');
  assert.equal(fields.get('agent'), 'tester');
  assert.equal(fields.get('model'), 'faux/faux-1');
  assert.equal(fields.get('cwd'), h.env.HOME);
  assert.equal(fields.get('parent'), '');
  assert.equal(fields.get('title'), 'Release check');
  assert.equal(fields.get('tools'), 'bash, plan_get');
  assert.equal(Number.isNaN(Date.parse(fields.get('last activity') ?? '')), false);

  const json = JSON.parse(h.ok(['get', id, '--json'])) as SessionDetails;
  const meta = h.json(id, 'meta');
  assert.equal(json.id, id);
  assert.equal(json.state, 'idle');
  assert.equal(json.agent, 'tester');
  assert.equal(json.model, meta.model);
  assert.equal(json.cwd, meta.cwd);
  assert.equal(json.title, 'Release check');
  assert.deepEqual(json.tools, ['bash', 'plan_get']);
  assert.equal(json.systemPrompt, meta.systemPrompt);
  assert.match(json.systemPrompt, /TOP SECRET PROMPT/);
  assert.equal(json.prompt, 'why did we drop it?');
  assert.ok(Math.abs(json.activity - activity) < 1000);
  assert.equal('parentId' in json, false);
  assert.equal('error' in json, false);
  assert.equal(typeof json.activity, 'number');
  // The client returns the same object shape.
  assert.deepEqual(await slopq.get(id), json);
  const listed = (await Array.fromAsync(slopq.ls())).find((row) => row.id === id);
  assert.equal(listed?.activity, json.activity);
  assert.equal(listed?.prompt, json.prompt);
  assert.equal(listed?.state, json.state);
});

test('get reports a failed session error message in text and JSON', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(h.path(id, 'status.json'), JSON.stringify({ state: 'error', message: 'boom' }));

  const rows = h
    .ok(['get', id])
    .trimEnd()
    .split('\n')
    .map((line) => line.split('\t'));
  const fields = new Map(rows.map((row): [string, string] => [row[0] ?? '', row[1] ?? '']));
  assert.equal(fields.get('state'), 'error');
  assert.equal(fields.get('error'), 'boom');
  const json = JSON.parse(h.ok(['get', id, '--json'])) as SessionDetails;
  assert.equal(json.state, 'error');
  assert.equal(json.error, 'boom');
  assert.deepEqual(await slopq.get(id), json);
});

test('get enforces the client parent scope and rejects unknown sessions', async (t) => {
  const h = localHome(t);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const child = await createSession({ cwd: h.env.HOME }, parent);
  const grandchild = await createSession({ cwd: h.env.HOME }, child);
  const other = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const bound = createSlopq(loadSession(parent.id));
  assert.equal((await bound.get(child.id)).parentId, parent.id);
  await assert.rejects(bound.get(parent.id), /Not a worker of this session/);
  await assert.rejects(bound.get(grandchild.id), /Not a worker of this session/);
  await assert.rejects(bound.get(other.id), /Not a worker of this session/);
  await assert.rejects(slopq.get('00000000-0000-0000-0000-000000000000'), /Unknown session/);
  assert.match(h.fail(['get', '00000000-0000-0000-0000-000000000000']), /Unknown session/);
});

test('get and ls agree on parent state for workers and grandchildren', async (t) => {
  const h = localHome(t);
  h.fake();
  function setRunning(id: string, runId: string) {
    writeFileSync(
      h.path(id, 'status.json'),
      JSON.stringify({ state: 'running', runId, pid: process.pid }),
    );
  }
  async function check(parent: string, expected: string, label: string) {
    const details = await slopq.get(parent);
    const listed = await Array.fromAsync(slopq.ls()).then((rows) =>
      rows.find((row) => row.id === parent),
    );
    assert.equal(details.state, expected, label);
    assert.equal(listed?.state, details.state, label);
  }

  const activeParent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  h.markUsed(activeParent.id);
  const activeWorker = await createSession({ cwd: h.env.HOME }, loadSession(activeParent.id));
  setRunning(activeWorker.id, 'active');
  const releaseActive = holdRunnerLock(t, h.path(activeWorker.id, 'lock'));
  try {
    await check(activeParent.id, 'waiting', 'active worker');
  } finally {
    releaseActive();
  }
  await check(activeParent.id, 'idle', 'released worker');

  const killedParent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  h.markUsed(killedParent.id);
  const killedWorker = await createSession({ cwd: h.env.HOME }, loadSession(killedParent.id));
  setRunning(killedWorker.id, 'killed');
  await check(killedParent.id, 'idle', 'killed worker parent');
  await check(killedWorker.id, 'killed', 'killed worker');

  const grandParent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  h.markUsed(grandParent.id);
  const middle = await createSession({ cwd: h.env.HOME }, loadSession(grandParent.id));
  const grandchild = await createSession({ cwd: h.env.HOME }, loadSession(middle.id));
  setRunning(grandchild.id, 'grandchild');
  const releaseGrandchild = holdRunnerLock(t, h.path(grandchild.id, 'lock'));
  try {
    await check(grandParent.id, 'waiting', 'active grandchild parent');
    await check(middle.id, 'waiting', 'active grandchild worker');
  } finally {
    releaseGrandchild();
  }
});
