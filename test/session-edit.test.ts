import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Model,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat';
import { slopq } from '@slopq/cli';

import { createAgent, createAgentContext } from '../packages/cli/src/agent.ts';
import { createRuntime, getRuntime } from '../packages/cli/src/extensions.ts';
import { createSession, loadSession } from '../packages/cli/src/session.ts';
import { freshAgent } from './support/agent.ts';
import { localHome, until, writeAgent } from './support/home.ts';
import { running, session } from './support/runner-helpers.ts';
import { script, streamHome } from './support/stream-fixture.ts';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lY4J3wAAAABJRU5ErkJggg==';

function modelsEnvironment(t: Parameters<typeof localHome>[0]) {
  const faux = fauxProvider({
    provider: 'faux',
    models: [
      { id: 'faux-1', contextWindow: 10000, maxTokens: 1000, reasoning: true },
      { id: 'faux-2', contextWindow: 2000, maxTokens: 1000, reasoning: true },
    ],
  });
  const h = streamHome(t, [faux.provider]);
  return { h, faux };
}

test('edit model stores the given reference, keeps the prompt and history, and changes the next request', async (t) => {
  const { h, faux } = modelsEnvironment(t);
  writeAgent(h.env.HOME, 'one', '---\nmodel: faux/faux-1:high\ntools: [bash]\n---\nOne prompt');
  const session = await createSession(
    {
      agent: 'one',
      model: 'faux/faux-1:high',
      cwd: h.env.HOME,
      title: 'Edit test',
    },
    undefined,
    await createRuntime(),
  );
  const originalPrompt = loadSession(session.id).systemPrompt;
  const calls = script(faux, () => fauxAssistantMessage('answer'));

  await slopq.edit(session.id, { model: 'faux/faux-2:low' });
  const edited = loadSession(session.id);
  assert.equal(edited.model, 'faux/faux-2:low');
  assert.equal(edited.agent, 'one');
  assert.equal(edited.systemPrompt, originalPrompt);
  assert.equal('thinking' in edited, false);

  let contextWindow: number | undefined;
  const agent = await createAgent(edited, await createRuntime(), undefined, (window) => {
    contextWindow = window;
  });
  await agent.prompt('question');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.model, 'faux-2');
  assert.equal(calls[0]?.reasoning, 'low');
  assert.equal(calls[0]?.sessionId, session.id);
  assert.equal(contextWindow, 2000);
});

test('edit model keeps a colon in the model id and validates before writing', async (t) => {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'name:free' }] });
  const h = streamHome(t, [faux.provider]);
  const session = await createSession({ model: 'faux/name:free', cwd: h.env.HOME });
  assert.equal(loadSession(session.id).model, 'faux/name:free');
  const metaPath = h.path(session.id, 'meta.json');
  const before = readFileSync(metaPath, 'utf8');

  await assert.rejects(slopq.edit(session.id, { model: 'missing-provider' }), /Invalid model/);
  await assert.rejects(slopq.edit(session.id, { model: 'faux/missing' }), /Unknown model/);
  await assert.rejects(
    slopq.edit(session.id, { model: 'typo/model' }),
    /Unknown model: typo\/model/,
  );
  await assert.rejects(
    slopq.edit(session.id, { title: 'Changed', model: 'typo/model' }),
    /Unknown model: typo\/model/,
  );
  await assert.rejects(
    slopq.edit(session.id, { title: 'Changed', agent: 'missing' }),
    /Unknown agent/,
  );
  await assert.rejects(slopq.edit(session.id, { title: 'Changed', model: 'bad' }), /Invalid model/);
  await assert.rejects(slopq.edit(session.id, {}), /--title <title>.*--model .*--agent <name>/);
  assert.equal(readFileSync(metaPath, 'utf8'), before);

  const help = h.ok(['edit', '--help']);
  assert.match(help, /--title <title>/);
  assert.match(help, /--model <provider\/model\[:thinking\]>/);
  assert.match(help, /--agent <name>/);
  assert.match(help, /SLOPQ_AGENT/);
});

test('edit agent rebuilds stored tools, prompt and cache retention and keeps the current model', async (t) => {
  const faux = fauxProvider({
    provider: 'faux',
    models: [{ id: 'faux-1' }, { id: 'faux-2' }],
  });
  const h = streamHome(t, [faux.provider]);
  writeAgent(
    h.env.HOME,
    'one',
    '---\nmodel: faux/faux-1:high\ntools: [bash]\ncacheRetention: long\n---\nOne prompt',
  );
  writeAgent(h.env.HOME, 'two', '---\ntools: []\ncacheRetention: short\n---\nTwo prompt');
  const session = await createSession({ agent: 'one', cwd: h.env.HOME, title: 'Edit test' });

  await slopq.edit(session.id, { agent: 'two' });
  let meta = loadSession(session.id);
  assert.equal(meta.agent, 'two');
  assert.equal(meta.model, 'faux/faux-1:high');
  assert.match(meta.systemPrompt, /Two prompt/);
  assert.deepEqual(meta.tools, []);
  assert.equal(meta.cacheRetention, 'short');

  await slopq.edit(session.id, { agent: 'two', model: 'faux/faux-2:max' });
  meta = loadSession(session.id);
  assert.equal(meta.agent, 'two');
  assert.equal(meta.model, 'faux/faux-2:max');

  writeAgent(h.env.HOME, 'two', '---\ntools: [bash]\ncacheRetention: long\n---\nChanged prompt');
  const beforePrompt = meta.systemPrompt;
  await slopq.edit(session.id, { agent: 'two' });
  meta = loadSession(session.id);
  assert.equal(meta.agent, 'two');
  assert.equal(meta.model, 'faux/faux-2:max');
  assert.notEqual(meta.systemPrompt, beforePrompt);
  assert.match(meta.systemPrompt, /Changed prompt/);
  assert.deepEqual(meta.tools, ['bash']);
  assert.equal(meta.cacheRetention, 'long');
});

test('edit agent changes the next request system prompt, tools and bash SLOPQ_AGENT', async (t) => {
  const { h, faux } = modelsEnvironment(t);
  writeAgent(h.env.HOME, 'one', '---\ntools: [bash]\n---\nOne prompt');
  writeAgent(h.env.HOME, 'two', '---\ntools: [bash]\n---\nTwo prompt');
  const session = await createSession(
    { agent: 'one', model: 'faux/faux-1:high', cwd: h.env.HOME, title: 'Edit test' },
    undefined,
    await createRuntime(),
  );
  await slopq.edit(session.id, { agent: 'two' });

  let seen:
    | { model: string; reasoning: string | undefined; prompt: string; tools: string[] }
    | undefined;
  faux.setResponses([
    (context, options, _state, model) => {
      seen = {
        model: model.id,
        reasoning: options?.reasoning,
        prompt: getCurrentSystemPrompt(context.messages),
        tools: getCurrentTools(context.messages).map((tool) => tool.name),
      };
      return fauxAssistantMessage(
        [
          fauxToolCall('bash', {
            command: 'printf %s "$SLOPQ_AGENT" > agent.txt',
            description: 'Write agent name',
          }),
        ],
        { stopReason: 'toolUse' },
      );
    },
    () => fauxAssistantMessage('done'),
  ]);
  await (await freshAgent(loadSession(session.id))).prompt('run');
  assert.deepEqual(seen && { model: seen.model, reasoning: seen.reasoning, tools: seen.tools }, {
    model: 'faux-1',
    reasoning: 'high',
    tools: ['bash'],
  });
  assert.match(seen?.prompt ?? '', /Two prompt/);
  assert.equal(readFileSync(join(h.env.HOME, 'agent.txt'), 'utf8'), 'two');
});

test('switching provider transforms history from another model in the next provider request', async (t) => {
  const api = openAICompletionsApi();
  const auth = { apiKey: { name: 'key', resolve: async () => ({ auth: { apiKey: 'x' } }) } };
  const models: Model<'openai-completions'>[] = [
    {
      id: 'one',
      name: 'one',
      api: 'openai-completions',
      provider: 'old',
      baseUrl: 'https://old.invalid',
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: true,
      contextWindow: 8000,
      maxTokens: 1000,
    },
    {
      id: 'two',
      name: 'two',
      api: 'openai-completions',
      provider: 'new',
      baseUrl: 'https://new.invalid',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: true,
      contextWindow: 2000,
      maxTokens: 1000,
    },
  ];
  const oldProvider = createProvider({
    id: 'old',
    name: 'old',
    baseUrl: 'https://old.invalid',
    auth,
    models: [models[0]!],
    api,
  });
  const newProvider = createProvider({
    id: 'new',
    name: 'new',
    baseUrl: 'https://new.invalid',
    auth,
    models: [models[1]!],
    api,
  });
  const h = streamHome(t, [oldProvider, newProvider]);
  const session = await createSession({ model: 'old/one', cwd: h.env.HOME, title: 'Edit test' });
  const assistant = {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'old',
    model: 'one',
    content: [
      { type: 'thinking', thinking: 'old-secret-thought', thinkingSignature: 'sig' },
      { type: 'text', text: 'old answer' },
      { type: 'toolCall', id: 'call1|item1', name: 'legacy_tool', arguments: {} },
    ],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: 2,
  };
  writeFileSync(
    h.path(session.id, 'messages.jsonl'),
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', data: png, mimeType: 'image/png' },
        ],
        timestamp: 1,
      },
      assistant,
      {
        role: 'toolResult',
        toolCallId: 'call1|item1',
        toolName: 'legacy_tool',
        content: [{ type: 'text', text: 'old result' }],
        details: {},
        isError: false,
        timestamp: 3,
      },
      { role: 'user', content: [{ type: 'text', text: 'next' }], timestamp: 4 },
    ]
      .map((message) => JSON.stringify(message))
      .join('\n') + '\n',
  );

  const registry = (await getRuntime()).registry;
  registry.setProvider(oldProvider);
  registry.setProvider(newProvider);
  await slopq.edit(session.id, { model: 'new/two:high' });
  const runtime = await createRuntime();
  const { nextRequest } = await createAgentContext(loadSession(session.id), runtime);
  const request = await nextRequest();
  assert.equal(request.model.provider, 'new');
  assert.equal(request.model.id, 'two');
  assert.equal(request.model.contextWindow, 2000);

  let body = '';
  const stream = api.streamSimple(request.model, request.context, {
    apiKey: 'x',
    maxRetries: 0,
    fetch: async (_input, init) => {
      body = String(init?.body);
      return new Response(
        JSON.stringify({ error: { message: 'x', type: 'invalid_request_error' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  for await (const _event of stream) {
    // Drain the expected error response after capturing the request body.
  }
  assert.doesNotMatch(body, /old-secret-thought/);
  assert.match(body, /old answer/);
  assert.match(body, /"tool_calls":\[.*"id":"call1_item1"/);
  assert.match(body, /"tool_call_id":"call1_item1"/);
  assert.doesNotMatch(body, /call1\|item1/);
  assert.match(body, /\(image omitted: model does not support images\)/);
  assert.match(body, /legacy_tool/);
});

test('an edit between queued runs rebuilds the agent only for the next run', async (t) => {
  const s = session(t);
  const file = s.file('requests');
  s.extension(
    'record-request.mjs',
    `import { appendFileSync } from 'node:fs';
     import { getCurrentSystemPrompt } from '@earendil-works/pi-ai';
     export default (api) =>
       api.on('beforeModelCall', ({ model, options, context }, ctx) => {
         appendFileSync(${JSON.stringify(file)}, JSON.stringify({
           agent: ctx.session.agent,
           model: ctx.session.model,
           requestModel: model.provider + '/' + model.id,
           reasoning: options?.reasoning,
           prompt: getCurrentSystemPrompt(context.messages),
         }) + '\\n');
       });`,
  );
  writeAgent(s.env.HOME, 'two', '---\ntools: []\n---\nSecond agent prompt');
  s.ok(['edit', s.id, '--title', 'Edit test']);
  s.hold('final');
  s.send('first');
  await s.wait('final-ready');
  assert.equal(running(s.status()).state, 'running');

  s.ok(['edit', s.id, '--agent', 'two', '--model', 'faux/faux-2:high']);
  assert.equal(s.json(s.id, 'meta').agent, 'two');
  assert.equal(s.json(s.id, 'meta').model, 'faux/faux-2:high');
  const next = s.send('next');
  await until(() => s.pending().includes(next));
  s.release('final');
  await s.idle();

  const requests = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests.map((request) => ({
      agent: request.agent,
      model: request.model,
      requestModel: request.requestModel,
      reasoning: request.reasoning,
    })),
    [
      {
        agent: 'default',
        model: 'faux/faux-1',
        requestModel: 'faux/faux-1',
        reasoning: undefined,
      },
      {
        agent: 'two',
        model: 'faux/faux-2:high',
        requestModel: 'faux/faux-2',
        reasoning: 'high',
      },
    ],
  );
  assert.doesNotMatch(String(requests[0]?.prompt), /Second agent prompt/);
  assert.match(String(requests[1]?.prompt), /Second agent prompt/);
  assert.deepEqual(
    s
      .events()
      .filter((event) => event.type === 'run_start')
      .map((event) => event.type),
    ['run_start', 'run_start'],
  );
  assert.deepEqual(
    s
      .messages()
      .filter((message) => message.role === 'assistant')
      .map((message) => message.model),
    ['faux-1', 'faux-2'],
  );
});
