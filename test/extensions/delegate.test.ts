import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { contentText, type JsonObject } from '@earendil-works/pi-ai';
import { createSlopq } from '../../src/api.ts';
import { send } from '../../src/runner.ts';
import {
  createSession,
  loadSession,
  type SessionMessage,
  sessionConfig,
} from '../../src/session.ts';
import '../faux.ts';
import { localHome, until, withEnv, writeAgent } from '../home.ts';
import { call, delegateById, directTools, runTool, toolHome } from '../tool-helpers.ts';

function text(message: SessionMessage | undefined) {
  assert.ok(message && typeof message.content !== 'string');
  return contentText(message.content);
}

function toolText(messages: SessionMessage[], name: string) {
  const message = messages.findLast(
    (entry) => entry.role === 'toolResult' && entry.toolName === name,
  );
  assert.ok(message, name);
  return text(message);
}

function reports(messages: SessionMessage[], worker: string) {
  return messages
    .filter((message) => message.role === 'user')
    .map(text)
    .filter((value) => value.startsWith(`[worker ${worker}`));
}

async function delegateTools(t: TestContext, settings: unknown) {
  const h = localHome(t);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected network request');
  });
  h.settings(settings);
  const parent = createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    thinking: 'xhigh',
    cwd: h.env.HOME,
  });
  const session = loadSession(parent.id);
  const slopq = createSlopq(session);
  slopq.send = async () => undefined;
  return { ...h, slopq, tools: await directTools(session, slopq) };
}

test('delegate uses a static description and accepts described or worker targets unless self', async (t) => {
  const { env } = localHome(t);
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
  const tools = await directTools(session);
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
    runTool(tools, 'delegate', agent === undefined ? { task: 'work' } : { task: 'work', agent });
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
  const { env } = localHome(t);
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
  const tools = await directTools(session);
  await assert.rejects(
    runTool(tools, 'delegate', { task: 'work', agent: 'worker' }),
    /Agent not available for delegation: worker/,
  );
  await assert.rejects(
    runTool(tools, 'delegate', { task: 'work', agent: 'reviewer' }),
    /requires a persistent session/,
  );
});

test('delegate registration does not read agent directories', async (t) => {
  const { env, agentDir } = localHome(t);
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
  const tools = await directTools(session);
  assert.ok(tools.get('delegate'));
});

test('delegate discovery and revalidation use session cwd instead of process cwd', async (t) => {
  const { env, agentDir } = localHome(t);
  const project = join(env.HOME, 'project');
  const local = writeAgent(
    project,
    'reviewer',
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
  const tools = await directTools(session);
  const tool = tools.get('delegate');
  assert.ok(tool);
  assert.match(tool.description ?? '', /agent defaults to worker/);
  await assert.rejects(
    runTool(tools, 'delegate', { task: 'work', agent: 'reviewer' }),
    /requires a persistent session/,
  );
  writeFileSync(local, '---\nname: wrong\n---\nBroken');
  await assert.rejects(
    runTool(tools, 'delegate', { task: 'work', agent: 'reviewer' }),
    /Agent not available for delegation/,
  );
});

test('delegate resolves models and thinking through aliases and the existing session defaults', async (t) => {
  const h = await delegateTools(t, {
    combos: { cheap: ['faux/faux-2'] },
    delegate: {
      models: { cheap: 'combo/cheap:low', plain: 'faux/faux-2', colon: 'faux/faux-2:custom' },
    },
  });
  const worker = (thinking?: string) =>
    writeFileSync(
      join(h.agentDir, 'worker.md'),
      `---\nmodel: faux/faux-1\n${thinking ? `thinking: ${thinking}\n` : ''}---\nWork.`,
    );
  const check = async (args: JsonObject, model: string, thinking: string) => {
    const child = loadSession(await runTool(h.tools, 'delegate', { task: 'work', ...args }));
    assert.equal(child.model, model);
    assert.equal(child.thinking, thinking);
  };

  worker('high');
  await check({ model: 'cheap' }, 'combo/cheap', 'low');
  await check({ model: 'cheap', thinking: 'max' }, 'combo/cheap', 'max');
  await check({ model: 'plain' }, 'faux/faux-2', 'high');
  await check({ model: 'combo/cheap' }, 'combo/cheap', 'high');
  await check({ model: 'faux/faux-2:medium' }, 'faux/faux-2', 'medium');
  await check({ model: 'colon' }, 'faux/faux-2:custom', 'high');

  worker();
  await check({ model: 'plain' }, 'faux/faux-2', 'xhigh');
  await check({ thinking: 'off' }, 'faux/faux-1', 'off');
  await check({}, 'faux/faux-1', 'xhigh');
});

test('unknown aliases list choices and id rejects every creation option without changing the session', async (t) => {
  const h = await delegateTools(t, {
    delegate: { models: { cheap: 'faux/faux-2:low', other: 'faux/faux-1' } },
  });
  await assert.rejects(
    runTool(h.tools, 'delegate', { task: 'work', model: 'missing' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Unknown delegate model alias: missing/);
      assert.match(error.message, /cheap, other/);
      return true;
    },
  );
  assert.equal(h.slopq.ls().length, 0);

  const id = await runTool(h.tools, 'delegate', { task: 'work', model: 'cheap' });
  const before = loadSession(id);
  for (const options of [
    { agent: 'worker' },
    { model: 'faux/faux-1' },
    { thinking: 'high' },
  ] as JsonObject[]) {
    await assert.rejects(
      runTool(h.tools, 'delegate', { task: 'steer', id, ...options }),
      /Cannot use agent, model or thinking with id/,
    );
  }
  assert.deepEqual(loadSession(id), before);
  assert.equal(h.slopq.ls().length, 1);
});

test('pi-ai validates delegate thinking from the tool schema before execution', async (t) => {
  const { ok, idle, events } = toolHome(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('delegate', { task: 'work', thinking: 'extreme' })]);
  await idle(parent);
  const end = events(parent).findLast(
    (event) => event.type === 'tool_execution_end' && event.toolName === 'delegate',
  );
  assert.ok(end?.type === 'tool_execution_end');
  assert.equal(end.isError, true);
  assert.match(end.error ?? '', /thinking/i);
  assert.deepEqual(
    ok(['ls'])
      .trim()
      .split('\n')
      .map((row) => row.split('\t')[0]),
    [parent],
  );
});

test('delegate_list is child-scoped and delegate_cancel preserves queued input', async (t) => {
  const { env, ok, idle, messages, events, json, pending } = toolHome(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const foreign = ok(['new', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('delegate', { task: 'assigned task' })]);
  await idle(parent);
  const worker = toolText(messages(parent), 'delegate');
  await until(() => existsSync(join(env.HOME, 'ready')));
  assert.equal(json(worker, 'status').state, 'running');
  const queued = ok(['send', worker, 'queued after cancel']).trim();
  await until(() => pending(worker).includes(queued));

  ok(['send', parent, call('delegate_list', {})]);
  await idle(parent);
  const rows = toolText(messages(parent), 'delegate_list').split('\n');
  assert.equal(rows.length, 1);
  const [id, agent, state, prompt] = rows[0].split('\t');
  assert.equal(id, worker);
  assert.equal(agent, 'worker');
  assert.equal(state, 'running');
  assert.equal(JSON.parse(prompt), 'assigned task');
  assert.ok(!rows[0].includes(parent) && !rows[0].includes(foreign));

  ok(['send', parent, call('delegate_cancel', { id: foreign })]);
  await idle(parent);
  const rejected = events(parent).findLast(
    (event) => event.type === 'tool_execution_end' && event.toolName === 'delegate_cancel',
  );
  assert.ok(rejected?.type === 'tool_execution_end');
  assert.equal(rejected.isError, true);
  assert.match(rejected.error ?? '', /Not a child session/);

  ok(['send', parent, call('delegate_cancel', { id: worker })]);
  await idle(parent);
  assert.ok(pending(worker).includes(queued));
  await until(() => events(worker).some((event) => event.type === 'interrupt'));
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(worker);
  await idle(parent);
  assert.deepEqual(
    messages(worker)
      .filter((message) => message.role === 'user')
      .map(text),
    ['assigned task', 'queued after cancel'],
  );
  assert.equal(events(worker).filter((event) => event.type === 'interrupt').length, 1);
  assert.deepEqual(reports(messages(parent), worker), [`[worker ${worker} aborted]`]);
});

for (const [model, error] of [
  ['faux/missing', 'Unknown model: faux/missing'],
  ['noauth/one', 'Missing credentials for noauth'],
]) {
  test(`${error} reports once per failed attempt without consuming input`, async (t) => {
    const h = toolHome(t);
    const { ok, idle, messages, events, json, pending, unlocked } = h;
    if (model === 'noauth/one')
      h.extension(
        'startup.mjs',
        `import { fauxProvider } from '@earendil-works/pi-ai';
         export default api => {
           const faux = fauxProvider({ provider: 'noauth', models: [{ id: 'one' }] });
           faux.provider.getModels = () => { throw new Error('Missing credentials for noauth'); };
           api.registerProvider(faux.provider);
         }`,
      );
    const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
    ok(['send', parent, call('delegate', { task: 'first task', model })]);
    await idle(parent);
    const worker = toolText(messages(parent), 'delegate');
    const errors = () => events(worker).filter((event) => event.type === 'error');
    const parentReports = () => reports(messages(parent), worker);
    await until(() => errors().length === 1 && parentReports().length === 1 && unlocked(worker));
    await idle(parent);

    ok(['send', parent, delegateById(worker, 'second task')]);
    await until(() => errors().length === 2 && parentReports().length === 2 && unlocked(worker));
    await idle(parent);
    await sleep(75);
    assert.equal(errors().length, 2);
    assert.equal(parentReports().length, 2);
    for (const report of parentReports()) {
      assert.ok(report.startsWith(`[worker ${worker} error] `), report);
      assert.ok(report.includes(error), report);
    }
    assert.equal(json(worker, 'status').state, 'error');
    assert.equal(pending(worker).length, 2);
    assert.deepEqual(messages(worker), []);
    assert.equal(unlocked(worker), true);
  });
}

test('a broken extension fails each detached attempt before committing input', async (t) => {
  const h = toolHome(t);
  withEnv(t, h.env);
  h.extension(
    'startup.mjs',
    `export default () => { throw new Error('broken worker extension'); };`,
  );
  const worker = createSession({ agent: 'worker', model: 'faux/faux-1', cwd: h.env.HOME });
  for (const [index, text] of ['first task', 'second task'].entries()) {
    const sent = h.cli(['send', worker.id, text]);
    assert.equal(sent.status, 0, sent.stderr);
    assert.equal(sent.stderr.match(/slopq: warning:/g)?.length, 1, sent.stderr);
    await until(
      () =>
        h.events(worker.id).filter((event) => event.type === 'error').length === index + 1 &&
        h.unlocked(worker.id),
    );
  }
  assert.equal(h.json(worker.id, 'status').state, 'error');
  assert.equal(h.pending(worker.id).length, 2);
  assert.deepEqual(h.messages(worker.id), []);
});

test('delegate_list caps long multiline subjects at 80 code points in one JSON row', async (t) => {
  const h = await delegateTools(t, {});
  const prompt = `first line\n${'😀'.repeat(100)}\tsecond`;
  h.slopq.ls = () => [
    { id: 'worker', agent: 'worker', cwd: h.env.HOME, activity: 0, state: 'idle', prompt },
  ];

  const output = await runTool(h.tools, 'delegate_list', {});
  const rows = output.split('\n');
  assert.equal(rows.length, 1);
  const fields = rows[0].split('\t');
  assert.equal(fields.length, 4);
  assert.equal(JSON.parse(fields[3]), `first line ${'😀'.repeat(69)}`);
});

test('startup failure ignores direct sends and reports a delegated retry once with mixed retained input', async (t) => {
  const h = toolHome(t);
  withEnv(t, h.env);
  const parent = createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: h.env.HOME,
  });
  const worker = createSession(
    { agent: 'worker', model: 'faux/missing', cwd: h.env.HOME },
    loadSession(parent.id),
  );
  const errors = () => h.events(worker.id).filter((event) => event.type === 'error');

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
    JSON.stringify({ text: 'queued delegated', parentId: parent.id }),
  );
  await send(worker.id, 'delegated retry', parent.id);
  await until(() => errors().length === 2 && h.unlocked(worker.id));
  await h.idle(parent.id);
  await sleep(75);

  const parentReports = reports(h.messages(parent.id), worker.id);
  assert.equal(parentReports.length, 1);
  assert.match(parentReports[0], /Unknown model: faux\/missing/);
  assert.equal(h.pending(worker.id).length, 4);
  assert.deepEqual(h.messages(worker.id), []);
  assert.equal(h.unlocked(worker.id), true);
});

test('a failed worker spawn returns a tool error without a separate report', async (t) => {
  const h = toolHome(t);
  withEnv(t, h.env);
  const parent = createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: h.env.HOME,
  });
  const cwd = join(h.env.HOME, 'removed');
  mkdirSync(cwd);
  const worker = createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd },
    loadSession(parent.id),
  );
  rmSync(cwd, { recursive: true });

  h.ok(['send', parent.id, delegateById(worker.id, 'retry after spawn failure')]);
  await until(() => h.json(worker.id, 'status').state === 'error');
  await h.idle(parent.id);

  const end = h
    .events(parent.id)
    .findLast((event) => event.type === 'tool_execution_end' && event.toolName === 'delegate');
  assert.ok(end?.type === 'tool_execution_end');
  assert.equal(end.isError, true);
  assert.match(toolText(h.messages(parent.id), 'delegate'), /spawn.*ENOENT/);
  assert.deepEqual(reports(h.messages(parent.id), worker.id), []);
  assert.equal(h.pending(worker.id).length, 1);
  assert.deepEqual(h.messages(worker.id), []);
  assert.equal(h.unlocked(worker.id), true);
});
