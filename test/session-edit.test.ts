import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
import { loadRuntime, getRuntime } from '../packages/cli/src/extensions.ts';
import {
  createSession,
  cwdKey,
  loadSession,
  type SetSessionOptions,
  type StoredAssistantMessage,
} from '../packages/cli/src/session.ts';
import { freshAgent } from './support/agent.ts';
import { localHome, until, writeAgent } from './support/home.ts';
import { running, session } from './support/runner-helpers.ts';
import { script, streamHome } from './support/stream-fixture.ts';
import { assistantUsage } from './support/transcript-fixture.ts';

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
    await loadRuntime(),
  );
  const originalPrompt = loadSession(session.id).systemPrompt;
  const calls = script(faux, () => fauxAssistantMessage('answer'));

  await slopq.set(session.id, { model: 'faux/faux-2:low' });
  const edited = loadSession(session.id);
  assert.equal(edited.model, 'faux/faux-2:low');
  assert.equal(edited.agent, 'one');
  assert.equal(edited.systemPrompt, originalPrompt);
  assert.equal('thinking' in edited, false);

  const agent = await createAgent(edited, await loadRuntime());
  await agent.prompt('question');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.model, 'faux-2');
  assert.equal(calls[0]?.reasoning, 'low');
  assert.equal(calls[0]?.sessionId, session.id);
  const message = agent.state.messages.at(-1) as StoredAssistantMessage | undefined;
  assert.equal(message?.contextWindow, 2000);
});

test('set validates every option before writing meta.json', async (t) => {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1' }] });
  const h = streamHome(t, [faux.provider]);
  const session = await createSession({
    model: 'faux/faux-1',
    cwd: h.env.HOME,
    title: 'Original',
  });
  const metaPath = h.path(session.id, 'meta.json');
  const before = readFileSync(metaPath, 'utf8');
  await slopq.set(session.id, {
    title: 'Named',
    parentId: '00000000-0000-0000-0000-000000000000',
  } as SetSessionOptions);
  const edited = JSON.parse(readFileSync(metaPath, 'utf8'));
  assert.equal(edited.title, 'Named');
  assert.equal(edited.cwd, h.env.HOME);
  assert.equal(edited.parentId, undefined);
  writeFileSync(metaPath, before);

  await assert.rejects(slopq.set(session.id, {}), /--title <title>.*--model .*--agent <name>/);
  await assert.rejects(slopq.set(session.id, { title: ' \n\t ' }), /Title must not be blank/);
  // @ts-expect-error Title must be text.
  await assert.rejects(slopq.set(session.id, { title: 42 }), /Expected title text/);
  await assert.rejects(
    slopq.set('00000000-0000-0000-0000-000000000000', { title: 'Title' }),
    /Unknown session/,
  );
  await assert.rejects(slopq.set(session.id, { model: 'missing-provider' }), /Invalid model/);
  await assert.rejects(slopq.set(session.id, { model: 'faux/missing' }), /Unknown model/);
  await assert.rejects(
    slopq.set(session.id, { title: 'Changed', model: 'typo/model' }),
    /Unknown model: typo\/model/,
  );
  await assert.rejects(
    slopq.set(session.id, { title: 'Changed', agent: 'missing' }),
    /Unknown agent/,
  );
  await assert.rejects(slopq.set(session.id, { title: 'Changed', model: 'bad' }), /Invalid model/);
  const missing = join(h.env.HOME, 'missing');
  await assert.rejects(slopq.set(session.id, { cwd: missing }), /ENOENT/);
  await assert.rejects(slopq.set(session.id, { title: 'Changed', cwd: missing }), /ENOENT/);
  assert.equal(readFileSync(metaPath, 'utf8'), before);
  assert.match(h.fail(['set', session.id, '--title', '   ']), /Title must not be blank/);
  assert.match(
    h.fail(['new', '--model', 'faux/faux-1', '--title', '  ']),
    /Title must not be blank/,
  );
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

  await slopq.set(session.id, { agent: 'two' });
  let meta = loadSession(session.id);
  assert.equal(meta.agent, 'two');
  assert.equal(meta.model, 'faux/faux-1:high');
  assert.match(meta.systemPrompt, /Two prompt/);
  assert.deepEqual(meta.tools, []);
  assert.equal(meta.cacheRetention, 'short');

  await slopq.set(session.id, { agent: 'two', model: 'faux/faux-2:max' });
  meta = loadSession(session.id);
  assert.equal(meta.agent, 'two');
  assert.equal(meta.model, 'faux/faux-2:max');

  writeAgent(h.env.HOME, 'two', '---\ntools: [bash]\ncacheRetention: long\n---\nChanged prompt');
  const beforePrompt = meta.systemPrompt;
  await slopq.set(session.id, { agent: 'two' });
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
    await loadRuntime(),
  );
  await slopq.set(session.id, { agent: 'two' });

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
  function model(
    id: string,
    provider: string,
    input: ('text' | 'image')[],
    contextWindow: number,
  ): Model<'openai-completions'> {
    return {
      id,
      name: id,
      api: 'openai-completions',
      provider,
      baseUrl: `https://${provider}.invalid`,
      input,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: true,
      contextWindow,
      maxTokens: 1000,
    };
  }
  const models = [
    model('one', 'old', ['text', 'image'], 8000),
    model('two', 'new', ['text'], 2000),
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
    ...assistantUsage(2, { model: 'old/one' }),
    api: 'openai-completions',
    content: [
      { type: 'thinking', thinking: 'old-secret-thought', thinkingSignature: 'sig' },
      { type: 'text', text: 'old answer' },
      { type: 'toolCall', id: 'call1|item1', name: 'legacy_tool', arguments: {} },
    ],
    stopReason: 'toolUse',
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
  await slopq.set(session.id, { model: 'new/two:high' });
  const runtime = await loadRuntime();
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
  s.hold('final');
  s.send('first');
  await s.wait('final-ready');
  assert.equal(running(s.status()).state, 'running');

  s.ok(['set', s.id, '--agent', 'two', '--model', 'faux/faux-2:high']);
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
      .messages()
      .filter((message) => message.role === 'assistant')
      .map((message) => message.model),
    ['faux-1', 'faux-2'],
  );
});

test('set cwd rebuilds the prompt and moves the listing while keeping agent, model and title', async (t) => {
  const { h } = modelsEnvironment(t);
  writeAgent(h.env.HOME, 'one', '---\nmodel: faux/faux-1\ntools: [bash]\n---\nOne prompt');
  const oldDir = join(h.env.HOME, 'old');
  const newDir = join(h.env.HOME, 'new');
  mkdirSync(oldDir);
  mkdirSync(newDir);
  writeFileSync(join(newDir, 'AGENTS.md'), 'New directory guidance.');
  const session = await createSession({
    agent: 'one',
    cwd: oldDir,
    title: 'Edit test',
  });
  await h.markUsed(session.id);

  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ cwd: oldDir }))).map((row) => row.id),
    [session.id],
  );
  assert.deepEqual(await Array.fromAsync(slopq.ls({ cwd: newDir })), []);

  await slopq.set(session.id, { cwd: newDir });
  let meta = loadSession(session.id);
  assert.equal(meta.cwd, newDir);
  assert.equal(meta.agent, 'one');
  assert.equal(meta.model, 'faux/faux-1');
  assert.equal(meta.title, 'Edit test');
  assert.match(meta.systemPrompt, /New directory guidance/);
  assert.ok(meta.systemPrompt.includes(newDir));
  assert.ok(!meta.systemPrompt.includes(oldDir));
  assert.deepEqual(await Array.fromAsync(slopq.ls({ cwd: oldDir })), []);
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ cwd: newDir }))).map((row) => row.id),
    [session.id],
  );
  assert.ok(
    existsSync(join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(oldDir), session.id)) === false,
  );
  assert.ok(
    lstatSync(
      join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(newDir), session.id),
    ).isSymbolicLink(),
  );

  await slopq.set(session.id, {
    cwd: oldDir,
    agent: 'one',
    model: 'faux/faux-2:high',
    title: 'Combined',
  });
  meta = loadSession(session.id);
  assert.equal(meta.cwd, oldDir);
  assert.equal(meta.agent, 'one');
  assert.equal(meta.model, 'faux/faux-2:high');
  assert.equal(meta.title, 'Combined');
  assert.equal(
    (await Array.fromAsync(slopq.ls({ cwd: oldDir }))).some((row) => row.id === session.id),
    true,
  );
  assert.deepEqual(await Array.fromAsync(slopq.ls({ cwd: newDir })), []);
  const newLink = join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(newDir), session.id);
  assert.equal(existsSync(newLink), false);
  await slopq.rm(session.id);
  assert.equal(
    existsSync(join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(oldDir), session.id)),
    false,
  );
});

test('set cwd fails without changing anything when the agent is missing there', async (t) => {
  const { h } = modelsEnvironment(t);
  const oldDir = join(h.env.HOME, 'old');
  const newDir = join(h.env.HOME, 'new');
  mkdirSync(oldDir);
  mkdirSync(newDir);
  writeAgent(oldDir, 'local', '---\nmodel: faux/faux-1\n---\nLocal prompt');
  const session = await createSession({ agent: 'local', cwd: oldDir });
  await h.markUsed(session.id);
  const metaPath = h.path(session.id, 'meta.json');
  const before = readFileSync(metaPath, 'utf8');

  await assert.rejects(slopq.set(session.id, { cwd: newDir }), /Unknown agent: local/);
  assert.equal(readFileSync(metaPath, 'utf8'), before);
  assert.equal(
    (await Array.fromAsync(slopq.ls({ cwd: oldDir }))).some((row) => row.id === session.id),
    true,
  );
  assert.deepEqual(await Array.fromAsync(slopq.ls({ cwd: newDir })), []);
});

test('set cwd between directories that share an index key keeps the listing and rm removes it', async (t) => {
  const h = localHome(t);
  h.fake();
  const first = join(h.env.HOME, 'a/b');
  const second = join(h.env.HOME, 'a-b');
  mkdirSync(first, { recursive: true });
  mkdirSync(second);
  assert.equal(cwdKey(first), cwdKey(second));
  const session = await createSession({ model: 'faux/faux-1', cwd: first });
  await h.markUsed(session.id);

  await slopq.set(session.id, { cwd: second });
  assert.equal(loadSession(session.id).cwd, second);
  assert.deepEqual(await Array.fromAsync(slopq.ls({ cwd: first })), []);
  assert.deepEqual(
    (await Array.fromAsync(slopq.ls({ cwd: second }))).map((row) => row.id),
    [session.id],
  );
  const link = join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(second), session.id);
  assert.ok(lstatSync(link).isSymbolicLink());

  await slopq.rm(session.id);
  assert.equal(existsSync(link), false);
});

test('overlapping set calls fail without overwriting the other edit', async (t) => {
  const { h } = modelsEnvironment(t);
  writeAgent(h.env.HOME, 'two', '---\nmodel: faux/faux-1\n---\nTwo prompt');
  const moved = join(h.env.HOME, 'moved');
  mkdirSync(moved);
  const session = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const runtime = await getRuntime();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let held = false;
  async function handler() {
    if (held) return;
    held = true;
    entered.resolve();
    await gate.promise;
  }
  runtime.hooks.buildSystemPrompt.push(handler);
  t.after(() => {
    gate.resolve();
    const index = runtime.hooks.buildSystemPrompt.indexOf(handler);
    if (index !== -1) runtime.hooks.buildSystemPrompt.splice(index, 1);
  });

  const agentEdit = slopq.set(session.id, { agent: 'two' });
  await entered.promise;
  await slopq.set(session.id, { cwd: moved });
  gate.resolve();
  await assert.rejects(agentEdit, /Session changed meanwhile; run set again/);
  const meta = loadSession(session.id);
  assert.equal(meta.agent, 'default');
  assert.equal(meta.cwd, moved);
});
