import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { ToolCall } from '@earendil-works/pi-ai';

import type { SessionMessage } from '../../src/session.ts';
import { gitProject, until, writeAgent } from '../home.ts';
import { call, toolHome as setup, workerById } from '../tool-helpers.ts';

function bash(command: string) {
  return call('bash', { command });
}

function worker(task: string, agent?: string) {
  return call('worker', agent === undefined ? { task } : { task, agent });
}

function text(message: SessionMessage | undefined) {
  assert.ok(message && typeof message.content !== 'string');
  const block = message.content[0];
  assert.equal(block.type, 'text');
  return block.text;
}

test('XDG tools register, but project extensions and unlisted tools stay unavailable', (t) => {
  const { env, agentDir, cli, ok, extension } = setup(t);
  extension(
    'where.mjs',
    `export default api => api.registerTool({
    name: 'where', label: 'Where', description: 'Show agent and cwd', parameters: { type: 'object', properties: {} },
    async execute(_id, _args, _signal, _update, ctx) { return { content: [{ type: 'text', text: ctx.session.agent + ':' + ctx.cwd }] }; }
  })`,
  );
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [where]\n---\nTest');
  assert.equal(
    ok(['run', call('where', {}), '--agent', 'tester', '--model', 'faux/faux-1']),
    `tester:${env.HOME}\n`,
  );
  assert.match(
    ok(['run', call('where', {}), '--agent', 'default', '--model', 'faux/faux-1']),
    /Tool where not found/,
  );
  assert.match(
    ok(['run', bash('touch unexpected'), '--agent', 'orchestrator', '--model', 'faux/faux-1']),
    /Tool bash not found/,
  );
  assert.ok(!existsSync(join(env.HOME, 'unexpected')));
  assert.match(
    ok(['run', worker('work'), '--agent', 'worker', '--model', 'faux/faux-1']),
    /Tool worker not found/,
  );
  assert.match(
    ok(['run', worker('work'), '--agent', 'orchestrator', '--model', 'faux/faux-1']),
    /requires a persistent session/,
  );
  assert.equal(ok(['ls']), '');
  mkdirSync(join(env.HOME, 'extensions'));
  writeFileSync(join(env.HOME, 'extensions/local.mjs'), 'throw new Error("project code ran")');
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [local]\n---');
  assert.match(
    cli(['run', 'x', '--agent', 'tester', '--model', 'faux/faux-1']).stderr,
    /Unknown tool: local/,
  );
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [../local]\n---');
  assert.match(cli(['new', '--agent', 'tester', '--model', 'faux/faux-1']).stderr, /Agent tools/);
});

test('orchestrator selects filesystem tools while the default agent denies them', (t) => {
  const { env, ok } = setup(t);
  const cwd = join(env.HOME, 'session');
  mkdirSync(cwd);
  const file = join(cwd, 'file.txt');
  writeFileSync(file, 'content\n');
  for (const [name, args, expected] of [
    ['ls', { path: '.' }, 'file.txt'],
    ['find', { pattern: '*.txt' }, file],
    ['grep', { pattern: 'content' }, `${file}:1:content`],
  ] as const) {
    const input = call(name, args);
    const selected = ok([
      'run',
      input,
      '--agent',
      'orchestrator',
      '--cwd',
      cwd,
      '--model',
      'faux/faux-1',
    ]);
    assert.ok(selected.includes(expected), `${name}: ${selected}`);
    assert.match(
      ok(['run', input, '--agent', 'default', '--cwd', cwd, '--model', 'faux/faux-1']),
      new RegExp(`Tool ${name} not found`),
    );
  }
});

test('worker bash forwards the environment, disables prompts, caps output, respects cwd and surfaces errors', (t) => {
  const { env, ok } = setup(t);
  env.CUSTOM = 'forwarded';
  env.EDITOR = 'nvim';
  const result = ok([
    'run',
    '--agent',
    'worker',
    '--cwd',
    'config',
    bash('pwd; env'),
    '--model',
    'faux/faux-1',
  ]);
  assert.equal(result.split('\n')[0], env.XDG_CONFIG_HOME);
  for (const line of ['CUSTOM=forwarded', `HOME=${env.HOME}`, 'EDITOR=true', 'GIT_PAGER=cat'])
    assert.ok(result.split('\n').includes(line), line);
  const failed = ok([
    'run',
    '--agent',
    'worker',
    bash("printf '%60000s' x >&2; exit 23"),
    '--model',
    'faux/faux-1',
  ]);
  assert.match(failed, /^Bash exited with 23\n\[output truncated; full output: [^\n]+\]\n +x\n?$/);
  assert.equal(failed.split('[output truncated').length - 1, 1);
  assert.ok(Buffer.byteLength(failed) <= 50 * 1024 + 2048 + 1);
});

test('interrupt kills the bash group even after the shell exits with a child holding pipes', async (t) => {
  const { env, ok, idle, events, messages } = setup(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const pidFile = join(env.HOME, 'pids');
  const task = bash(`(trap '' TERM; exec sleep 15) & echo "$$ $!" > pids; exit 0`);
  ok(['send', parent, call('worker', { task, model: 'faux/faux-1' })]);
  await idle(parent);
  const id = text(messages(parent).at(-1));
  await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').includes('\n'));
  const [shell, child] = readFileSync(pidFile, 'utf8').trim().split(' ');
  await until(() => !existsSync(`/proc/${shell}`));
  assert.ok(existsSync(`/proc/${child}`));
  ok(['interrupt', id]);
  await idle(id);
  await until(() => !existsSync(`/proc/${child}`));
  const end = events(id).find((event) => event.type === 'tool_execution_end');
  assert.ok(end);
  assert.equal(end.isError, true);
  assert.ok(end.error);
  assert.match(end.error, /cancelled/);
  const last = events(id).at(-1);
  assert.equal(last?.type, 'run_end');
  assert.equal(last.stopReason, 'aborted');
  await idle(parent);
  assert.equal(text(messages(parent).at(-2)), `[worker ${id} aborted]`);
});

test('worker returns before completion; only the short worker result wakes the idle parent once', async (t) => {
  const { env, agentDir, ok, idle, messages, events, json } = setup(t);
  writeFileSync(
    join(agentDir, 'worker.md'),
    '---\nmodel: faux/faux-2:xhigh\ntools: [bash]\n---\nWork.',
  );
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1:xhigh']).trim();
  ok(['send', parent, 'parent private']);
  await idle(parent);
  ok(['send', parent, worker('assigned task')]);
  await idle(parent);
  const id = text(messages(parent).at(-1));
  await until(() => existsSync(join(env.HOME, 'ready')));
  assert.equal(json(id, 'status').state, 'running');
  const { systemPrompt, ...meta } = json(id, 'meta');
  assert.ok(systemPrompt.startsWith('Work.\n\n'));
  assert.match(systemPrompt, /<available_agents>/);
  assert.deepEqual(meta, {
    parentId: parent,
    agent: 'worker',
    tools: ['bash'],
    cwd: env.HOME,
    model: 'faux/faux-2',
    thinking: 'xhigh',
  });
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(id);
  await idle(parent);
  const workerMessages = messages(id);
  assert.deepEqual(
    workerMessages.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.equal(text(workerMessages[0]), 'assigned task');
  assert.equal(workerMessages[1].role, 'assistant');
  assert.equal(workerMessages[1].model, 'faux-2');
  assert.equal(workerMessages[1].thinkingLevel, 'xhigh');
  const reply = messages(parent).at(-1);
  assert.equal(reply?.role, 'assistant');
  assert.equal(reply.model, 'faux-1');
  assert.doesNotMatch(JSON.stringify(workerMessages), /parent private/);
  assert.doesNotMatch(JSON.stringify(messages(parent)), /worker private/);
  const report = `[worker ${id} stop] done${'.'.repeat(3000)}`;
  assert.deepEqual(messages(parent).slice(-2).map(text), [report, 'ack']);
  assert.equal(events(parent).filter((e) => e.type === 'run_start').length, 3);
  ok(['send', id, 'ordinary message']);
  await idle(id);
  await idle(parent);
  assert.equal(events(parent).filter((e) => e.type === 'user').length, 3);
  assert.equal(messages(id).length, 4);
});

test('the final worker result steers a busy parent once without cancelling bash', async (t) => {
  const { env, agentDir, ok, idle, messages, events, json, pending } = setup(t);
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
  const id = text(initial.at(-1));
  const task = bash(`touch parent-ready
    for i in {1..500}; do
      if [[ -e parent-release ]]; then printf finished; exit 0; fi
      sleep 0.02
    done
    exit 1`);
  let requestId: string;
  try {
    await wait('ready');
    assert.equal(json(id, 'meta').model, 'faux/faux-2');
    assert.equal(json(id, 'meta').thinking, 'off');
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
  assert.equal(text(messages(id).at(-1)), 'corrected');
  assert.equal(events(parent).filter((e) => e.type === 'run_start').length, 2);
  const history = messages(parent).slice(initial.length);
  const report = history.at(-2);
  assert.equal(report?.role, 'user');
  assert.equal(report.requestId, requestId);
  assert.deepEqual(
    history.map((m) => {
      const first = m.content[0];
      assert.ok(typeof first !== 'string');
      return [m.role, first.type === 'toolCall' ? first.name : text(m)];
    }),
    [
      ['user', task],
      ['assistant', 'bash'],
      ['toolResult', 'finished'],
      ['user', `[worker ${id} stop] corrected`],
      ['assistant', 'ack'],
    ],
  );
});

test('failed worker reports status without presenting a partial answer as success', async (t) => {
  const { ok, idle, messages, events } = setup(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'fail', model: 'faux/faux-1' })]);
  // The worker can report immediately, so don't probe the parent's lock yet.
  await until(() => messages(parent).some((m) => m.role === 'toolResult'));
  const id = text(messages(parent).find((m) => m.role === 'toolResult'));
  await idle(id);
  await idle(parent);
  assert.equal(events(id).find((e) => e.type === 'error')?.message, 'failed');
  assert.equal(text(messages(parent).at(-2)), `[worker ${id} error] failed`);

  ok(['send', parent, call('worker', { task: 'fail-empty', model: 'faux/faux-1' })]);
  await until(() => messages(parent).filter((m) => m.role === 'toolResult').length === 2);
  const emptyId = text(messages(parent).findLast((m) => m.role === 'toolResult'));
  await idle(emptyId);
  await idle(parent);
  assert.equal(events(emptyId).find((e) => e.type === 'error')?.message, 'Model failed');
  assert.equal(text(messages(parent).at(-2)), `[worker ${emptyId} error] Model failed`);
});

test('worker starts a selected described agent and receives its report', async (t) => {
  const { env, agentDir, ok, idle, messages, json } = setup(t);
  writeFileSync(
    join(agentDir, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Reviews code changes\nmodel: faux/faux-2\ntools: [bash]\n---\nReview.',
  );
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, worker('assigned task', 'reviewer')]);
  await idle(parent);
  const id = text(messages(parent).at(-1));
  assert.equal(json(id, 'meta').agent, 'reviewer');
  assert.equal(json(id, 'meta').model, 'faux/faux-2');
  const prompt = json(id, 'meta').systemPrompt;
  assert.ok(prompt.startsWith('Review.\n\n'));
  assert.match(prompt, /<available_agents>/);
  assert.deepEqual(json(id, 'meta').tools, ['bash']);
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
  const report = `[worker ${id} stop] done${'.'.repeat(3000)}`;
  assert.deepEqual(messages(parent).slice(-2).map(text), [report, 'ack']);
});

test('worker tool defaults to the worker agent without a description and refuses delegation from a child worker', async (t) => {
  const { env, agentDir, ok, idle, messages, events, json } = setup(t);
  writeFileSync(
    join(agentDir, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Reviews tasks\ntools: [bash]\n---\nReview.',
  );
  writeFileSync(join(agentDir, 'worker.md'), '---\ntools: [worker, bash]\n---\nWork.');
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, worker('assigned task')]);
  await idle(parent);
  const child = text(messages(parent).at(-1));
  assert.equal(json(child, 'meta').agent, 'worker');
  assert.deepEqual(json(child, 'meta').tools, ['worker', 'bash']);
  await until(() => existsSync(join(env.HOME, 'ready')));
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(child);
  await idle(parent);
  assert.equal(text(messages(parent).at(-2)), `[worker ${child} stop] done${'.'.repeat(3000)}`);
  ok(['send', child, worker('nested task', 'reviewer')]);
  await idle(child);
  const end = events(child).find((event) => event.type === 'tool_execution_end');
  assert.ok(end);
  assert.equal(end.isError, true);
  assert.match(end.error ?? '', /Workers cannot delegate/);
  assert.deepEqual(
    ok(['ls'])
      .trim()
      .split('\n')
      .map((row) => row.split('\t')[0])
      .sort(),
    [parent, child].sort(),
  );
});

test('worker with id continues an idle or running worker and reports once per run', async (t) => {
  const { env, ok, idle, messages, events, json, pending } = setup(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'assigned task', model: 'faux/faux-1' })]);
  await idle(parent);
  const worker = text(messages(parent).at(-1));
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
      .map(text),
    ['assigned task', 'steered task'],
  );
  function reports() {
    return messages(parent)
      .filter((message) => message.role === 'user')
      .map(text)
      .filter((value) => value.startsWith(`[worker ${worker}`));
  }
  assert.deepEqual(reports(), [`[worker ${worker} stop] ack`]);

  ok(['send', parent, workerById(worker, 'idle follow up')]);
  await idle(parent);
  await idle(worker);
  await idle(parent);

  assert.equal(events(worker).filter((event) => event.type === 'run_start').length, 2);
  assert.deepEqual(
    messages(worker)
      .filter((message) => message.role === 'user')
      .map(text),
    ['assigned task', 'steered task', 'idle follow up'],
  );
  assert.deepEqual(reports(), [`[worker ${worker} stop] ack`, `[worker ${worker} stop] ack`]);
});

test('worker with id reports a startup failure once and recovers without losing input', async (t) => {
  const { agentDir, ok, idle, messages, events, json, path, pending, unlocked } = setup(t);
  writeFileSync(join(agentDir, 'worker.md'), '---\ntools: [bash]\nmodel: faux/missing\n---\nWork.');
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, worker('first task')]);
  await idle(parent);
  const workerId = text(messages(parent).find((message) => message.role === 'toolResult'));
  // The worker publishes its error before queuing the report and releasing its lock.
  await until(() => json(workerId, 'status').state === 'error' && unlocked(workerId));
  await idle(parent);
  assert.equal(pending(workerId).length, 1);
  assert.equal(
    events(workerId).find((event) => event.type === 'error')?.message,
    'Unknown model: faux/missing',
  );
  assert.deepEqual(
    messages(parent)
      .filter((message) => message.role === 'user')
      .map(text)
      .filter((value) => value.startsWith(`[worker ${workerId}`)),
    [`[worker ${workerId} error] Unknown model: faux/missing`],
  );
  assert.deepEqual(messages(workerId), []);

  const metaPath = path(workerId, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  meta.model = 'faux/faux-1';
  writeFileSync(metaPath, JSON.stringify(meta));
  ok(['send', parent, workerById(workerId, 'second task')]);
  await idle(parent);
  await idle(workerId);
  await idle(parent);

  assert.equal(json(workerId, 'status').state, 'idle');
  assert.deepEqual(pending(workerId), []);
  assert.deepEqual(
    messages(workerId)
      .filter((message) => message.role === 'user')
      .map(text),
    ['first task', 'second task'],
  );
  const reports = messages(parent)
    .filter((message) => message.role === 'user')
    .map(text)
    .filter((value) => value.startsWith(`[worker ${workerId}`));
  assert.equal(reports.length, 2);
  assert.equal(reports.at(-1), `[worker ${workerId} stop] ack`);
});

test('worker with id rejects creation options, unknown ids and another parent', async (t) => {
  const { ok, idle, messages, events } = setup(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'first', model: 'faux/faux-1' })]);
  await idle(parent);
  const worker = text(messages(parent).find((message) => message.role === 'toolResult'));
  await idle(worker);
  await idle(parent);
  function sessions() {
    return ok(['ls'])
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((row) => row.split('\t')[0])
      .sort();
  }
  const before = [parent, other, worker].sort();
  assert.deepEqual(sessions(), before);
  async function attempt(args: ToolCall['arguments']) {
    const count = events(other).filter((event) => event.type === 'tool_execution_end').length;
    ok(['send', other, call('worker', args)]);
    await idle(other);
    const ends = events(other).filter((event) => event.type === 'tool_execution_end');
    assert.equal(ends.length, count + 1);
    const end = ends.at(-1);
    if (end?.type !== 'tool_execution_end') assert.fail('expected tool_execution_end');
    assert.equal(end.isError, true);
    assert.deepEqual(sessions(), before);
    return end.error ?? '';
  }
  for (const options of [
    { agent: 'worker' },
    { model: 'faux/faux-2' },
  ] as ToolCall['arguments'][]) {
    assert.match(
      await attempt({ task: 'x', id: worker, ...options }),
      /Cannot use agent or model with id/,
    );
  }
  assert.match(
    await attempt({ task: 'x', id: '00000000-0000-0000-0000-000000000000' }),
    /Unknown session: 00000000-0000-0000-0000-000000000000/,
  );
  assert.match(await attempt({ task: 'x', id: worker }), /Not a child session/);
});

test('worker tool resolves the worker agent from inherited session cwd and passes it to the child', async (t) => {
  const { env, agentDir, ok, idle, messages, json } = setup(t);
  const { nested } = gitProject(env.HOME);
  writeFileSync(
    join(agentDir, 'worker.md'),
    '---\nname: worker\ndescription: Global worker\ntools: [bash]\n---\nGlobal work.',
  );
  writeAgent(
    nested,
    'worker',
    '---\nname: worker\ndescription: Local worker\nmodel: faux/faux-2\ntools: [bash]\n---\nLocal work.',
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
  const child = text(messages(parent).at(-1));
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
  assert.equal(text(messages(parent).at(-2)), `[worker ${child} stop] done${'.'.repeat(3000)}`);
});

test('worker saves long reports and the parent can read them after worker removal', async (t) => {
  const { env, ok, idle, messages, path: sessionPath } = setup(t);
  const spill = join(env.HOME, 'tmp');
  mkdirSync(spill);
  env.TMPDIR = spill;
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'long task', model: 'faux/faux-1' })]);
  await until(() => messages(parent).some((message) => message.role === 'toolResult'));
  const worker = text(messages(parent).find((message) => message.role === 'toolResult'));
  function reports() {
    return messages(parent)
      .filter((message) => message.role === 'user')
      .map(text)
      .filter((value) => value.startsWith(`[worker ${worker}`));
  }
  await until(() => reports().length === 1);
  await idle(worker);
  await idle(parent);

  const first = reports()[0];
  const match = /\[output truncated; full output: ([^\n]+)\]/.exec(first);
  assert.ok(match, first.slice(-300));
  const path = match[1];
  const full = `[worker ${worker} stop] done${'.'.repeat(50 * 1024)}`;
  assert.equal(readFileSync(path, 'utf8'), full);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(Buffer.byteLength(first) <= 50 * 1024 + 2048);

  rmSync(sessionPath(worker), { recursive: true, force: true });
  assert.equal(readFileSync(path, 'utf8'), full);
});

test('worker startup errors use the same saved cap', async (t) => {
  const { env, extension, ok, idle, messages, unlocked } = setup(t);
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
  const worker = text(messages(parent).find((entry) => entry.role === 'toolResult'));
  function reports() {
    return messages(parent)
      .filter((entry) => entry.role === 'user')
      .map(text)
      .filter((value) => value.startsWith(`[worker ${worker}`));
  }
  await until(() => reports().length === 1 && unlocked(worker));
  await idle(parent);

  const first = reports()[0];
  const match = /\[output truncated; full output: ([^\n]+)\]/.exec(first);
  assert.ok(match, first.slice(-300));
  const path = match[1];
  const full = `[worker ${worker} error] ${message}`;
  assert.equal(readFileSync(path, 'utf8'), full);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});
