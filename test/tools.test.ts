import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fauxToolCall, type ToolCall } from '@earendil-works/pi-ai';
import { type SessionMessage, sessionConfig } from '../src/session.ts';
import { createSlopq } from '../src/slopq.ts';
import { createRegistry, loadExtensions } from '../src/tools.ts';
import { home, until } from './home.ts';

const call = (name: string, args: ToolCall['arguments']) =>
  JSON.stringify(fauxToolCall(name, args));
const bash = (command: string) => call('bash', { command });
const delegate = (task: string, agent?: string) =>
  call('delegate', agent === undefined ? { task } : { task, agent });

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
  env.SLOPQ_MODEL = 'faux/faux-1';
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
  assert.equal(ok(['run', call('where', {}), '--agent', 'tester']), `tester:${env.HOME}\n`);
  assert.match(ok(['run', call('where', {}), '--agent', 'default']), /Tool where not found/);
  assert.match(
    ok(['run', bash('touch unexpected'), '--agent', 'orchestrator']),
    /Tool bash not found/,
  );
  assert.ok(!existsSync(join(env.HOME, 'unexpected')));
  assert.match(ok(['run', delegate('work'), '--agent', 'worker']), /Tool delegate not found/);
  assert.match(
    ok(['run', delegate('work'), '--agent', 'orchestrator']),
    /requires a persistent session/,
  );
  assert.equal(ok(['ls']), '');
  mkdirSync(join(env.HOME, 'extensions'));
  writeFileSync(join(env.HOME, 'extensions/local.mjs'), 'throw new Error("project code ran")');
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [local]\n---');
  assert.match(cli(['run', 'x', '--agent', 'tester']).stderr, /Unknown tool: local/);
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [../local]\n---');
  assert.match(cli(['new', '--agent', 'tester']).stderr, /Agent tools/);
});

test('worker bash limits environment and output, respects cwd and surfaces errors', (t) => {
  const { env, ok } = setup(t);
  env.OPENAI_API_KEY = env.OTHER_SECRET = 'sentinel';
  env.BASH_ENV = join(env.HOME, 'profile');
  writeFileSync(env.BASH_ENV, 'echo profile-loaded');
  env.LANG = 'C';
  env.TERM = 'dumb';
  env.TMPDIR = env.HOME;
  const result = ok(['run', '--agent', 'worker', '--cwd', 'config', bash('pwd; env')]);
  assert.equal(result.split('\n')[0], env.XDG_CONFIG_HOME);
  assert.doesNotMatch(result, /sentinel|profile-loaded|BASH_ENV|NODE_OPTIONS|XDG_/);
  for (const key of ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR'])
    assert.ok(result.includes(`${key}=${env[key]}\n`));
  const failed = ok(['run', '--agent', 'worker', bash("printf '%50000s' x >&2; exit 23")]);
  assert.match(failed, /^Bash exited with 23\n +\n\[output truncated\]\n$/);
  assert.ok(failed.length < 33000);
});

test('interrupt kills the bash group even after the shell exits with a child holding pipes', async (t) => {
  const { env, ok, idle, events, messages } = setup(t);
  const parent = ok(['new', '--agent', 'orchestrator']).trim();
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
  ]).trim();
  env.SLOPQ_THINKING = 'low';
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
  env.SLOPQ_THINKING = 'medium';
  const parent = ok(['new', '--agent', 'tester', '--model', 'faux/faux-2']).trim();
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
  const parent = ok(['new', '--agent', 'orchestrator']).trim();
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
  const { env, agentDir } = home(t);
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  const writeAgent = (id: string, source: string) =>
    writeFileSync(join(agentDir, `${id}.md`), source);
  writeAgent(
    'reviewer',
    '---\nname: reviewer\ndescription: Reviews code changes\ntools: [bash]\n---\nSECRET REVIEW PROMPT',
  );
  writeAgent('plain', '---\ntools: [bash]\n---\nSECRET PLAIN PROMPT');
  writeAgent('default', '---\ndescription: Default replacement\n---\nSECRET DEFAULT');
  writeAgent('orchestrator', '---\ndescription: Current agent\n---\nSECRET ORCHESTRATOR');
  writeAgent(
    'delegator',
    '---\ndescription: Can delegate\ntools: [delegate, bash]\n---\nSECRET DELEGATOR',
  );
  writeAgent('broken', '---\nname: wrong\ndescription: Broken\n---\nSECRET BROKEN');
  writeAgent('worker', '---\ntools: [bash]\n---\nSECRET WORKER');
  const session = {
    ...sessionConfig({ agent: 'orchestrator', cwd: env.HOME }),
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
  assert.doesNotMatch(toolDescription, /reviewer:|worker:|SECRET|Available agents/);
  const parameters = tool.parameters as { properties: { agent: { enum?: string[] } } };
  assert.equal(parameters.properties.agent.enum, undefined);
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
    'reviewer',
    '---\nname: reviewer\ndescription: Reviews code changes\ntools: [delegate]\n---\nSECRET',
  );
  await assert.rejects(run('reviewer'), /requires a persistent session/);
  writeAgent('reviewer', '---\nname: reviewer\ntools: [bash]\n---\nSECRET');
  await assert.rejects(run('reviewer'), /Agent not available for delegation/);
  writeAgent('worker', '---\ndescription: Worker with delegate\ntools: [delegate]\n---\nSECRET');
  await assert.rejects(run('worker'), /requires a persistent session/);
  await assert.rejects(run(), /requires a persistent session/);
  writeAgent('worker', '---\ntools: [bash]\n---\nSECRET');
  await assert.rejects(run('worker'), /requires a persistent session/);
  await assert.rejects(run(), /requires a persistent session/);
});

test('delegate rejects self even when the current agent can delegate', async (t) => {
  const { env, agentDir } = home(t);
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  const writeAgent = (id: string, source: string) =>
    writeFileSync(join(agentDir, `${id}.md`), source);
  writeAgent(
    'worker',
    '---\nname: worker\ndescription: Delegating worker\ntools: [delegate, bash]\n---\nSECRET',
  );
  writeAgent('reviewer', '---\nname: reviewer\ndescription: Reviewer\ntools: [bash]\n---\nSECRET');
  const session = {
    ...sessionConfig({ agent: 'worker', cwd: env.HOME }),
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
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  rmSync(agentDir, { recursive: true });
  writeFileSync(agentDir, 'not a directory');
  const session = { agent: 'default', tools: [], systemPrompt: '', cwd: env.HOME, dirs: [] };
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
  const parent = ok(['new', '--agent', 'orchestrator']).trim();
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

test('delegate defaults to worker without description and supports nested delegation', async (t) => {
  const { env, agentDir, ok, idle, messages, json } = setup(t);
  const worker = join(agentDir, 'worker.md');
  writeFileSync(
    join(agentDir, 'reviewer.md'),
    '---\nname: reviewer\ndescription: Reviews tasks\ntools: [bash]\n---\nReview.',
  );
  writeFileSync(worker, '---\ntools: [bash]\n---\nWork.');
  const parent = ok(['new', '--agent', 'orchestrator']).trim();
  ok(['send', parent, delegate('assigned task')]);
  await idle(parent);
  const child = text(messages(parent).at(-1));
  assert.equal(json(child, 'meta').agent, 'worker');
  await until(() => existsSync(join(env.HOME, 'ready')));
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(child);
  await idle(parent);
  assert.equal(text(messages(parent).at(-2)), `[worker ${child} stop] done${'.'.repeat(1996)}…`);
  rmSync(join(env.HOME, 'ready'));
  rmSync(join(env.HOME, 'release'));
  writeFileSync(
    worker,
    '---\nname: worker\ndescription: Delegating worker\ntools: [delegate, bash]\n---\nWork.',
  );
  ok(['send', parent, delegate('assigned task', 'worker')]);
  await idle(parent);
  const nested = text(messages(parent).at(-1));
  assert.notEqual(nested, child);
  assert.equal(json(nested, 'meta').agent, 'worker');
  assert.deepEqual(json(nested, 'meta').tools, ['delegate', 'bash']);
  await until(() => existsSync(join(env.HOME, 'ready')));
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(nested);
  await idle(parent);
  ok(['send', nested, delegate('nested task', 'reviewer')]);
  await idle(nested);
  const grandchild = text(messages(nested).at(-1));
  const grandMeta = json(grandchild, 'meta');
  assert.equal(grandMeta.agent, 'reviewer');
  assert.equal(grandMeta.parentId, nested);
  assert.deepEqual(grandMeta.tools, ['bash']);
  await idle(grandchild);
  assert.deepEqual(
    ok(['ls'])
      .trim()
      .split('\n')
      .map((row) => row.split('\t')[0])
      .sort(),
    [parent, child, nested, grandchild].sort(),
  );
});

test('delegate discovery and revalidation use session cwd instead of process cwd', async (t) => {
  const { env, agentDir } = home(t);
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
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
    ...sessionConfig({ agent: 'orchestrator', cwd: project }),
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
  const parent = ok(['new', '--agent', 'orchestrator', '--cwd', nested]).trim();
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
