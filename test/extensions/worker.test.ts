import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { runToolCall } from '@earendil-works/pi-agent-core';
import {
  contentText,
  fauxAssistantMessage,
  fauxToolCall,
  type JsonObject,
  type ToolCall,
  type TranscriptContext,
} from '@earendil-works/pi-ai';

import { createSlopq } from '../../src/api.ts';
import { send } from '../../src/runner.ts';
import {
  createSession,
  loadSession,
  type SessionMessage,
  sessionConfig,
} from '../../src/session.ts';
import { freshAgent } from '../support/agent.ts';
import { faux } from '../support/faux.ts';
import { gitProject, localHome, until, withEnv, writeAgent } from '../support/home.ts';
import { call, directTools, runTool, toolHome, workerById } from '../support/tool-helpers.ts';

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

async function workerTools(t: TestContext, settings: unknown) {
  const h = localHome(t);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected network request');
  });
  h.settings(settings);
  const parent = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1:xhigh',
    cwd: h.env.HOME,
  });
  const session = loadSession(parent.id);
  const slopq = createSlopq(session);
  slopq.send = async (id) => {
    h.markUsed(id);
    return undefined;
  };
  return { ...h, slopq, tools: await directTools(session, slopq) };
}

test('worker uses a static description and accepts described or worker targets unless self', async (t) => {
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
    '---\ndescription: Can delegate\ntools: [worker, bash]\n---\nSECRET DELEGATOR',
  );
  writeAgent(env.HOME, 'broken', '---\nname: wrong\ndescription: Broken\n---\nSECRET BROKEN');
  writeAgent(env.HOME, 'worker', '---\ntools: [bash]\n---\nSECRET WORKER');
  const session = {
    ...(await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: env.HOME })),
    tools: ['worker'],
  };
  const tools = await directTools(session);
  const tool = tools.get('worker');
  assert.ok(tool);
  const toolDescription = tool.description ?? '';
  assert.match(toolDescription, /agent defaults to worker/);
  assert.match(toolDescription, /id of an earlier worker/);
  assert.doesNotMatch(toolDescription, /reviewer:|worker:|SECRET|Available agents/);
  const parameters = tool.parameters as {
    properties: {
      agent: { enum?: string[] };
      id: { type?: string };
      thinking?: { type?: string };
      cwd: { type?: string };
    };
  };
  assert.equal(parameters.properties.agent.enum, undefined);
  assert.equal(parameters.properties.id.type, 'string');
  assert.equal(parameters.properties.thinking, undefined);
  assert.equal(parameters.properties.cwd.type, 'string');
  assert.match(toolDescription, /cwd sets the working directory/);
  assert.match(toolDescription, /provider\/model\[:thinking\]/);
  function run(agent?: string) {
    return runTool(
      tools,
      'worker',
      agent === undefined ? { task: 'work' } : { task: 'work', agent },
    );
  }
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
    '---\nname: reviewer\ndescription: Reviews code changes\ntools: [worker]\n---\nSECRET',
  );
  await assert.rejects(run('reviewer'), /requires a persistent session/);
  writeAgent(env.HOME, 'reviewer', '---\nname: reviewer\ntools: [bash]\n---\nSECRET');
  await assert.rejects(run('reviewer'), /Agent not available for delegation/);
  writeAgent(
    env.HOME,
    'worker',
    '---\ndescription: Worker with worker tool\ntools: [worker]\n---\nSECRET',
  );
  await assert.rejects(run('worker'), /requires a persistent session/);
  await assert.rejects(run(), /requires a persistent session/);
  writeAgent(env.HOME, 'worker', '---\ntools: [bash]\n---\nSECRET');
  await assert.rejects(run('worker'), /requires a persistent session/);
  await assert.rejects(run(), /requires a persistent session/);
});

test('the orchestrator delegates to bundled agents, but not to an override without a description', async (t) => {
  const h = await workerTools(t, {});
  for (const [agent, expected] of [
    ['explorer', ['bash']],
    ['researcher', ['bash', 'web_search', 'web_fetch']],
    ['reviewer', ['bash']],
  ] as const) {
    const child = loadSession(await runTool(h.tools, 'worker', { task: 'look', agent }));
    assert.equal(child.agent, agent);
    assert.deepEqual(child.tools, expected);
  }
  writeAgent(h.env.HOME, 'researcher', '---\nname: researcher\ntools: [web_search]\n---\nResearch');
  await assert.rejects(
    runTool(h.tools, 'worker', { task: 'research', agent: 'researcher' }),
    /Agent not available for delegation: researcher/,
  );
  assert.equal((await h.slopq.ls()).length, 3);
});

test('only child sessions get the worker instructions, once per request', async (t) => {
  const { env } = localHome(t);
  const options = { agent: 'explorer', model: 'faux/faux-1', cwd: env.HOME };
  const parent = await createSession(options);
  for (const [session, count] of [
    [parent, 0],
    [await createSession(options, parent), 1],
  ] as const) {
    const prompts: string[] = [];
    function record(reply: Parameters<typeof fauxAssistantMessage>[0]) {
      return ({ messages }: TranscriptContext) => {
        prompts.push(JSON.stringify(messages));
        return fauxAssistantMessage(reply);
      };
    }
    faux.setResponses([record(fauxToolCall('bash', { command: 'pwd' })), record('done')]);
    await (await freshAgent(session)).prompt('look');
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.equal(prompt.split('The orchestrator wrote your task.').length - 1, count);
      assert.ok(prompt.includes('You are a read-only codebase exploration agent.'));
    }
  }
});

test('worker rejects self even when the current agent can delegate', async (t) => {
  const { env } = localHome(t);
  writeAgent(
    env.HOME,
    'worker',
    '---\nname: worker\ndescription: Delegating worker\ntools: [worker, bash]\n---\nSECRET',
  );
  writeAgent(
    env.HOME,
    'reviewer',
    '---\nname: reviewer\ndescription: Reviewer\ntools: [bash]\n---\nSECRET',
  );
  const session = {
    ...(await sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd: env.HOME })),
    tools: ['worker'],
  };
  const tools = await directTools(session);
  await assert.rejects(
    runTool(tools, 'worker', { task: 'work', agent: 'worker' }),
    /Agent not available for delegation: worker/,
  );
  await assert.rejects(
    runTool(tools, 'worker', { task: 'work', agent: 'reviewer' }),
    /requires a persistent session/,
  );
});

test('worker registration does not read agent directories', async (t) => {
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
  };
  const tools = await directTools(session);
  assert.ok(tools.get('worker'));
});

test('worker discovery and revalidation use session cwd instead of process cwd', async (t) => {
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
    ...(await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: project })),
    tools: ['worker'],
  };
  const tools = await directTools(session);
  const tool = tools.get('worker');
  assert.ok(tool);
  assert.match(tool.description ?? '', /agent defaults to worker/);
  await assert.rejects(
    runTool(tools, 'worker', { task: 'work', agent: 'reviewer' }),
    /requires a persistent session/,
  );
  writeFileSync(local, '---\nname: wrong\n---\nBroken');
  await assert.rejects(
    runTool(tools, 'worker', { task: 'work', agent: 'reviewer' }),
    /Agent not available for delegation/,
  );
});

test('worker cwd resolves relatively and controls agent discovery and creation', async (t) => {
  const h = await workerTools(t, {});
  const cwd = join(h.env.HOME, 'elsewhere');
  mkdirSync(cwd);
  writeAgent(
    cwd,
    'local-reviewer',
    '---\nname: local-reviewer\ndescription: Local reviewer\nmodel: faux/faux-2\ntools: [bash]\n---\nLocal review prompt',
  );
  const id = await runTool(h.tools, 'worker', {
    task: 'review',
    agent: 'local-reviewer',
    cwd: 'elsewhere',
  });
  const child = loadSession(id);
  assert.equal(child.cwd, cwd);
  assert.equal(child.model, 'faux/faux-2');
  assert.ok(child.systemPrompt.startsWith('Local review prompt'));

  const toolCall = fauxToolCall('worker', { task: 'review', cwd: '' });
  const outcome = await runToolCall(toolCall, {
    tools: [...h.tools.values()],
    assistantMessage: fauxAssistantMessage(toolCall, { stopReason: 'toolUse' }),
    context: { messages: [] },
  });
  assert.equal(outcome.isError, true);
  assert.match(
    contentText(outcome.result.content),
    /Validation failed for tool "worker"[\s\S]*cwd/,
  );
  assert.equal((await h.slopq.ls()).length, 1);
});

test('worker resolves model suffixes over agent and parent defaults', async (t) => {
  const h = await workerTools(t, {
    combo: { cheap: ['faux/faux-2'] },
  });
  function worker(model?: string) {
    return writeFileSync(
      join(h.agentDir, 'worker.md'),
      `---${model ? `\nmodel: ${model}` : ''}\n---\nWork.`,
    );
  }
  async function check(args: JsonObject, model: string, thinking: string) {
    const child = loadSession(await runTool(h.tools, 'worker', { task: 'work', ...args }));
    assert.equal(child.model, model);
    assert.equal(child.thinking, thinking);
  }

  worker('faux/faux-1:high');
  await check({ model: 'combo/cheap' }, 'combo/cheap', 'off');
  await check({ model: 'combo/cheap:max' }, 'combo/cheap', 'max');
  await check({ model: 'faux/faux-2:medium' }, 'faux/faux-2', 'medium');
  await check({ model: 'faux/faux-2:custom' }, 'faux/faux-2:custom', 'off');

  worker('faux/faux-1');
  await check({}, 'faux/faux-1', 'off');
  worker();
  await check({}, 'faux/faux-1', 'xhigh');
});

test('worker treats an empty id as a new worker', async (t) => {
  const h = await workerTools(t, {});
  const id = await runTool(h.tools, 'worker', {
    task: 'work',
    id: '',
    agent: 'worker',
    model: 'faux/faux-2',
  });
  const child = loadSession(id);
  assert.equal(child.agent, 'worker');
  assert.equal(child.model, 'faux/faux-2');
});

test('worker treats empty agent and model placeholders as omitted for new workers', async (t) => {
  const h = await workerTools(t, {});
  const defaults = loadSession(await runTool(h.tools, 'worker', { task: 'work' }));
  for (const options of [{ model: '' }, { agent: '', model: '' }] as JsonObject[]) {
    const child = loadSession(await runTool(h.tools, 'worker', { task: 'work', ...options }));
    assert.equal(child.agent, defaults.agent);
    assert.equal(child.model, defaults.model);
    assert.equal(child.thinking, defaults.thinking);
  }
});

test('worker treats empty agent and model placeholders as omitted when continuing by id', async (t) => {
  const h = await workerTools(t, {});
  const id = await runTool(h.tools, 'worker', { task: 'work' });
  const before = loadSession(id);
  for (const options of [{ model: '' }, { agent: '', model: '' }] as JsonObject[]) {
    assert.equal(await runTool(h.tools, 'worker', { task: 'steer', id, ...options }), id);
    assert.deepEqual(loadSession(id), before);
  }
});

test('bare model names fail and id rejects every creation option without changing the session', async (t) => {
  const h = await workerTools(t, {});
  await assert.rejects(
    runTool(h.tools, 'worker', { task: 'work', model: 'cheap' }),
    /Expected model as provider\/model/,
  );
  assert.equal((await h.slopq.ls()).length, 0);

  const id = await runTool(h.tools, 'worker', { task: 'work', model: 'faux/faux-2' });
  const before = loadSession(id);
  for (const options of [
    { agent: 'worker' },
    { model: 'faux/faux-1' },
    { cwd: h.env.HOME },
  ] as JsonObject[]) {
    await assert.rejects(
      runTool(h.tools, 'worker', { task: 'steer', id, ...options }),
      /Cannot use agent, model or cwd with id/,
    );
  }
  assert.deepEqual(loadSession(id), before);
  assert.equal((await h.slopq.ls()).length, 1);
});

test('pi-ai rejects removed worker thinking input before execution', async (t) => {
  const { ok, idle, events } = toolHome(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'work', thinking: 'extreme' })]);
  await idle(parent);
  const end = events(parent).findLast(
    (event) => event.type === 'tool_execution_end' && event.toolName === 'worker',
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

test('worker_list is child-scoped and worker_cancel preserves queued input', async (t) => {
  const { env, ok, idle, messages, events, json, pending } = toolHome(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const foreign = ok(['new', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, call('worker', { task: 'assigned task', model: 'faux/faux-1' })]);
  await idle(parent);
  const worker = toolText(messages(parent), 'worker');
  await until(() => existsSync(join(env.HOME, 'ready')));
  assert.equal(json(worker, 'status').state, 'running');
  const queued = ok(['send', worker, 'queued after cancel']).trim();
  await until(() => pending(worker).includes(queued));

  ok(['send', parent, call('worker_list', {})]);
  await idle(parent);
  const rows = toolText(messages(parent), 'worker_list').split('\n');
  assert.equal(rows.length, 1);
  const [id, agent, state, prompt] = rows[0].split('\t');
  assert.equal(id, worker);
  assert.equal(agent, 'worker');
  assert.equal(state, 'running');
  assert.equal(JSON.parse(prompt), 'assigned task');
  assert.ok(!rows[0].includes(parent) && !rows[0].includes(foreign));

  ok(['send', parent, call('worker_cancel', { id: foreign })]);
  await idle(parent);
  const rejected = events(parent).findLast(
    (event) => event.type === 'tool_execution_end' && event.toolName === 'worker_cancel',
  );
  assert.ok(rejected?.type === 'tool_execution_end');
  assert.equal(rejected.isError, true);
  assert.match(rejected.error ?? '', /Not a child session/);

  ok(['send', parent, call('worker_cancel', { id: worker })]);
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

for (const [model, error, thrown = error] of [
  ['faux/missing', 'Unknown model: faux/missing'],
  ['noauth/one', 'Missing credentials for noauth'],
  ['noauth/empty', 'Runner failed', ''],
]) {
  test(`${error} reports once per failed attempt without consuming input`, async (t) => {
    const h = toolHome(t);
    const { ok, idle, messages, events, json, pending, unlocked } = h;
    if (model.startsWith('noauth/'))
      h.extension(
        'startup.mjs',
        `import { fauxProvider } from '@earendil-works/pi-ai';
         export default api => {
           const faux = fauxProvider({ provider: 'noauth', models: [{ id: ${JSON.stringify(model.split('/')[1])} }] });
           faux.provider.getModels = () => { throw new Error(${JSON.stringify(thrown)}); };
           api.registerProvider(faux.provider);
         }`,
      );
    const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
    ok(['send', parent, call('worker', { task: 'first task', model })]);
    await idle(parent);
    const worker = toolText(messages(parent), 'worker');
    function errors() {
      return events(worker).filter((event) => event.type === 'error');
    }
    function parentReports() {
      return reports(messages(parent), worker);
    }
    await until(() => errors().length === 1 && parentReports().length === 1 && unlocked(worker));
    await idle(parent);

    if (model === 'faux/missing') {
      assert.equal(json(worker, 'status').state, 'error');
      assert.equal(pending(worker).length, 1);
      assert.equal(errors()[0]?.message, error);
      assert.deepEqual(parentReports(), [`[worker ${worker} error] ${error}`]);
      assert.deepEqual(messages(worker), []);

      const metaPath = h.path(worker, 'meta.json');
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      meta.model = 'faux/faux-1';
      writeFileSync(metaPath, JSON.stringify(meta));
      ok(['send', parent, workerById(worker, 'second task')]);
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
      assert.equal(parentReports().length, 2);
      assert.equal(parentReports().at(-1), `[worker ${worker} stop] ack`);
      return;
    }

    ok(['send', parent, workerById(worker, 'second task')]);
    await until(() => errors().length === 2 && parentReports().length === 2 && unlocked(worker));
    await idle(parent);
    await sleep(75);
    assert.equal(errors().length, 2);
    assert.equal(parentReports().length, 2);
    for (const report of parentReports()) assert.equal(report, `[worker ${worker} error] ${error}`);
    for (const event of errors()) assert.equal(event.message, error);
    assert.deepEqual(json(worker, 'status'), { state: 'error', message: error });
    assert.equal(pending(worker).length, 2);
    assert.deepEqual(messages(worker), []);
    assert.equal(unlocked(worker), true);
  });
}

test('a broken extension fails each detached attempt before committing input', async (t) => {
  const h = toolHome(t);
  withEnv(t, h.env);
  const worker = await createSession({ agent: 'worker', model: 'faux/faux-1', cwd: h.env.HOME });
  h.extension(
    'startup.mjs',
    `export default () => { throw new Error('broken worker extension'); };`,
  );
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

test('worker_list caps long multiline subjects at 80 code points in one JSON row', async (t) => {
  const h = await workerTools(t, {});
  const prompt = `first line\n${'😀'.repeat(100)}\tsecond`;
  h.slopq.ls = async () => [
    { id: 'worker', agent: 'worker', cwd: h.env.HOME, activity: 0, state: 'idle', prompt },
  ];

  const output = await runTool(h.tools, 'worker_list', {});
  const rows = output.split('\n');
  assert.equal(rows.length, 1);
  const fields = rows[0].split('\t');
  assert.equal(fields.length, 4);
  assert.equal(JSON.parse(fields[3]), `first line ${'😀'.repeat(69)}`);
});

test('worker_list passes its abort signal to the listing', async (t) => {
  const h = await workerTools(t, {});
  await assert.rejects(runTool(h.tools, 'worker_list', {}, AbortSignal.abort()), {
    name: 'AbortError',
  });
});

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
  rmSync(cwd, { recursive: true });

  h.ok(['send', parent.id, workerById(worker.id, 'retry after spawn failure')]);
  await until(() => h.json(worker.id, 'status').state === 'error');
  await h.idle(parent.id);

  const end = h
    .events(parent.id)
    .findLast((event) => event.type === 'tool_execution_end' && event.toolName === 'worker');
  assert.ok(end?.type === 'tool_execution_end');
  assert.equal(end.isError, true);
  assert.match(toolText(h.messages(parent.id), 'worker'), /spawn.*ENOENT/);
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

function firstText(message: SessionMessage | undefined) {
  assert.ok(message && typeof message.content !== 'string');
  const block = message.content[0];
  assert.equal(block.type, 'text');
  return block.text;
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
    tools: ['bash', 'worker'],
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
  assert.equal(firstText(workerMessages[0]), 'assigned task');
  assert.equal(workerMessages[1].role, 'assistant');
  assert.equal(workerMessages[1].model, 'faux-2');
  assert.equal(workerMessages[1].thinkingLevel, 'xhigh');
  const reply = messages(parent).at(-1);
  assert.equal(reply?.role, 'assistant');
  assert.equal(reply.model, 'faux-1');
  assert.doesNotMatch(JSON.stringify(workerMessages), /parent private/);
  assert.doesNotMatch(JSON.stringify(messages(parent)), /worker private/);
  const report = `[worker ${id} stop] done${'.'.repeat(3000)}`;
  assert.deepEqual(messages(parent).slice(-2).map(firstText), [report, 'ack']);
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
  assert.equal(firstText(messages(id).at(-1)), 'corrected');
  assert.equal(events(parent).filter((e) => e.type === 'run_start').length, 2);
  const history = messages(parent).slice(initial.length);
  const report = history.at(-2);
  assert.equal(report?.role, 'user');
  assert.equal(report.requestId, requestId);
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
      ['user', `[worker ${id} stop] corrected`],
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
  assert.equal(firstText(messages(parent).at(-2)), `[worker ${id} error] failed`);

  ok(['send', parent, call('worker', { task: 'fail-empty', model: 'faux/faux-1' })]);
  await until(() => messages(parent).filter((m) => m.role === 'toolResult').length === 2);
  const emptyId = firstText(messages(parent).findLast((m) => m.role === 'toolResult'));
  await idle(emptyId);
  await idle(parent);
  assert.equal(events(emptyId).find((e) => e.type === 'error')?.message, 'Model failed');
  assert.equal(firstText(messages(parent).at(-2)), `[worker ${emptyId} error] Model failed`);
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
  assert.deepEqual(json(id, 'meta').tools, ['bash', 'worker']);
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
  assert.deepEqual(messages(parent).slice(-2).map(firstText), [report, 'ack']);
});

test('worker tool defaults to the worker agent without a description and refuses delegation from a child worker', async (t) => {
  const { env, agentDir, ok, idle, messages, events, json } = toolHome(t);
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
  assert.deepEqual(json(child, 'meta').tools, ['worker', 'bash']);
  await until(() => existsSync(join(env.HOME, 'ready')));
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(child);
  await idle(parent);
  assert.equal(
    firstText(messages(parent).at(-2)),
    `[worker ${child} stop] done${'.'.repeat(3000)}`,
  );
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
      .map(firstText)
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
      .map(firstText),
    ['assigned task', 'steered task', 'idle follow up'],
  );
  assert.deepEqual(reports(), [`[worker ${worker} stop] ack`, `[worker ${worker} stop] ack`]);
});

test('worker with id rejects creation options, unknown ids and another parent', async (t) => {
  const { ok, idle, messages, events, markUsed } = toolHome(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  markUsed(other);
  ok(['send', parent, call('worker', { task: 'first', model: 'faux/faux-1' })]);
  await idle(parent);
  const worker = firstText(messages(parent).find((message) => message.role === 'toolResult'));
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
    { cwd: '.' },
  ] as ToolCall['arguments'][]) {
    assert.match(
      await attempt({ task: 'x', id: worker, ...options }),
      /Cannot use agent, model or cwd with id/,
    );
  }
  assert.match(
    await attempt({ task: 'x', id: '00000000-0000-0000-0000-000000000000' }),
    /Unknown session: 00000000-0000-0000-0000-000000000000/,
  );
  assert.match(await attempt({ task: 'x', id: worker }), /Not a child session/);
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
  assert.equal(
    firstText(messages(parent).at(-2)),
    `[worker ${child} stop] done${'.'.repeat(3000)}`,
  );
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
      .map(firstText)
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
      .map(firstText)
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
