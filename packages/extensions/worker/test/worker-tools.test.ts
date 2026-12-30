import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { runToolCall } from '@earendil-works/pi-agent-core';
import {
  contentText,
  fauxAssistantMessage,
  fauxToolCall,
  type JsonObject,
  type TranscriptContext,
} from '@earendil-works/pi-ai';

import { freshAgent } from '../../../../test/support/agent.ts';
import { faux } from '../../../../test/support/faux.ts';
import { localHome, until, withEnv, writeAgent } from '../../../../test/support/home.ts';
import {
  call,
  directTools,
  reports,
  runTool,
  text,
  toolHome,
  toolText,
  workerById,
} from '../../../../test/support/tool-helpers.ts';
import { createSlopq } from '../../../cli/src/api.ts';
import { createSession, loadSession, sessionConfig } from '../../../cli/src/session.ts';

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
      task: { type?: string };
      description: { type?: string; description?: string };
      agent: { enum?: string[] };
      id: { type?: string };
      thinking?: { type?: string };
      cwd: { type?: string };
    };
    required: string[];
  };
  const properties = Object.keys(parameters.properties);
  assert.ok(properties.indexOf('description') === properties.indexOf('task') + 1);
  assert.equal(parameters.properties.description.type, 'string');
  assert.match(parameters.properties.description.description ?? '', /3 to 8 plain words/);
  assert.deepEqual(parameters.required, ['task', 'description']);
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
    await assert.rejects(run(agent), /Workers need a saved session/);
  }
  await assert.rejects(run(), /Workers need a saved session/);
  writeAgent(
    env.HOME,
    'reviewer',
    '---\nname: reviewer\ndescription: Reviews code changes\ntools: [worker]\n---\nSECRET',
  );
  await assert.rejects(run('reviewer'), /Workers need a saved session/);
  writeAgent(env.HOME, 'reviewer', '---\nname: reviewer\ntools: [bash]\n---\nSECRET');
  await assert.rejects(run('reviewer'), /Agent not available for delegation/);
  writeAgent(
    env.HOME,
    'worker',
    '---\ndescription: Worker with worker tool\ntools: [worker]\n---\nSECRET',
  );
  await assert.rejects(run('worker'), /Workers need a saved session/);
  await assert.rejects(run(), /Workers need a saved session/);
  writeAgent(env.HOME, 'worker', '---\ntools: [bash]\n---\nSECRET');
  await assert.rejects(run('worker'), /Workers need a saved session/);
  await assert.rejects(run(), /Workers need a saved session/);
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
  assert.equal((await Array.fromAsync(h.slopq.ls())).length, 3);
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
    /Workers need a saved session/,
  );
});

test('worker registration does not read agent directories', async (t) => {
  const { env, agentDir } = localHome(t);
  rmSync(agentDir, { recursive: true });
  writeFileSync(agentDir, 'not a directory');
  const session = {
    agent: 'default',
    model: 'faux/faux-1',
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
    /Workers need a saved session/,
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
  assert.equal((await Array.fromAsync(h.slopq.ls())).length, 1);
});

test('worker resolves model suffixes over agent and parent defaults', async (t) => {
  const h = await workerTools(t, {
    combo: { models: { cheap: ['faux/faux-2'] } },
  });
  function worker(model?: string) {
    return writeFileSync(
      join(h.agentDir, 'worker.md'),
      `---${model ? `\nmodel: ${model}` : ''}\n---\nWork.`,
    );
  }
  async function check(args: JsonObject, model: string) {
    const child = loadSession(await runTool(h.tools, 'worker', { task: 'work', ...args }));
    assert.equal(child.model, model);
  }

  worker('faux/faux-1:high');
  await check({ model: 'combo/cheap' }, 'combo/cheap');
  await check({ model: 'combo/cheap:max' }, 'combo/cheap:max');
  await check({ model: 'faux/faux-2:medium' }, 'faux/faux-2:medium');
  await check({ model: 'faux/faux-2:custom' }, 'faux/faux-2:custom');

  worker('faux/faux-1');
  await check({}, 'faux/faux-1');
  worker();
  await check({}, 'faux/faux-1:xhigh');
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

test('worker description titles a new session and is ignored when continuing by id', async (t) => {
  const h = await workerTools(t, {});
  const id = await runTool(h.tools, 'worker', {
    task: 'work',
    description: 'Add session titles',
  });
  assert.equal(loadSession(id).title, 'Add session titles');
  assert.equal(
    await runTool(h.tools, 'worker', {
      task: 'continue',
      id,
      description: 'Different row label',
    }),
    id,
  );
  assert.equal(loadSession(id).title, 'Add session titles');
});

test('worker starts untitled when description is missing or blank', async (t) => {
  const h = await workerTools(t, {});
  for (const description of [undefined, '', '  \n ', null]) {
    const args: JsonObject = {
      task: 'work',
      ...(description === undefined ? {} : { description }),
    };
    const id = await runTool(h.tools, 'worker', args);
    assert.equal(loadSession(id).title, undefined);
  }
});

test('worker treats empty agent and model placeholders as omitted for new workers', async (t) => {
  const h = await workerTools(t, {});
  const defaults = loadSession(await runTool(h.tools, 'worker', { task: 'work' }));
  for (const options of [{ model: '' }, { agent: '', model: '' }] as JsonObject[]) {
    const child = loadSession(await runTool(h.tools, 'worker', { task: 'work', ...options }));
    assert.equal(child.agent, defaults.agent);
    assert.equal(child.model, defaults.model);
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
    /Invalid model "cheap", expected provider\/model/,
  );
  assert.equal((await Array.fromAsync(h.slopq.ls())).length, 0);

  const id = await runTool(h.tools, 'worker', { task: 'work', model: 'faux/faux-2' });
  const before = loadSession(id);
  for (const options of [
    { agent: 'worker' },
    { model: 'faux/faux-1' },
    { cwd: h.env.HOME },
  ] as JsonObject[]) {
    await assert.rejects(
      runTool(h.tools, 'worker', { task: 'steer', id, ...options }),
      /Cannot use agent, model, cwd or isolated with id/,
    );
  }
  assert.deepEqual(loadSession(id), before);
  assert.equal((await Array.fromAsync(h.slopq.ls())).length, 1);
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

test('a worker whose agent lists missing tools runs with the available tools', async (t) => {
  const h = toolHome(t);
  const pi = import.meta.resolve('@earendil-works/pi-ai');
  h.extension(
    'probe.mjs',
    `import { contentText, fauxAssistantMessage, fauxProvider, getCurrentTools } from '${pi}';
     const faux = fauxProvider({ provider: 'local', models: [{ id: 'one' }] });
     const names = ({ messages }) => getCurrentTools(messages).map((tool) => tool.name).sort().join(',') || 'none';
     const respond = (context) => {
       faux.appendResponses([respond]);
       const last = context.messages.at(-1);
       const text = contentText(last.content);
       if (last.role === 'user' && text.startsWith('{'))
         return fauxAssistantMessage(JSON.parse(text), { stopReason: 'toolUse' });
       if (last.role === 'toolResult') return fauxAssistantMessage(text);
       return fauxAssistantMessage(names(context));
     };
     faux.setResponses([respond]);
     export default api => {
       api.registerProvider(faux.provider);
       api.registerTool({
         name: 'present', description: 'Present', parameters: { type: 'object', properties: {} },
         async execute() { return { content: [{ type: 'text', text: 'ok' }] }; },
       });
     };`,
  );
  writeAgent(
    h.env.HOME,
    'parent',
    '---\nname: parent\ndescription: Parent\nmodel: local/one\ntools: [worker]\n---\nParent',
  );
  writeAgent(
    h.env.HOME,
    'child',
    '---\nname: child\ndescription: Child\ntools: [present, missing_one, missing_two]\n---\nChild',
  );
  const parent = h.ok(['new', '--agent', 'parent']).trim();
  h.ok(['send', parent, call('worker', { task: 'work', agent: 'child' })]);
  h.ok(['wait', parent]);
  const worker = toolText(h.messages(parent), 'worker');
  assert.match(worker, /^[0-9a-f-]{36}$/);
  assert.deepEqual(h.json(worker, 'meta').tools, ['present', 'missing_one', 'missing_two']);
  assert.equal(h.ok(['last', worker]), 'present\n');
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
  assert.match(rejected.error ?? '', /Not a worker of this session/);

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
  assert.deepEqual(reports(messages(parent), worker), ['']);
  const report = messages(parent).find(
    (message) => message.role === 'user' && message.sender?.id === worker,
  );
  assert.deepEqual(report?.role === 'user' && report.sender, { id: worker, reason: 'aborted' });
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
      assert.deepEqual(parentReports(), [error]);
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
      assert.equal(parentReports().at(-1), 'ack');
      return;
    }

    ok(['send', parent, workerById(worker, 'second task')]);
    await until(() => errors().length === 2 && parentReports().length === 2 && unlocked(worker));
    await idle(parent);
    const beforeMessage = messages(parent).length;
    ok(['send', parent, 'after failed attempt']);
    await until(() =>
      messages(parent)
        .slice(beforeMessage)
        .some((message) => message.role === 'assistant'),
    );
    await idle(parent);
    assert.equal(errors().length, 2);
    assert.equal(parentReports().length, 2);
    for (const report of parentReports()) assert.equal(report, error);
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
  h.slopq.ls = async function* () {
    yield {
      id: 'worker',
      agent: 'worker',
      model: 'faux/faux-1',
      cwd: h.env.HOME,
      activity: 0,
      state: 'idle',
      prompt,
    };
  } as typeof h.slopq.ls;

  const output = await runTool(h.tools, 'worker_list', {});
  const rows = output.split('\n');
  assert.equal(rows.length, 1);
  const fields = rows[0].split('\t');
  assert.equal(fields.length, 4);
  assert.equal(JSON.parse(fields[3]), `first line ${'😀'.repeat(68)}…`);
});

test('worker_list uses the title when present and falls back to the first prompt', async (t) => {
  const h = await workerTools(t, {});
  h.slopq.ls = async function* () {
    yield {
      id: 'titled',
      agent: 'worker',
      model: 'faux/faux-1',
      cwd: h.env.HOME,
      activity: 0,
      state: 'idle',
      prompt: 'first prompt',
      title: 'Readable title',
    };
    yield {
      id: 'untitled',
      agent: 'worker',
      model: 'faux/faux-1',
      cwd: h.env.HOME,
      activity: 0,
      state: 'idle',
      prompt: 'first prompt',
    };
  } as typeof h.slopq.ls;
  const rows = (await runTool(h.tools, 'worker_list', {})).split('\n');
  assert.deepEqual(
    rows.map((row) => [row.split('\t')[0], JSON.parse(row.split('\t')[3])]),
    [
      ['titled', 'Readable title'],
      ['untitled', 'first prompt'],
    ],
  );
});

test('worker_list passes its abort signal to the listing', async (t) => {
  const h = await workerTools(t, {});
  await assert.rejects(runTool(h.tools, 'worker_list', {}, AbortSignal.abort()), {
    name: 'AbortError',
  });
});
