import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fauxToolCall, type ToolCall } from '@earendil-works/pi-ai';
import { createSlopq } from '../src/api.ts';
import { createRegistry, loadExtensions } from '../src/registry.ts';
import { type SessionMessage, sessionConfig } from '../src/session.ts';
import { home, until, withEnv, writeAgent } from './home.ts';

const call = (name: string, args: ToolCall['arguments']) =>
  JSON.stringify(fauxToolCall(name, args));
const bash = (command: string) => call('bash', { command });
const delegate = (task: string, agent?: string) =>
  call('delegate', agent === undefined ? { task } : { task, agent });
const delegateById = (id: string, task: string) => call('delegate', { task, id });

function text(message: SessionMessage | undefined) {
  assert.ok(message && typeof message.content !== 'string');
  const block = message.content[0];
  assert.equal(block.type, 'text');
  return block.text;
}

function setup(t: TestContext) {
  const h = home(t);
  const { env } = h;
  env.NODE_OPTIONS = `--import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  return h;
}

test('XDG tools register, but project extensions and unlisted tools stay unavailable', (t) => {
  const { env, agentDir, cli, ok } = setup(t);
  const extensions = join(env.XDG_CONFIG_HOME, 'slopq/extensions');
  mkdirSync(extensions);
  writeFileSync(
    join(extensions, 'where.mjs'),
    `export default api => api.registerTool({
    name: 'where', label: 'Where', description: 'Show agent and cwd', parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: api.session.agent + ':' + api.session.cwd }] }; }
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
    ok(['run', delegate('work'), '--agent', 'worker', '--model', 'faux/faux-1']),
    /Tool delegate not found/,
  );
  assert.match(
    ok(['run', delegate('work'), '--agent', 'orchestrator', '--model', 'faux/faux-1']),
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

test('worker bash limits environment and output, respects cwd and surfaces errors', (t) => {
  const { env, ok } = setup(t);
  env.OPENAI_API_KEY = env.OTHER_SECRET = 'sentinel';
  env.BASH_ENV = join(env.HOME, 'profile');
  writeFileSync(env.BASH_ENV, 'echo profile-loaded');
  env.LANG = 'C';
  env.TERM = 'dumb';
  env.TMPDIR = env.HOME;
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
  assert.doesNotMatch(result, /sentinel|profile-loaded|BASH_ENV|NODE_OPTIONS|XDG_/);
  for (const key of ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR'])
    assert.ok(result.includes(`${key}=${env[key]}\n`));
  const failed = ok([
    'run',
    '--agent',
    'worker',
    bash("printf '%50000s' x >&2; exit 23"),
    '--model',
    'faux/faux-1',
  ]);
  assert.match(failed, /^Bash exited with 23\n +\n\[output truncated\]\n$/);
  assert.ok(failed.length < 33000);
});

test('interrupt kills the bash group even after the shell exits with a child holding pipes', async (t) => {
  const { env, ok, idle, events, messages } = setup(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const pidFile = join(env.HOME, 'pids');
  const task = bash(`(trap '' TERM; exec sleep 15) & echo "$$ $!" > pids; exit 0`);
  ok(['send', parent, delegate(task)]);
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

test('delegate returns before completion; only the short worker result wakes the idle parent once', async (t) => {
  const { env, agentDir, ok, idle, messages, events, json } = setup(t);
  writeFileSync(join(agentDir, 'worker.md'), '---\nmodel: faux/faux-2\ntools: [bash]\n---\nWork.');
  const parent = ok([
    'new',
    '--agent',
    'orchestrator',
    '--dir',
    'config',
    '--thinking',
    'xhigh',
    '--model',
    'faux/faux-1',
  ]).trim();
  ok(['send', parent, 'parent private']);
  await idle(parent);
  ok(['send', parent, delegate('assigned task')]);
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
    dirs: [env.XDG_CONFIG_HOME],
    model: 'faux/faux-2',
    thinking: 'xhigh',
  });
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(id);
  await idle(parent);
  const worker = messages(id);
  assert.deepEqual(
    worker.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.equal(text(worker[0]), 'assigned task');
  assert.equal(worker[1].role, 'assistant');
  assert.equal(worker[1].model, 'faux-2');
  assert.equal(worker[1].thinkingLevel, 'xhigh');
  const reply = messages(parent).at(-1);
  assert.equal(reply?.role, 'assistant');
  assert.equal(reply.model, 'faux-1');
  assert.doesNotMatch(JSON.stringify(worker), /parent private/);
  assert.doesNotMatch(JSON.stringify(messages(parent)), /worker private/);
  const report = `[worker ${id} stop] done${'.'.repeat(1996)}…`;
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
  const file = (name: string) => join(env.HOME, name);
  const wait = (name: string) => until(() => existsSync(file(name)));
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [delegate, bash]\n---\nTest.');
  writeFileSync(join(agentDir, 'worker.md'), '---\nthinking: off\ntools: [bash]\n---\nWork.');
  const parent = ok([
    'new',
    '--agent',
    'tester',
    '--model',
    'faux/faux-2',
    '--thinking',
    'medium',
  ]).trim();
  ok(['send', parent, delegate('assigned task')]);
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
  ok(['send', parent, delegate('fail')]);
  // The worker can report immediately, so don't probe the parent's lock yet.
  await until(() => messages(parent).some((m) => m.role === 'toolResult'));
  const id = text(messages(parent).find((m) => m.role === 'toolResult'));
  await idle(id);
  await idle(parent);
  assert.equal(events(id).find((e) => e.type === 'error')?.message, 'failed');
  assert.equal(text(messages(parent).at(-2)), `[worker ${id} error]`);
});

test('delegate uses a static description and accepts described or worker targets unless self', async (t) => {
  const { env } = home(t);
  withEnv(t, env);
  writeAgent(
    env.HOME,
    'reviewer',
    '---\nname: reviewer\ndescription: Reviews code changes\ntools: [bash]\n---\nSECRET REVIEW PROMPT',
  );
  writeAgent(env.HOME, 'plain', '---\ntools: [bash]\n---\nSECRET PLAIN PROMPT');
  writeAgent(env.HOME, 'default', '---\ndescription: Default replacement\n---\nSECRET DEFAULT');
  writeAgent(env.HOME, 'orchestrator', '---\ndescription: Current agent\n---\nSECRET ORCHESTRATOR');
  writeAgent(
    env.HOME,
    'delegator',
    '---\ndescription: Can delegate\ntools: [delegate, bash]\n---\nSECRET DELEGATOR',
  );
  writeAgent(env.HOME, 'broken', '---\nname: wrong\ndescription: Broken\n---\nSECRET BROKEN');
  writeAgent(env.HOME, 'worker', '---\ntools: [bash]\n---\nSECRET WORKER');
  const session = {
    ...sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: env.HOME }),
    tools: ['delegate'],
  };
  const ctx = {
    session,
    slopq: createSlopq(session),
    models: createRegistry(),
    messages: [],
    signal: undefined,
  };
  const { tools } = await loadExtensions(ctx);
  const tool = tools.get('delegate');
  assert.ok(tool);
  const toolDescription = tool.description ?? '';
  assert.match(toolDescription, /agent defaults to worker/);
  assert.match(toolDescription, /id of an earlier worker/);
  assert.doesNotMatch(toolDescription, /reviewer:|worker:|SECRET|Available agents/);
  const parameters = tool.parameters as {
    properties: { agent: { enum?: string[] }; id: { type?: string } };
  };
  assert.equal(parameters.properties.agent.enum, undefined);
  assert.equal(parameters.properties.id.type, 'string');
  const run = (agent?: string) =>
    tool.execute(
      'call',
      agent === undefined ? { task: 'work' } : { task: 'work', agent },
      undefined,
      undefined,
    );
  for (const agent of ['orchestrator', 'plain', 'broken', 'missing']) {
    await assert.rejects(run(agent), /Agent not available for delegation/);
  }
  for (const agent of ['reviewer', 'default', 'delegator', 'worker']) {
    await assert.rejects(run(agent), /requires a persistent session/);
  }
  await assert.rejects(run(), /requires a persistent session/);
  writeAgent(
    env.HOME,
    'reviewer',
    '---\nname: reviewer\ndescription: Reviews code changes\ntools: [delegate]\n---\nSECRET',
  );
  await assert.rejects(run('reviewer'), /requires a persistent session/);
  writeAgent(env.HOME, 'reviewer', '---\nname: reviewer\ntools: [bash]\n---\nSECRET');
  await assert.rejects(run('reviewer'), /Agent not available for delegation/);
  writeAgent(
    env.HOME,
    'worker',
    '---\ndescription: Worker with delegate\ntools: [delegate]\n---\nSECRET',
  );
  await assert.rejects(run('worker'), /requires a persistent session/);
  await assert.rejects(run(), /requires a persistent session/);
  writeAgent(env.HOME, 'worker', '---\ntools: [bash]\n---\nSECRET');
  await assert.rejects(run('worker'), /requires a persistent session/);
  await assert.rejects(run(), /requires a persistent session/);
});

test('delegate rejects self even when the current agent can delegate', async (t) => {
  const { env } = home(t);
  withEnv(t, env);
  writeAgent(
    env.HOME,
    'worker',
    '---\nname: worker\ndescription: Delegating worker\ntools: [delegate, bash]\n---\nSECRET',
  );
  writeAgent(
    env.HOME,
    'reviewer',
    '---\nname: reviewer\ndescription: Reviewer\ntools: [bash]\n---\nSECRET',
  );
  const session = {
    ...sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd: env.HOME }),
    tools: ['delegate'],
  };
  const { tools } = await loadExtensions({
    session,
    slopq: createSlopq(session),
    models: createRegistry(),
    messages: [],
    signal: undefined,
  });
  const tool = tools.get('delegate');
  assert.ok(tool);
  await assert.rejects(
    tool.execute('call', { task: 'work', agent: 'worker' }, undefined, undefined),
    /Agent not available for delegation: worker/,
  );
  await assert.rejects(
    tool.execute('call', { task: 'work', agent: 'reviewer' }, undefined, undefined),
    /requires a persistent session/,
  );
});

test('delegate registration does not read agent directories', async (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  rmSync(agentDir, { recursive: true });
  writeFileSync(agentDir, 'not a directory');
  const session = {
    agent: 'default',
    model: 'faux/faux-1',
    thinking: 'off' as const,
    tools: [],
    systemPrompt: '',
    cwd: env.HOME,
    dirs: [],
  };
  const { tools } = await loadExtensions({
    session,
    slopq: createSlopq(session),
    models: createRegistry(),
    messages: [],
    signal: undefined,
  });
  assert.ok(tools.get('delegate'));
});

test('delegate starts a selected described agent and receives its report', async (t) => {
  const { env, agentDir, ok, idle, messages, json } = setup(t);
  writeFileSync(
    join(agentDir, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Reviews code changes\nmodel: faux/faux-2\ntools: [bash]\n---\nReview.',
  );
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, delegate('assigned task', 'reviewer')]);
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
  const report = `[worker ${id} stop] done${'.'.repeat(1996)}…`;
  assert.deepEqual(messages(parent).slice(-2).map(text), [report, 'ack']);
});

test('delegate defaults to worker without description and refuses delegation from a worker', async (t) => {
  const { env, agentDir, ok, idle, messages, events, json } = setup(t);
  writeFileSync(
    join(agentDir, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Reviews tasks\ntools: [bash]\n---\nReview.',
  );
  writeFileSync(join(agentDir, 'worker.md'), '---\ntools: [delegate, bash]\n---\nWork.');
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, delegate('assigned task')]);
  await idle(parent);
  const child = text(messages(parent).at(-1));
  assert.equal(json(child, 'meta').agent, 'worker');
  assert.deepEqual(json(child, 'meta').tools, ['delegate', 'bash']);
  await until(() => existsSync(join(env.HOME, 'ready')));
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(child);
  await idle(parent);
  assert.equal(text(messages(parent).at(-2)), `[worker ${child} stop] done${'.'.repeat(1996)}…`);
  ok(['send', child, delegate('nested task', 'reviewer')]);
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

test('delegate with id continues an idle or running worker and reports once per run', async (t) => {
  const { env, ok, idle, messages, events, json, pending } = setup(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, delegate('assigned task')]);
  await idle(parent);
  const worker = text(messages(parent).at(-1));
  await until(() => existsSync(join(env.HOME, 'ready')));
  assert.equal(json(worker, 'status').state, 'running');

  ok(['send', parent, delegateById(worker, 'steered task')]);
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
  const reports = () =>
    messages(parent)
      .filter((message) => message.role === 'user')
      .map(text)
      .filter((value) => value.startsWith(`[worker ${worker}`));
  assert.deepEqual(reports(), [`[worker ${worker} stop] ack`]);

  ok(['send', parent, delegateById(worker, 'idle follow up')]);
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

test('delegate with id recovers an error-state worker and sends no report for a startup failure', async (t) => {
  const { agentDir, ok, idle, messages, events, json, path, pending } = setup(t);
  writeFileSync(join(agentDir, 'worker.md'), '---\ntools: [bash]\nmodel: faux/missing\n---\nWork.');
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, delegate('first task')]);
  await idle(parent);
  const worker = text(messages(parent).at(-1));
  await until(() => json(worker, 'status').state === 'error');
  assert.equal(pending(worker).length, 1);
  assert.equal(
    events(worker).find((event) => event.type === 'error')?.message,
    'Unknown model: faux/missing',
  );
  assert.equal(
    messages(parent).some(
      (message) => message.role === 'user' && text(message).startsWith(`[worker ${worker}`),
    ),
    false,
  );

  const metaPath = path(worker, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  meta.model = 'faux/faux-1';
  writeFileSync(metaPath, JSON.stringify(meta));
  ok(['send', parent, delegateById(worker, 'second task')]);
  await idle(parent);
  await idle(worker);
  await idle(parent);

  assert.equal(json(worker, 'status').state, 'idle');
  assert.deepEqual(pending(worker), []);
  assert.deepEqual(
    messages(worker)
      .filter((message) => message.role === 'user')
      .map(text),
    ['first task', 'second task'],
  );
  const reports = messages(parent)
    .filter((message) => message.role === 'user')
    .map(text)
    .filter((value) => value.startsWith(`[worker ${worker}`));
  assert.ok(reports.length >= 1);
  assert.equal(reports.at(-1), `[worker ${worker} stop] ack`);
});

test('delegate with id rejects agent, unknown ids and another parent without creating sessions', async (t) => {
  const { ok, idle, messages, events } = setup(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, delegate('first')]);
  await idle(parent);
  const worker = text(messages(parent).find((message) => message.role === 'toolResult'));
  await idle(worker);
  await idle(parent);
  const sessions = () =>
    ok(['ls'])
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((row) => row.split('\t')[0])
      .sort();
  const before = [parent, other, worker].sort();
  assert.deepEqual(sessions(), before);
  const attempt = async (args: ToolCall['arguments']) => {
    const count = events(other).filter((event) => event.type === 'tool_execution_end').length;
    ok(['send', other, call('delegate', args)]);
    await idle(other);
    const ends = events(other).filter((event) => event.type === 'tool_execution_end');
    assert.equal(ends.length, count + 1);
    const end = ends.at(-1);
    if (end?.type !== 'tool_execution_end') assert.fail('expected tool_execution_end');
    assert.equal(end.isError, true);
    assert.deepEqual(sessions(), before);
    return end.error ?? '';
  };
  assert.match(
    await attempt({ task: 'x', id: worker, agent: 'worker' }),
    /Cannot use agent with id/,
  );
  assert.match(
    await attempt({ task: 'x', id: '00000000-0000-0000-0000-000000000000' }),
    /Unknown session: 00000000-0000-0000-0000-000000000000/,
  );
  assert.match(await attempt({ task: 'x', id: worker }), /Not a child session/);
});

test('delegate discovery and revalidation use session cwd instead of process cwd', async (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'project');
  const localAgents = join(project, '.agents', 'agents');
  mkdirSync(localAgents, { recursive: true });
  writeFileSync(
    join(localAgents, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Local reviewer\ntools: [bash]\n---\nLocal prompt',
  );
  writeFileSync(
    join(agentDir, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Global reviewer\ntools: [bash]\n---\nGlobal prompt',
  );
  const session = {
    ...sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: project }),
    tools: ['delegate'],
  };
  const ctx = {
    session,
    slopq: createSlopq(session),
    models: createRegistry(),
    messages: [],
    signal: undefined,
  };
  const { tools } = await loadExtensions(ctx);
  const tool = tools.get('delegate');
  assert.ok(tool);
  assert.match(tool.description ?? '', /agent defaults to worker/);
  await assert.rejects(
    tool.execute('call', { task: 'work', agent: 'reviewer' }, undefined, undefined),
    /requires a persistent session/,
  );
  writeFileSync(join(localAgents, 'reviewer.md'), '---\nname: wrong\n---\nBroken');
  await assert.rejects(
    tool.execute('call', { task: 'work', agent: 'reviewer' }, undefined, undefined),
    /Agent not available for delegation/,
  );
});

test('delegate resolves worker from inherited session cwd and passes it to the child', async (t) => {
  const { env, agentDir, ok, idle, messages, json } = setup(t);
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeFileSync(
    join(agentDir, 'worker.md'),
    '---\nname: worker\ndescription: Global worker\ntools: [bash]\n---\nGlobal work.',
  );
  const localAgents = join(nested, '.agents', 'agents');
  mkdirSync(localAgents, { recursive: true });
  writeFileSync(
    join(localAgents, 'worker.md'),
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
  ok(['send', parent, delegate('assigned task')]);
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
  assert.equal(text(messages(parent).at(-2)), `[worker ${child} stop] done${'.'.repeat(1996)}…`);
});
