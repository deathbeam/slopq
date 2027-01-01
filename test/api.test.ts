import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { contentText } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { createSlopq } from '../packages/cli/src/api.ts';
import { createSession, loadSession, sessionConfig } from '../packages/cli/src/session.ts';
import { bin, localHome, until, withEnv, writeAgent } from './support/home.ts';
import { readEvents, readMessages } from './support/logs.ts';
import { call, toolHome } from './support/tool-helpers.ts';
import { assistantUsage, lines } from './support/transcript-fixture.ts';

test('package and CLI share sessions, but only a scoped send requests a worker report', async (t) => {
  const { env, fake, messages, ok, events, pending } = localHome(t);
  fake();
  writeAgent(env.HOME, 'worker', '---\ntools: [bash, plan_get]\n---\nWork.');
  const id = ok(['new', '--model', 'faux/faux-1:high']).trim();
  const children = createSlopq(loadSession(id));
  function sessions() {
    return readdirSync(join(env.XDG_STATE_HOME, 'slopq/sessions')).sort();
  }
  const before = sessions();
  await assert.rejects(children.new({ parent: 'spoof' }), /scoped/);
  assert.deepEqual(sessions(), before);
  const child = await children.new({
    agent: 'worker',
    parent: id,
    // @ts-expect-error JS callers cannot override the scoped parent.
    parentId: 'spoof',
    cwd: env.XDG_CONFIG_HOME,
  });
  const session = loadSession(child);
  assert.equal(session.parentId, id);
  assert.equal(session.cwd, env.XDG_CONFIG_HOME);
  assert.ok(!('dirs' in session));
  assert.equal(session.model, 'faux/faux-1:high');
  await assert.rejects(children.send(child, 'task', { parent: 'spoof' }), /scoped/);
  assert.deepEqual(pending(child), []);
  // @ts-expect-error Extra JS arguments cannot override the reporting destination.
  const request = await children.send(child, 'task', { parentId: 'spoof' });
  assert.ok(request);
  await children.wait(child);
  await slopq.wait(id);
  const [message] = messages(child);
  assert.equal(message.role, 'user');
  assert.equal(message.requestId, request);
  assert.deepEqual(message.sender, { id });
  assert.equal((await children.result(child)).text, 'task');
  assert.equal(ok(['result', id]), `[worker ${child} stop] task\n`);
  assert.deepEqual(await readEvents(children, child), events(child));
  assert.equal((await Array.fromAsync(children.ls()))[0].prompt, 'task');
  assert.equal(await slopq.send(child, '   '), undefined);
  // @ts-expect-error Extra JS arguments cannot request an unscoped report.
  await slopq.send(child, 'ordinary', { parentId: id });
  ok(['wait', child]);
  await slopq.wait(id);
  assert.equal(messages(id).length, 2);
  children.cancel(child);
  await children.clear(child);
  await assert.rejects(slopq.result(child), /No final answer/);
});

test('send with an explicit parent rejects blank text before writing', async (t) => {
  const { env, path, pending } = localHome(t);
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const child = await createSession({}, parent);
  await assert.rejects(slopq.send(child.id, '   ', { parent: parent.id }), /Expected prompt text/);
  await assert.rejects(createSlopq(parent).send(child.id, '   '), /Expected prompt text/);
  assert.deepEqual(pending(child.id), []);
  assert.equal(existsSync(path(child.id, 'lock')), false);
});

test('child scope checks every target before reading or writing; run has no persistent scope', async (t) => {
  const { env, path, pending, markUsed } = localHome(t);
  const id = await slopq.new({ cwd: env.HOME, model: 'faux/faux-2' });
  // @ts-expect-error JS callers cannot forge a child session.
  const foreign = await slopq.new({ parentId: id, model: 'faux/faux-1' });
  assert.equal(loadSession(foreign).parentId, undefined);
  assert.equal(loadSession(foreign).model, 'faux/faux-1');
  writeFileSync(path(foreign, 'messages.jsonl'), 'invalid prompt\n');
  const session = loadSession(id);
  const children = createSlopq(session);
  session.id = foreign;
  const child = await children.new();
  markUsed(child);
  assert.equal(loadSession(child).model, 'faux/faux-2');
  assert.equal(loadSession(child).cwd, env.HOME);
  assert.deepEqual(
    (await Array.fromAsync(children.ls())).map((row) => row.id),
    [child],
  );
  const stateless = createSlopq(await sessionConfig({ model: 'faux/faux-1' }));
  const missing = /Workers need a saved session/;
  await assert.rejects(stateless.new(), missing);
  await assert.rejects(Array.fromAsync(stateless.ls()), missing);
  for (const [scope, error] of [
    [children, /Not a worker of this session/],
    [stateless, missing],
  ] as const) {
    await assert.rejects(scope.result(foreign), error);
    assert.throws(() => scope.cancel(foreign), error);
    await assert.rejects(scope.wait(foreign), error);
    await assert.rejects(scope.send(foreign, ' '), error);
    await assert.rejects(scope.clear(foreign), error);
    await assert.rejects(
      scope.withSession(foreign, async () => {}),
      error,
    );
    await assert.rejects(scope.logs(foreign, { type: ['event'] }).next(), error);
    await assert.rejects(scope.logs(foreign, { watch: true }).next(), error);
  }
  assert.ok(existsSync(path(foreign)));
  assert.deepEqual(pending(foreign), []);
  assert.ok(!existsSync(path(foreign, 'lock')));
});

test('messages and session reads enforce the client parent scope', async (t) => {
  const { env, path } = localHome(t);
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const child = await createSession({ cwd: env.HOME }, parent);
  const grandchild = await createSession({ cwd: env.HOME }, child);
  const other = await createSession({ cwd: env.HOME, model: 'faux/faux-2' });
  const first = assistantUsage(1000, { model: 'anthropic/a', cost: 1 });
  const second = assistantUsage(2000, { model: 'anthropic/a', cost: 2 });
  writeFileSync(path(child.id, 'messages.jsonl'), lines(first, second));
  writeFileSync(path(grandchild.id, 'messages.jsonl'), lines(assistantUsage(3000)));
  writeFileSync(path(other.id, 'messages.jsonl'), lines(assistantUsage(4000)));

  assert.deepEqual(await readMessages(slopq, child.id), [first, second]);
  const bound = createSlopq(loadSession(parent.id));
  assert.deepEqual(await readMessages(bound, child.id), [first, second]);
  await assert.rejects(readMessages(bound, parent.id), /Not a worker of this session/);
  await assert.rejects(readMessages(bound, grandchild.id), /Not a worker of this session/);
  assert.equal((await readMessages(slopq, other.id)).length, 1);

  const got = await bound.get(child.id);
  assert.equal(typeof got.activity, 'number');
  assert.equal(got.state, 'idle');
  assert.equal(got.prompt, '');
  assert.deepEqual(got, { ...child, activity: got.activity, state: 'idle', prompt: '' });
  assert.equal((await slopq.get(other.id)).model, 'faux/faux-2');
  await assert.rejects(bound.get(parent.id), /Not a worker of this session/);
  await assert.rejects(bound.get(grandchild.id), /Not a worker of this session/);
  await assert.rejects(bound.get(other.id), /Not a worker of this session/);
  await assert.rejects(slopq.get('00000000-0000-0000-0000-000000000000'), /Unknown session/);
});

test('invalid models, prompts and IDs fail', async (t) => {
  const { env, pending } = localHome(t);
  for (const options of [{ model: 1 }, { model: 'missing-provider' }] as const) {
    // @ts-expect-error Exercise malformed JS model options.
    await assert.rejects(slopq.new(options), /Invalid model/);
    // @ts-expect-error The same validation applies to sessionConfig.
    await assert.rejects(sessionConfig(options), /Invalid model/);
  }
  await assert.rejects(slopq.run('  '), /prompt text/);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
  const id = await slopq.new({ model: 'faux/faux-1' });
  // @ts-expect-error Session IDs must not be coerced from arrays.
  await assert.rejects(slopq.result([id]), /Invalid session ID/);
  // @ts-expect-error A trim method is not sufficient to make a message text.
  await assert.rejects(slopq.send(id, { trim: () => 'x' }), /prompt text/);
  assert.deepEqual(pending(id), []);
});

test('new, sessionConfig and createSession take agent in options and store it in meta.json', async (t) => {
  const { env, agentDir, path } = localHome(t);
  writeFileSync(join(agentDir, 'writer.md'), '---\nmodel: faux/faux-1\n---\nWrite.');
  const id = await slopq.new({ agent: 'writer', cwd: env.HOME, model: 'faux/faux-1' });
  const meta = JSON.parse(readFileSync(path(id, 'meta.json'), 'utf8'));
  assert.equal(meta.agent, 'writer');
  assert.ok(!('role' in meta));
  assert.equal(
    (await sessionConfig({ agent: 'writer', cwd: env.HOME, model: 'faux/faux-1' })).agent,
    'writer',
  );
  const child = await createSession({ agent: 'writer' }, loadSession(id));
  assert.equal(child.agent, 'writer');
  assert.equal((await createSession({}, loadSession(id))).agent, 'default');
});

test('persisted errors allow no message', async (t) => {
  const { env, path } = localHome(t);
  const id = await slopq.new({ cwd: env.HOME, model: 'faux/faux-1' });
  writeFileSync(path(id, 'status.json'), JSON.stringify({ state: 'error' }));
  appendFileSync(path(id, 'events.jsonl'), `${JSON.stringify({ seq: 1, type: 'error' })}\n`);
  assert.equal((await Array.fromAsync(slopq.ls()))[0].state, 'error');
  assert.deepEqual(await readEvents(slopq, id), [{ seq: 1, type: 'error' }]);
});

test('shell and JS clients steer a worker and collect its report without attach', async (t) => {
  const { env, ok, idle, json, messages, markUsed } = toolHome(t);
  withEnv(t, env);
  execFileSync('git', ['init', '-q'], { cwd: env.HOME, env });
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  const options = ['--cwd', cwd, '--model', 'faux/faux-1'];
  const parent = ok(['new', '--agent', 'orchestrator', ...options]).trim();
  const other = ok(['new', ...options]).trim();
  markUsed(parent);
  markUsed(other);
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ cwd }))).map((session) => session.id).sort(),
    [parent, other].sort(),
  );
  ok(['send', other, 'Separate conversation']);
  await slopq.wait(other);

  const plan = 'release';
  const prompts = [
    'Review the release checklist.\nKeep the report short.',
    call('plan', { plan, title: 'Release', goal: 'Review checklist', detail: 'Before shipping' }),
    call('plan_task', { plan, title: 'Read checklist', goal: 'Return task', detail: 'Check tags' }),
    call('worker', { task: 'assigned task', model: 'faux/faux-1' }),
  ];
  for (const [index, prompt] of prompts.entries()) {
    await slopq.send(parent, prompt);
    // The last prompt delegates a held worker; wait only for the parent's own runner here.
    if (index === prompts.length - 1) await idle(parent);
    else await slopq.wait(parent);
  }
  const worker = (await slopq.result(parent)).text;
  const jsCorrection = 'Read task t1 before reporting.';
  const cliCorrection = `${call('plan_get', { plan, task: 't1' })}\n`;
  let pid: number;
  try {
    await until(() => existsSync(join(cwd, 'ready')));
    const status = json(worker, 'status');
    assert.equal(status.state, 'running');
    pid = status.pid;
    assert.ok(existsSync(`/proc/${pid}`));
    const [running] = await Array.fromAsync(slopq.ls({ parent, cwd, state: ['running'] }));
    assert.equal(running?.id, worker);
    assert.match(ok(['logs', worker, '--type', 'message']), /"text":"assigned task"/);
    const steer = await slopq.send(worker, jsCorrection);
    assert.ok(steer);
    await until(() => existsSync(join(cwd, `steer-${steer}`)));

    writeFileSync(join(cwd, 'correction'), cliCorrection);
    const pipe = 'cat correction | "$NODE" "$BIN" send "$ID"';
    const request = execFileSync('bash', ['-o', 'pipefail', '-c', pipe], {
      cwd,
      env: { ...env, NODE: process.execPath, BIN: bin, ID: worker },
      encoding: 'utf8',
      timeout: 10000,
    }).trim();
    await until(() => existsSync(join(cwd, `steer-${request}`)));
  } finally {
    writeFileSync(join(cwd, 'release'), '');
    await idle(worker);
  }
  await until(() => !existsSync(`/proc/${pid}`));

  const task = ok(['plans', plan, 't1']);
  assert.match(task, /Check tags/);
  assert.match(task, new RegExp(`Created by: orchestrator ${parent} \\w+`));
  assert.match(task, new RegExp(`- worker ${worker} \\w+`));
  const report = ok(['result', worker]).trimEnd();
  assert.match(report, /Check tags/);
  assert.match(report, new RegExp(`Created by: orchestrator ${parent} \\w+`));
  assert.match(report, new RegExp(`- worker ${worker} \\w+`));
  function inputs(id: string) {
    return messages(id)
      .filter((message) => message.role === 'user')
      .map((message) => contentText(message.content));
  }
  await until(() => inputs(parent).includes(report));
  await idle(parent);
  const savedReport = messages(parent).find(
    (message) => message.role === 'user' && message.sender?.id === worker,
  );
  assert.ok(savedReport?.role === 'user');
  assert.deepEqual(savedReport.sender, { id: worker, reason: 'stop' });

  const finish = call('plan_update', { plan, task: 't1', status: 'completed' });
  await slopq.send(parent, finish);
  ok(['wait', parent]);
  assert.equal(ok(['result', parent]), 't1 [completed] Read checklist\nrelease 1/1\n');
  assert.deepEqual(inputs(parent), [...prompts, report, finish]);
  assert.deepEqual(inputs(worker), ['assigned task', jsCorrection, cliCorrection]);
  assert.deepEqual(inputs(other), ['Separate conversation']);
  assert.equal((await slopq.result(other)).text, 'ack');
});
