import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { type ToolCall } from '@earendil-works/pi-ai';

import {
  firstText,
  gitProject,
  until,
  withEnv,
  writeAgent,
} from '../../../../test/support/home.ts';
import {
  call,
  reports,
  toolHome,
  toolText,
  workerById,
} from '../../../../test/support/tool-helpers.ts';
import { createSlopq } from '../../../cli/src/api.ts';
import { send } from '../../../cli/src/runner.ts';
import { createSession, loadSession } from '../../../cli/src/session.ts';

test('startup failure ignores direct sends and reports a delegated retry once with mixed retained input', async (t) => {
  const h = toolHome(t);
  withEnv(t, h.env);
  const parent = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: h.env.HOME,
  });
  const worker = await createSession(
    { agent: 'worker', model: 'faux/missing', cwd: h.env.HOME },
    loadSession(parent.id),
  );
  function errors() {
    return h.events(worker.id).filter((event) => event.type === 'error');
  }

  await send(worker.id, 'direct task');
  await until(() => errors().length === 1 && h.unlocked(worker.id));
  assert.equal(h.json(worker.id, 'status').state, 'error');
  assert.equal(h.pending(worker.id).length, 1);
  assert.deepEqual(h.messages(worker.id), []);
  assert.deepEqual(h.messages(parent.id), []);
  assert.deepEqual(h.events(parent.id), []);

  writeFileSync(h.path(worker.id, 'inbox/zz-direct'), JSON.stringify({ text: 'queued direct' }));
  writeFileSync(
    h.path(worker.id, 'inbox/zz-delegated'),
    JSON.stringify({ text: 'queued delegated', sender: { id: parent.id } }),
  );
  await send(worker.id, 'delegated retry', { id: parent.id });
  await until(() => errors().length === 2 && h.unlocked(worker.id));
  await h.idle(parent.id);
  const beforeMessage = h.messages(parent.id).length;
  await send(parent.id, 'after failure');
  await until(() =>
    h
      .messages(parent.id)
      .slice(beforeMessage)
      .some((message) => message.role === 'assistant'),
  );
  await h.idle(parent.id);

  const parentReports = reports(h.messages(parent.id), worker.id);
  assert.equal(parentReports.length, 1);
  assert.match(parentReports[0], /Unknown model: faux\/missing/);
  assert.equal(h.pending(worker.id).length, 4);
  assert.deepEqual(h.messages(worker.id), []);
  assert.equal(h.unlocked(worker.id), true);
});

test('a failed worker launch returns a tool error without a separate report', async (t) => {
  const h = toolHome(t);
  withEnv(t, h.env);
  const parent = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: h.env.HOME,
  });
  const cwd = join(h.env.HOME, 'removed');
  mkdirSync(cwd);
  const worker = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd },
    loadSession(parent.id),
  );
  mkdirSync(h.path(worker.id, 'runner.log'));

  h.ok(['send', parent.id, workerById(worker.id, 'retry after launch failure')]);
  await until(() => h.json(worker.id, 'status').state === 'error');
  await h.idle(parent.id);

  const end = h
    .events(parent.id)
    .findLast((event) => event.type === 'tool_execution_end' && event.toolName === 'worker');
  assert.ok(end?.type === 'tool_execution_end');
  assert.equal(end.isError, true);
  assert.match(toolText(h.messages(parent.id), 'worker'), /EISDIR/);
  assert.deepEqual(reports(h.messages(parent.id), worker.id), []);
  assert.equal(h.pending(worker.id).length, 1);
  assert.deepEqual(h.messages(worker.id), []);
  assert.equal(h.unlocked(worker.id), true);
});

function bash(command: string) {
  return call('bash', { command });
}

function worker(task: string, agent?: string) {
  return call('worker', agent === undefined ? { task } : { task, agent });
}

test('worker returns before completion; only the short worker result wakes the idle parent once', async (t) => {
  const { env, agentDir, ok, idle, messages, events, json } = toolHome(t);
  writeFileSync(
    join(agentDir, 'worker.md'),
    '---\nmodel: faux/faux-2:xhigh\ntools: [bash, worker]\n---\nWork.',
  );
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1:xhigh']).trim();
  ok(['send', parent, 'parent private']);
  await idle(parent);
  ok(['send', parent, worker('assigned task')]);
  await idle(parent);
  const id = firstText(messages(parent).at(-1));
  await until(() => existsSync(join(env.HOME, 'ready')));
  assert.equal(json(id, 'status').state, 'running');
  const { systemPrompt, ...meta } = json(id, 'meta');
  assert.ok(systemPrompt.startsWith('Work.\n\n'));
  assert.match(systemPrompt, /<available_agents>/);
  assert.deepEqual(meta, {
    parentId: parent,
    agent: 'worker',
    tools: ['bash', 'plan_get', 'worker'],
    cwd: env.HOME,
    model: 'faux/faux-2:xhigh',
  });
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(id);
  await idle(parent);
  const workerMessages = messages(id);
  assert.deepEqual(
    workerMessages.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.equal(firstText(workerMessages[0]), 'assigned task');
  assert.equal(workerMessages[1].role, 'assistant');
  assert.equal(workerMessages[1].model, 'faux-2');
  assert.equal(workerMessages[1].thinkingLevel, 'xhigh');
  const reply = messages(parent).at(-1);
  assert.equal(reply?.role, 'assistant');
  assert.equal(reply.model, 'faux-1');
  assert.doesNotMatch(JSON.stringify(workerMessages), /parent private/);
  assert.doesNotMatch(JSON.stringify(messages(parent)), /worker private/);
  const report = `done${'.'.repeat(3000)}`;
  const saved = messages(parent).slice(-2);
  assert.deepEqual(saved.map(firstText), [report, 'ack']);
  assert.deepEqual(saved[0]?.role === 'user' && saved[0].sender, { id, reason: 'stop' });
  assert.equal(events(parent).filter((e) => e.type === 'run_start').length, 3);
  ok(['send', id, 'ordinary message']);
  await idle(id);
  await idle(parent);
  assert.equal(events(parent).filter((e) => e.type === 'user').length, 3);
  assert.equal(messages(id).length, 4);
});

test('the final worker result steers a busy parent once without cancelling bash', async (t) => {
  const { env, agentDir, ok, idle, messages, events, json, pending } = toolHome(t);
  function file(name: string) {
    return join(env.HOME, name);
  }
  function wait(name: string) {
    return until(() => existsSync(file(name)));
  }
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [worker, bash]\n---\nTest.');
  writeFileSync(
    join(agentDir, 'worker.md'),
    '---\nmodel: faux/faux-2:off\ntools: [bash]\n---\nWork.',
  );
  const parent = ok(['new', '--agent', 'tester', '--model', 'faux/faux-2:medium']).trim();
  ok(['send', parent, worker('assigned task')]);
  await idle(parent);
  const initial = messages(parent);
  const id = firstText(initial.at(-1));
  const task = bash(`touch parent-ready
    for i in {1..500}; do
      if [[ -e parent-release ]]; then printf finished; exit 0; fi
      sleep 0.02
    done
    exit 1`);
  let requestId: string;
  try {
    await wait('ready');
    assert.equal(json(id, 'meta').model, 'faux/faux-2:off');
    const steer = ok(['send', id, bash('printf corrected')]).trim();
    await wait(`steer-${steer}`);
    ok(['send', parent, task]);
    await wait('parent-ready');
    writeFileSync(file('release'), '');
    await until(() => pending(parent).length);
    [requestId] = pending(parent);
    await wait(`steer-${requestId}`);
    assert.deepEqual(pending(parent), [requestId]);
  } finally {
    writeFileSync(file('release'), '');
    writeFileSync(file('parent-release'), '');
    await idle(id);
    await idle(parent);
  }
  assert.equal(events(id).filter((e) => e.type === 'run_start').length, 1);
  assert.equal(firstText(messages(id).at(-1)), 'corrected');
  assert.equal(events(parent).filter((e) => e.type === 'run_start').length, 2);
  const history = messages(parent).slice(initial.length);
  const report = history.at(-2);
  assert.equal(report?.role, 'user');
  assert.equal(report.requestId, requestId);
  assert.deepEqual(report.role === 'user' && report.sender, { id, reason: 'stop' });
  assert.deepEqual(
    history.map((m) => {
      const first = m.content[0];
      assert.ok(typeof first !== 'string');
      return [m.role, first.type === 'toolCall' ? first.name : firstText(m)];
    }),
    [
      ['user', task],
      ['assistant', 'bash'],
      ['toolResult', 'finished'],
      ['user', 'corrected'],
      ['assistant', 'ack'],
    ],
  );
});

test('failed worker reports status without presenting a partial answer as success', async (t) => {
  const { ok, idle, messages, events } = toolHome(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'fail', model: 'faux/faux-1' })]);
  // The worker can report immediately, so don't probe the parent's lock yet.
  await until(() => messages(parent).some((m) => m.role === 'toolResult'));
  const id = firstText(messages(parent).find((m) => m.role === 'toolResult'));
  await idle(id);
  await idle(parent);
  assert.equal(events(id).find((e) => e.type === 'error')?.message, 'failed');
  const failed = messages(parent).at(-2);
  assert.equal(firstText(failed), 'failed');
  assert.deepEqual(failed?.role === 'user' && failed.sender, { id, reason: 'error' });

  ok(['send', parent, call('worker', { task: 'fail-empty', model: 'faux/faux-1' })]);
  await until(() => messages(parent).filter((m) => m.role === 'toolResult').length === 2);
  const emptyId = firstText(messages(parent).findLast((m) => m.role === 'toolResult'));
  await idle(emptyId);
  await idle(parent);
  assert.equal(events(emptyId).find((e) => e.type === 'error')?.message, 'Model failed');
  const failedEmpty = messages(parent).at(-2);
  assert.equal(firstText(failedEmpty), 'Model failed');
  assert.deepEqual(failedEmpty?.role === 'user' && failedEmpty.sender, {
    id: emptyId,
    reason: 'error',
  });
});

test('worker starts a selected described agent and receives its report', async (t) => {
  const { env, agentDir, ok, idle, messages, json } = toolHome(t);
  writeFileSync(
    join(agentDir, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Reviews code changes\nmodel: faux/faux-2\ntools: [bash, worker]\n---\nReview.',
  );
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, worker('assigned task', 'reviewer')]);
  await idle(parent);
  const id = firstText(messages(parent).at(-1));
  assert.equal(json(id, 'meta').agent, 'reviewer');
  assert.equal(json(id, 'meta').model, 'faux/faux-2');
  const prompt = json(id, 'meta').systemPrompt;
  assert.ok(prompt.startsWith('Review.\n\n'));
  assert.match(prompt, /<available_agents>/);
  assert.deepEqual(json(id, 'meta').tools, ['bash', 'plan_get', 'worker']);
  await until(() => existsSync(join(env.HOME, 'ready')));
  assert.equal(json(id, 'status').state, 'running');
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(id);
  await idle(parent);
  const reply = messages(id).at(-1);
  assert.ok(reply && typeof reply.content !== 'string');
  const answer = reply.content.find((block) => block.type === 'text');
  assert.equal(answer?.type, 'text');
  assert.match(answer.text, /^done\.+$/);
  const report = `done${'.'.repeat(3000)}`;
  const saved = messages(parent).slice(-2);
  assert.deepEqual(saved.map(firstText), [report, 'ack']);
  assert.deepEqual(saved[0]?.role === 'user' && saved[0].sender, { id, reason: 'stop' });
});

test('worker tool defaults to the worker agent without a description and refuses delegation from a child worker', async (t) => {
  const h = toolHome(t);
  withEnv(t, h.env);
  const { env, agentDir, ok, idle, messages, events, json } = h;
  writeFileSync(
    join(agentDir, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Reviews tasks\ntools: [bash]\n---\nReview.',
  );
  writeFileSync(join(agentDir, 'worker.md'), '---\ntools: [worker, bash]\n---\nWork.');
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, worker('assigned task')]);
  await idle(parent);
  const child = firstText(messages(parent).at(-1));
  assert.equal(json(child, 'meta').agent, 'worker');
  assert.deepEqual(json(child, 'meta').tools, ['bash', 'plan_get', 'worker']);
  await until(() => existsSync(join(env.HOME, 'ready')));
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(child);
  await idle(parent);
  const childReport = messages(parent).at(-2);
  assert.equal(firstText(childReport), `done${'.'.repeat(3000)}`);
  assert.deepEqual(childReport?.role === 'user' && childReport.sender, {
    id: child,
    reason: 'stop',
  });
  ok(['send', child, worker('nested task', 'reviewer')]);
  await idle(child);
  const end = events(child).find((event) => event.type === 'tool_execution_end');
  assert.ok(end);
  assert.equal(end.isError, true);
  assert.match(end.error ?? '', /Workers cannot delegate/);
  assert.deepEqual(
    (await Array.fromAsync(createSlopq().ls())).map((row) => row.id).sort(),
    [parent, child].sort(),
  );
});

test('worker with id continues an idle or running worker and reports once per run', async (t) => {
  const { env, ok, idle, messages, events, json, pending } = toolHome(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'assigned task', model: 'faux/faux-1' })]);
  await idle(parent);
  const worker = firstText(messages(parent).at(-1));
  await until(() => existsSync(join(env.HOME, 'ready')));
  assert.equal(json(worker, 'status').state, 'running');

  ok(['send', parent, workerById(worker, 'steered task')]);
  await idle(parent);
  await until(() => pending(worker).length === 1);
  const steered = pending(worker)[0];
  await until(() => existsSync(join(env.HOME, `steer-${steered}`)));
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(worker);
  await idle(parent);

  assert.equal(events(worker).filter((event) => event.type === 'run_start').length, 1);
  assert.deepEqual(
    messages(worker)
      .filter((message) => message.role === 'user')
      .map(firstText),
    ['assigned task', 'steered task'],
  );
  function reports() {
    return messages(parent)
      .filter((message) => message.role === 'user')
      .filter((message) => message.sender?.id === worker);
  }
  assert.deepEqual(
    reports().map((message) => [firstText(message), message.sender?.reason]),
    [['ack', 'stop']],
  );

  ok(['send', parent, workerById(worker, 'idle follow up')]);
  await idle(parent);
  await idle(worker);
  await idle(parent);

  assert.equal(events(worker).filter((event) => event.type === 'run_start').length, 2);
  assert.deepEqual(
    messages(worker)
      .filter((message) => message.role === 'user')
      .map(firstText),
    ['assigned task', 'steered task', 'idle follow up'],
  );
  assert.deepEqual(
    reports().map((message) => [firstText(message), message.sender?.reason]),
    [
      ['ack', 'stop'],
      ['ack', 'stop'],
    ],
  );
});

test('worker with id rejects creation options, unknown ids and another parent', async (t) => {
  const h = toolHome(t);
  withEnv(t, h.env);
  const { ok, idle, messages, events, markUsed } = h;
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  markUsed(other);
  ok(['send', parent, call('worker', { task: 'first', model: 'faux/faux-1' })]);
  await idle(parent);
  const worker = firstText(messages(parent).find((message) => message.role === 'toolResult'));
  await idle(worker);
  await idle(parent);
  async function sessions() {
    return (await Array.fromAsync(createSlopq().ls())).map((row) => row.id).sort();
  }
  const before = [parent, other, worker].sort();
  assert.deepEqual(await sessions(), before);
  async function attempt(args: ToolCall['arguments']) {
    const count = events(other).filter((event) => event.type === 'tool_execution_end').length;
    ok(['send', other, call('worker', args)]);
    await idle(other);
    const ends = events(other).filter((event) => event.type === 'tool_execution_end');
    assert.equal(ends.length, count + 1);
    const end = ends.at(-1);
    if (end?.type !== 'tool_execution_end') assert.fail('expected tool_execution_end');
    assert.equal(end.isError, true);
    assert.deepEqual(await sessions(), before);
    return end.error ?? '';
  }
  for (const options of [
    { agent: 'worker' },
    { model: 'faux/faux-2' },
    { cwd: '.' },
  ] as ToolCall['arguments'][]) {
    assert.match(
      await attempt({ task: 'x', id: worker, ...options }),
      /Cannot use agent, model, cwd or isolated with id/,
    );
  }
  assert.match(
    await attempt({ task: 'x', id: '00000000-0000-0000-0000-000000000000' }),
    /Unknown session: 00000000-0000-0000-0000-000000000000/,
  );
  assert.match(await attempt({ task: 'x', id: worker }), /Not a worker of this session/);
});

test('worker tool resolves the worker agent from inherited session cwd and passes it to the child', async (t) => {
  const { env, agentDir, ok, idle, messages, json } = toolHome(t);
  const { nested } = gitProject(env.HOME);
  writeFileSync(
    join(agentDir, 'worker.md'),
    '---\nname: worker\ndescription: Global worker\ntools: [bash, worker]\n---\nGlobal work.',
  );
  writeAgent(
    nested,
    'worker',
    '---\nname: worker\ndescription: Local worker\nmodel: faux/faux-2\ntools: [bash, worker]\n---\nLocal work.',
  );
  const parent = ok([
    'new',
    '--agent',
    'orchestrator',
    '--cwd',
    nested,
    '--model',
    'faux/faux-1',
  ]).trim();
  ok(['send', parent, worker('assigned task')]);
  await idle(parent);
  const child = firstText(messages(parent).at(-1));
  const meta = json(child, 'meta');
  assert.equal(meta.agent, 'worker');
  assert.equal(meta.model, 'faux/faux-2');
  assert.ok(meta.systemPrompt.startsWith('Local work.\n\n'));
  assert.match(meta.systemPrompt, /<available_agents>/);
  assert.equal(meta.cwd, json(parent, 'meta').cwd);
  await until(() => existsSync(join(meta.cwd, 'ready')));
  assert.equal(json(child, 'status').state, 'running');
  writeFileSync(join(meta.cwd, 'release'), '');
  await idle(child);
  await idle(parent);
  const childReport = messages(parent).at(-2);
  assert.equal(firstText(childReport), `done${'.'.repeat(3000)}`);
  assert.deepEqual(childReport?.role === 'user' && childReport.sender, {
    id: child,
    reason: 'stop',
  });
});

test('worker saves long reports and the parent can read them after worker removal', async (t) => {
  const { env, ok, idle, messages, path: sessionPath } = toolHome(t);
  const spill = join(env.HOME, 'tmp');
  mkdirSync(spill);
  env.TMPDIR = spill;
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'long task', model: 'faux/faux-1' })]);
  await until(() => messages(parent).some((message) => message.role === 'toolResult'));
  const worker = firstText(messages(parent).find((message) => message.role === 'toolResult'));
  function reports() {
    return messages(parent)
      .filter((message) => message.role === 'user')
      .filter((message) => message.sender?.id === worker);
  }
  await until(() => reports().length === 1);
  await idle(worker);
  await idle(parent);

  const [saved] = reports();
  assert.ok(saved?.role === 'user');
  assert.deepEqual(saved.sender, { id: worker, reason: 'stop' });
  const first = firstText(saved);
  const files = readdirSync(spill);
  assert.equal(files.length, 1);
  const path = join(spill, files[0]);
  assert.ok(first.endsWith(`\n[output truncated; full output: ${path}]`));
  const full = `done${'.'.repeat(50 * 1024)}`;
  assert.equal(readFileSync(path, 'utf8'), full);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(Buffer.byteLength(first) <= 50 * 1024 + 2048);

  rmSync(sessionPath(worker), { recursive: true, force: true });
  assert.equal(readFileSync(path, 'utf8'), full);
});

test('worker startup errors use the same saved cap', async (t) => {
  const { env, extension, ok, idle, messages, unlocked } = toolHome(t);
  const spill = join(env.HOME, 'tmp');
  mkdirSync(spill);
  env.TMPDIR = spill;
  const message = `startup ${'x'.repeat(50 * 1024)}`;
  extension(
    'startup.mjs',
    `import { fauxProvider } from '@earendil-works/pi-ai';
     export default api => {
       const faux = fauxProvider({ provider: 'noauth', models: [{ id: 'long' }] });
       faux.provider.getModels = () => { throw new Error(${JSON.stringify(message)}); };
       api.registerProvider(faux.provider);
     }`,
  );
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'first', model: 'noauth/long' })]);
  await until(() => messages(parent).some((entry) => entry.role === 'toolResult'));
  const worker = firstText(messages(parent).find((entry) => entry.role === 'toolResult'));
  function reports() {
    return messages(parent)
      .filter((entry) => entry.role === 'user')
      .filter((entry) => entry.sender?.id === worker);
  }
  await until(() => reports().length === 1 && unlocked(worker));
  await idle(parent);

  const [saved] = reports();
  assert.ok(saved?.role === 'user');
  assert.deepEqual(saved.sender, { id: worker, reason: 'error' });
  const first = firstText(saved);
  const files = readdirSync(spill);
  assert.equal(files.length, 1);
  const path = join(spill, files[0]);
  assert.ok(first.endsWith(`\n[output truncated; full output: ${path}]`));
  const full = message;
  assert.equal(readFileSync(path, 'utf8'), full);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});
