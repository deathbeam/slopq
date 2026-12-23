import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from 'slopq';

import { run } from '../src/agent.ts';
import { createSlopq } from '../src/api.ts';
import { createRuntime } from '../src/extensions.ts';
import { createSession, loadSession, sessionConfig } from '../src/session.ts';
import { localHome, writeAgent } from './home.ts';

test('package and CLI share sessions, but only a scoped send requests a worker report', async (t) => {
  const { env, fake, messages, ok, events } = localHome(t);
  fake();
  writeAgent(env.HOME, 'worker', '---\ntools: [bash, plan_get]\n---\nWork.');
  const id = ok(['new', '--dir', 'config', '--model', 'faux/faux-1:high']).trim();
  const children = createSlopq(loadSession(id));
  const child = children.new({
    agent: 'worker',
    // @ts-expect-error JS callers cannot override the scoped parent.
    parentId: 'spoof',
    parent: {},
    cwd: env.XDG_CONFIG_HOME,
  });
  const session = loadSession(child);
  assert.equal(session.parentId, id);
  assert.equal(session.cwd, env.XDG_CONFIG_HOME);
  assert.deepEqual(session.dirs, [env.XDG_CONFIG_HOME]);
  assert.equal(session.thinking, 'high');
  const result = children.exec(child, ['printf', '%s:%s', '$PWD', '*'], { shell: true });
  assert.equal(result.stdout, '$PWD:*');
  assert.equal(result.status, 0);
  assert.equal(slopq.exec(child, ['pwd'], { cwd: env.HOME }).stdout, `${session.cwd}\n`);
  // @ts-expect-error Extra JS arguments cannot override the reporting destination.
  const request = await children.send(child, 'task', { parentId: 'spoof' });
  assert.ok(request);
  await children.wait(child);
  await slopq.wait(id);
  const [message] = messages(child);
  assert.equal(message.role, 'user');
  assert.equal(message.requestId, request);
  assert.equal(message.parentId, id);
  assert.equal(await children.last(child), 'task');
  assert.equal(ok(['last', id]), `[worker ${child} stop] task\n`);
  assert.deepEqual(await Array.fromAsync(children.events(child)), events(child));
  assert.equal((await children.ls())[0].prompt, 'task');
  assert.equal(await slopq.send(child, '   '), undefined);
  // @ts-expect-error Extra JS arguments cannot request an unscoped report.
  await slopq.send(child, 'ordinary', { parentId: id });
  ok(['wait', child]);
  await slopq.wait(id);
  assert.equal(messages(id).length, 2);
  children.interrupt(child);
  await children.clear(child);
  await assert.rejects(slopq.last(child), /No final answer/);
});

test('child scope checks every target before reading, executing or writing; run has no persistent scope', async (t) => {
  const { env, path, pending } = localHome(t);
  const id = slopq.new({ cwd: env.HOME, model: 'faux/faux-2' });
  // @ts-expect-error JS callers cannot forge a child session.
  const foreign = slopq.new({ parentId: id, parent: loadSession(id), model: 'faux/faux-1' });
  assert.equal(loadSession(foreign).parentId, undefined);
  assert.equal(loadSession(foreign).model, 'faux/faux-1');
  writeFileSync(path(foreign, 'messages.jsonl'), 'invalid prompt\n');
  const session = loadSession(id);
  const children = createSlopq(session);
  session.id = foreign;
  const child = children.new();
  assert.equal(loadSession(child).model, 'faux/faux-2');
  assert.equal(loadSession(child).cwd, env.HOME);
  assert.deepEqual(
    (await children.ls()).map((row) => row.id),
    [child],
  );
  const stateless = createSlopq(sessionConfig({ model: 'faux/faux-1' }));
  const missing = /requires a persistent session/;
  assert.throws(() => stateless.new(), missing);
  await assert.rejects(stateless.ls(), missing);
  for (const [scope, error] of [
    [children, /Not a child/],
    [stateless, missing],
  ] as const) {
    assert.throws(() => scope.exec(foreign, ['true']), error);
    await assert.rejects(scope.last(foreign), error);
    assert.throws(() => scope.interrupt(foreign), error);
    await assert.rejects(scope.wait(foreign), error);
    await assert.rejects(scope.send(foreign, ' '), error);
    await assert.rejects(scope.clear(foreign), error);
    await assert.rejects(scope.rm(foreign), error);
    await assert.rejects(scope.events(foreign).next(), error);
  }
  assert.ok(existsSync(path(foreign)));
  assert.deepEqual(pending(foreign), []);
  assert.ok(!existsSync(path(foreign, 'lock')));
});

test('rm deletes fresh, crashed and idle sessions with their descendants', async (t) => {
  const { env, path } = localHome(t);
  const root = slopq.new({ cwd: env.HOME, model: 'faux/faux-1' });
  const child = createSession({}, loadSession(root)).id;
  const grandchild = createSession({}, loadSession(child)).id;
  const crashed = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  writeFileSync(
    path(crashed.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  writeFileSync(path(crashed.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  assert.ok(!existsSync(path(root, 'lock')));
  assert.ok(!existsSync(path(crashed.id, 'lock')));
  await slopq.rm(root);
  await slopq.rm(crashed.id);
  for (const id of [root, child, grandchild, crashed.id]) assert.ok(!existsSync(path(id)), id);
  await assert.rejects(slopq.rm(root), new RegExp(`Unknown session: ${root}`));
});

test('a bound session deletes only its own workers and their descendants', async (t) => {
  const { env, path } = localHome(t);
  const parent = slopq.new({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent)).id;
  const grandchild = createSession({}, loadSession(worker)).id;
  const other = slopq.new({ cwd: env.HOME, model: 'faux/faux-1' });
  const bound = createSlopq(loadSession(parent));
  await assert.rejects(bound.rm(other), /Not a child/);
  await assert.rejects(bound.rm(parent), /Not a child/);
  await bound.rm(worker);
  assert.ok(!existsSync(path(worker)));
  assert.ok(!existsSync(path(grandchild)));
  assert.ok(existsSync(path(parent)));
  assert.ok(existsSync(path(other)));
});

test('invalid models, prompts, IDs and empty commands fail', async (t) => {
  const { env, pending } = localHome(t);
  for (const options of [{ model: 1 }, { model: 'missing-provider' }] as const) {
    // @ts-expect-error Exercise malformed JS model options.
    assert.throws(() => slopq.new(options), /Expected model as provider\/model/);
    // @ts-expect-error The same validation applies to sessionConfig.
    assert.throws(() => sessionConfig(options), /Expected model as provider\/model/);
  }
  await assert.rejects(slopq.run('  '), /prompt text/);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
  const id = slopq.new({ model: 'faux/faux-1' });
  // @ts-expect-error Session IDs must not be coerced from arrays.
  await assert.rejects(slopq.last([id]), /Invalid session ID/);
  assert.throws(() => slopq.exec(id, []), TypeError);
  assert.throws(() => slopq.exec(id, ['']), TypeError);
  // @ts-expect-error A trim method is not sufficient to make a message text.
  await assert.rejects(slopq.send(id, { trim: () => 'x' }), /prompt text/);
  assert.deepEqual(pending(id), []);
});

test('new, sessionConfig and createSession take agent in options and store it in meta.json', (t) => {
  const { env, agentDir, path } = localHome(t);
  writeFileSync(join(agentDir, 'writer.md'), '---\nmodel: faux/faux-1\n---\nWrite.');
  const id = slopq.new({ agent: 'writer', cwd: env.HOME, model: 'faux/faux-1' });
  const meta = JSON.parse(readFileSync(path(id, 'meta.json'), 'utf8'));
  assert.equal(meta.agent, 'writer');
  assert.ok(!('role' in meta));
  assert.equal(
    sessionConfig({ agent: 'writer', cwd: env.HOME, model: 'faux/faux-1' }).agent,
    'writer',
  );
  const child = createSession({ agent: 'writer' }, loadSession(id));
  assert.equal(child.agent, 'writer');
  assert.equal(createSession({}, loadSession(id)).agent, 'default');
});

test('exec exposes ignored and failed output, and persisted errors allow no message', async (t) => {
  const { env, path } = localHome(t);
  const id = slopq.new({ cwd: env.HOME, model: 'faux/faux-1' });
  const ignored = slopq.exec(id, [process.execPath, '-e', ''], { stdio: 'ignore' });
  assert.equal(ignored.status, 0);
  assert.equal(ignored.stdout, null);
  assert.equal(ignored.stderr, null);
  const failed = slopq.exec(id, ['/definitely/missing-command']);
  assert.ok(failed.error);
  assert.equal(failed.stdout, undefined);
  assert.equal(failed.stderr, undefined);
  const script = 'process.stdout.write("hello")';
  const text: string | null | undefined = slopq.exec(id, [process.execPath, '-e', script]).stdout;
  // @ts-expect-error JS callers cannot request another encoding from exec.
  const forced = slopq.exec(id, [process.execPath, '-e', script], { encoding: 'buffer' });
  assert.equal(text, 'hello');
  assert.equal(forced.stdout, 'hello');
  assert.equal(typeof forced.stdout, 'string');

  writeFileSync(path(id, 'status.json'), JSON.stringify({ state: 'error' }));
  appendFileSync(path(id, 'events.jsonl'), `${JSON.stringify({ seq: 1, type: 'error' })}\n`);
  assert.equal((await slopq.ls())[0].state, 'error');
  assert.deepEqual(await Array.fromAsync(slopq.events(id)), [{ seq: 1, type: 'error' }]);
});

test('run is stateless, accepts a signal and never installs process handlers', async (t) => {
  const { env, fake } = localHome(t);
  fake();
  const { faux } = await import('./faux.ts');
  const { fauxAssistantMessage } = await import('@earendil-works/pi-ai');
  const runtime = await createRuntime();
  assert.equal(await run(sessionConfig({ model: 'faux/faux-1' }), 'hello', runtime), 'hello');
  const controller = new AbortController();
  const listeners = process.listeners('SIGINT');
  let active: AbortSignal | undefined;
  let handlers: typeof listeners | undefined;
  faux.setResponses([
    (_, options) => {
      active = options?.signal;
      handlers = process.listeners('SIGINT');
      controller.abort(new Error('cancel run'));
      return fauxAssistantMessage('discard');
    },
  ]);
  const options = { signal: controller.signal, model: 'faux/faux-1' };
  await assert.rejects(run(sessionConfig(options), 'stop', runtime, options.signal), /cancel run/);
  assert.ok(active?.aborted);
  assert.deepEqual(handlers, listeners);
  await assert.rejects(
    run(sessionConfig(options), 'never start', runtime, options.signal),
    /cancel run/,
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});
