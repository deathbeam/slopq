import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  type Api,
  type AssistantMessageEvent,
  fauxAssistantMessage,
  type Model,
  type ModelsStoreEntry,
  type Provider,
  type TranscriptContext,
} from '@earendil-works/pi-ai';

import { run } from '../../../packages/cli/src/agent.ts';
import { createRuntime } from '../../../packages/cli/src/extensions.ts';
import {
  builtins,
  FileModelsStore,
  listModels,
  loadCachedModels,
} from '../../../packages/cli/src/models.ts';
import { createSession, loadSession, sessionConfig } from '../../../packages/cli/src/session.ts';
import { freshAgent } from '../../support/agent.ts';
import { home, localHome, withEnv } from '../../support/home.ts';
import { generatedStream } from '../../support/stream-fixture.ts';

const SESSION_ID = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const REQUEST_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const GATE_NAMES = ['bash', 'edit', 'glob', 'grep', 'read'];
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function chunk(delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
}

const finish = `data: ${JSON.stringify({
  id: 'c1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'm',
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
})}\n\n`;

const plainSse =
  chunk({ role: 'assistant', content: '' }) +
  chunk({ content: 'Hel' }) +
  chunk({ content: 'lo' }) +
  finish +
  'data: [DONE]\n\n';

type Request = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

type FreeOptions = {
  tools?: string[];
  sessionId?: string;
  headers?: Record<string, string | null>;
  onPayload?: (payload: unknown, model: Model<Api>) => unknown | Promise<unknown>;
};

function makeModel(
  id: string,
  options: { api?: Api; provider?: string; cost?: Model<Api>['cost'] } = {},
): Model<Api> {
  return {
    id,
    name: id,
    api: options.api ?? 'openai-completions',
    provider: options.provider ?? 'opencode',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    input: ['text'],
    cost: options.cost ?? { ...ZERO_COST },
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 4096,
  };
}

function cachedCard(id: string, extra: Record<string, unknown> = {}): Model<Api> {
  return { ...makeModel(id), ...extra } as unknown as Model<Api>;
}

function builtinStream(model: Model<Api>, options?: { signal?: AbortSignal }) {
  return generatedStream(
    model,
    options?.signal ? { signal: options.signal } : undefined,
    async function* () {
      const message = {
        ...fauxAssistantMessage('builtin'),
        api: model.api,
        provider: model.provider,
        model: model.id,
      };
      yield { type: 'done', reason: 'stop', message } as AssistantMessageEvent;
    },
  );
}

async function runFree(
  provider: Provider,
  model: Model<Api>,
  options: FreeOptions = {},
): Promise<{ requests: Request[]; request: Request }> {
  const requests: Request[] = [];
  const stub: typeof globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(plainSse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  const tools = (options.tools ?? []).map((name) => ({
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
  }));
  const messages = [
    {
      role: 'system',
      content: '',
      timestamp: 0,
      ...(tools.length > 0 ? { toolsAdded: tools } : {}),
    },
    { role: 'user', content: 'hi', timestamp: 1 },
  ];
  const stream = provider.streamSimple(model, { messages } as unknown as TranscriptContext, {
    apiKey: 'key',
    sessionId: options.sessionId,
    headers: {
      accept: 'text/event-stream',
      'x-opencode-client': 'pi',
      'User-Agent': 'pi/1.5.2 (linux; node/v26.13.1; x64)',
      ...options.headers,
    },
    ...(options.onPayload ? { onPayload: options.onPayload } : {}),
    fetch: stub,
  });
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  const last = events.at(-1);
  assert.equal(last?.type, 'done', JSON.stringify(last));
  const request = requests[0];
  assert.ok(request);
  return { requests, request };
}

function toolNames(request: Request): string[] {
  return ((request.body.tools ?? []) as Array<{ function: { name: string } }>).map(
    (tool) => tool.function.name,
  );
}

function header(request: Request, name: string): string {
  const value = request.headers[name];
  assert.ok(value, name);
  return value;
}

function price(input: number, output: number, cacheWrite = 0) {
  return {
    text: {
      input: { price: input, cache: { read: input / 10, write: cacheWrite } },
      output: { price: output },
    },
  };
}

const catalog = {
  object: 'list',
  data: [
    {
      id: 'claude-opus-6',
      name: 'Claude Opus 6',
      type: 'chat',
      recommended_api: 'messages',
      modalities: { input: ['text', 'image/png'] },
      capabilities: { reasoning: { supported: true } },
      limit: { context: 1_000_000, output: 128_000 },
      cost: price(5, 25, 6.25),
    },
    {
      id: 'kimi-k4',
      type: 'chat',
      recommended_api: 'chat-completions',
      limit: { context: 262_144 },
    },
    {
      id: 'gpt-zen',
      name: 'GPT Zen',
      type: 'chat',
      recommended_api: 'responses',
      capabilities: { reasoning: { supported: true } },
      limit: { context: 400_000, output: 50_000 },
      cost: price(1, 2),
    },
    {
      id: 'gemini-5',
      type: 'chat',
      recommended_api: 'gemini',
      limit: { context: 1_000_000, output: 65_536 },
    },
    {
      id: 'voyage-5',
      type: 'embedding',
      recommended_api: 'embeddings',
      limit: { context: 32_000 },
    },
    { id: 'degraded', object: 'model', created: 1, owned_by: 'opencode' },
    {
      id: 'no-context',
      type: 'chat',
      recommended_api: 'chat-completions',
      limit: { output: 1000 },
    },
    {
      id: 'big-pickle',
      name: 'Hacked Pickle',
      type: 'chat',
      recommended_api: 'chat-completions',
      limit: { context: 200_000 },
      cost: price(99, 99),
    },
  ],
};

test('OpenCode Go sends a fresh x-opencode-session per run and reuses persistent IDs', async (t) => {
  const h = home(t);
  const { env } = h;
  h.settings({ retry: { maxRetries: 0 } });
  withEnv(t, {
    ...env,
    OPENCODE_API_KEY: 'dummy',
    OPENCODE_GO_API_KEY: 'dummy',
  });

  const ids: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    ids.push(new Request(...args).headers.get('x-opencode-session'));
    return new Response(null, { status: 400 });
  });

  async function config() {
    return await sessionConfig({ model: 'opencode-go/deepseek-v4.1-flash:high' });
  }
  await (await freshAgent(await config())).prompt('hello');
  await (await freshAgent(await config())).prompt('hello');
  assert.ok(ids[0] && ids[1], 'expected a session header on both runs');
  assert.notEqual(ids[0], ids[1]);
  assert.ok(!existsSync(env.XDG_STATE_HOME));

  const session = await createSession({ model: 'opencode-go/deepseek-v4.1-flash:high' });
  await (await freshAgent(session)).prompt('hello');
  await (await freshAgent(loadSession(session.id))).prompt('again');
  assert.deepEqual(ids.slice(2), [session.id, session.id]);
});

test('preserves builtin OpenCode fields and delegates non-free models untouched', async (t) => {
  localHome(t);
  const free = makeModel('free');
  const paid = makeModel('paid', { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } });
  const halfPaid = makeModel('half-paid', {
    cost: { input: 0, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  const responsesFree = makeModel('responses-free', { api: 'openai-responses' });
  const otherFree = makeModel('other-free', { provider: 'other' });
  const calls: Array<{
    method: 'stream' | 'streamSimple';
    model: Model<Api>;
    context: TranscriptContext;
    options: unknown;
  }> = [];
  function filterModels(models: readonly Model<Api>[]) {
    return models.filter((model) => model.id !== 'half-paid');
  }
  function filterAllModels(models: readonly Model<Api>[]) {
    return models.filter((model) => model.id !== 'responses-free');
  }
  const auth = {
    apiKey: { name: 'Custom key', resolve: async () => ({ auth: { apiKey: 'custom-key' } }) },
  };
  const builtin: Provider = {
    id: 'opencode',
    name: 'Custom OpenCode',
    baseUrl: 'https://custom.invalid',
    headers: { 'x-builtin': 'yes' },
    auth,
    getModels: () => [free, paid, halfPaid, responsesFree],
    getAllModels: () => [free, paid, halfPaid, responsesFree],
    filterModels,
    filterAllModels,
    stream: (model, context, options) => {
      calls.push({ method: 'stream', model, context, options });
      return builtinStream(model, options);
    },
    streamSimple: (model, context, options) => {
      calls.push({ method: 'streamSimple', model, context, options });
      return builtinStream(model, options);
    },
  };
  t.mock.method(builtins, 'providers', () => [builtin]);
  const runtime = await createRuntime();
  assert.deepEqual(runtime.errors, []);
  const provider = runtime.registry.getProvider('opencode');
  assert.ok(provider);
  assert.equal(provider.name, 'Custom OpenCode');
  assert.equal(provider.baseUrl, 'https://custom.invalid');
  assert.deepEqual(provider.headers, { 'x-builtin': 'yes' });
  assert.equal(provider.auth, auth);
  assert.deepEqual(
    provider.filterModels?.(provider.getModels(), undefined).map((model) => model.id),
    ['free', 'paid', 'responses-free'],
  );
  assert.deepEqual(
    provider.filterAllModels?.(provider.getAllModels?.() ?? [], undefined).map((model) => model.id),
    ['free', 'paid', 'half-paid'],
  );
  assert.deepEqual(
    provider.getModels().map((model) => model.id),
    ['free', 'paid', 'half-paid', 'responses-free'],
  );
  const context = {
    messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
  } as TranscriptContext;
  for (const current of [paid, halfPaid, responsesFree, otherFree]) {
    calls.length = 0;
    const options = { apiKey: 'key', headers: { 'x-user': 'yes' } };
    for await (const _event of provider.streamSimple(current, context, options)) {
      // drain
    }
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.method, 'streamSimple');
    assert.equal(call.model, current);
    assert.equal(call.context, context);
    assert.equal(call.options, options);
  }
  calls.length = 0;
  const options = { apiKey: 'key' };
  for await (const _event of provider.stream(paid, context, options)) {
    // drain
  }
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.method, 'stream');
  assert.equal(call.model, paid);
  assert.equal(call.options, options);
});

test('OpenCode free requests send CLI headers, stable sessions and rotating request ids', async (t) => {
  const h = localHome(t);
  const firstSessionId = (await createSession({ model: 'opencode/big-pickle', cwd: h.env.HOME }))
    .id;
  const secondSessionId = (await createSession({ model: 'opencode/big-pickle', cwd: h.env.HOME }))
    .id;
  const { registry } = await createRuntime();
  const provider = registry.getProvider('opencode');
  assert.ok(provider);
  const free = provider.getModels().find((model) => model.id === 'big-pickle');
  assert.ok(free);
  const first = await runFree(provider, free, { sessionId: firstSessionId });
  const second = await runFree(provider, free, { sessionId: firstSessionId });
  const other = await runFree(provider, free, { sessionId: secondSessionId });
  assert.equal(first.request.url, `${free.baseUrl}/chat/completions`);
  const headers = first.request.headers;
  assert.equal(headers['user-agent'], 'opencode/1.19.0');
  assert.equal(headers['x-opencode-client'], 'cli');
  assert.equal(headers['x-opencode-project'], 'global');
  const sessionHeader = header(first.request, 'x-opencode-session');
  assert.match(sessionHeader, SESSION_ID);
  assert.match(header(first.request, 'x-opencode-request'), REQUEST_ID);
  assert.equal(headers.accept, 'text/event-stream');
  assert.equal(sessionHeader, second.request.headers['x-opencode-session']);
  assert.notEqual(sessionHeader, other.request.headers['x-opencode-session']);
  assert.notEqual(headers['x-opencode-request'], second.request.headers['x-opencode-request']);
  const stored = readFileSync(
    join(h.env.XDG_STATE_HOME, `slopq/sessions/${firstSessionId}/extension-data/opencode.json`),
    'utf8',
  );
  assert.equal(JSON.parse(stored), sessionHeader);
  const meta = JSON.parse(
    readFileSync(join(h.env.XDG_STATE_HOME, `slopq/sessions/${firstSessionId}/meta.json`), 'utf8'),
  ) as { providerData?: unknown };
  assert.equal(meta.providerData, undefined);
  assert.equal(
    existsSync(join(h.env.XDG_STATE_HOME, `slopq/sessions/${firstSessionId}/provider-data.json`)),
    false,
  );
  const custom = await runFree(provider, free, {
    sessionId: firstSessionId,
    headers: {
      'User-Agent': 'pi/old',
      'user-agent': 'stale',
      'x-null': null,
      'X-Keep': 'yes',
    },
  });
  assert.equal(custom.request.headers['user-agent'], 'opencode/1.19.0');
  assert.equal(custom.request.headers['x-keep'], 'yes');
  assert.equal('x-null' in custom.request.headers, false);
});

test('OpenCode ids are ULID-shaped with descending sessions and forward requests', async (t) => {
  const h = localHome(t);
  const sessionA = (await createSession({ model: 'opencode/big-pickle', cwd: h.env.HOME })).id;
  const sessionB = (await createSession({ model: 'opencode/big-pickle', cwd: h.env.HOME })).id;
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const { registry } = await createRuntime();
  const provider = registry.getProvider('opencode');
  assert.ok(provider);
  const free = provider.getModels().find((model) => model.id === 'big-pickle');
  assert.ok(free);
  const first = await runFree(provider, free, { sessionId: sessionA });
  const second = await runFree(provider, free, { sessionId: sessionB });
  const later = await runFree(provider, free, { sessionId: sessionA });
  const firstSession = header(first.request, 'x-opencode-session');
  const secondSession = header(second.request, 'x-opencode-session');
  assert.match(firstSession, SESSION_ID);
  assert.match(secondSession, SESSION_ID);
  assert.ok(secondSession < firstSession);
  assert.ok(
    header(first.request, 'x-opencode-request') < header(later.request, 'x-opencode-request'),
  );
});

test('OpenCode free requests declare gate tools and compose caller payload hooks', async (t) => {
  localHome(t);
  const { registry } = await createRuntime();
  const provider = registry.getProvider('opencode');
  assert.ok(provider);
  const free = provider.getModels().find((model) => model.id === 'big-pickle');
  assert.ok(free);

  const toolLess = await runFree(provider, free);
  assert.deepEqual(toolNames(toolLess.request), GATE_NAMES);
  assert.equal(toolLess.request.body.tool_choice, 'none');
  assert.equal(toolLess.request.body.model, free.id);

  const complete = await runFree(provider, free, { tools: GATE_NAMES });
  assert.deepEqual(toolNames(complete.request), GATE_NAMES);
  assert.equal('tool_choice' in complete.request.body, false);

  const partial = await runFree(provider, free, { tools: ['read', 'bash', 'todo'] });
  assert.deepEqual(toolNames(partial.request), ['read', 'bash', 'todo', 'edit', 'glob', 'grep']);
  assert.equal('tool_choice' in partial.request.body, false);

  const hooked = await runFree(provider, free, {
    onPayload: async (payload, requestModel) => ({
      ...(payload as object),
      tagged: requestModel.id,
    }),
  });
  assert.equal(hooked.request.body.tagged, free.id);
  assert.deepEqual(toolNames(hooked.request), GATE_NAMES);
  assert.equal(hooked.request.body.tool_choice, 'none');

  const replaced = await runFree(provider, free, {
    onPayload: async (payload) => ({
      ...(payload as object),
      tools: [{ type: 'function', function: { name: 'bash' } }],
    }),
  });
  assert.deepEqual(toolNames(replaced.request), GATE_NAMES);
  assert.equal('tool_choice' in replaced.request.body, false);
});

test('OpenCode catalog maps unknown chat models and persists only the dynamic overlay', async (t) => {
  const h = localHome(t);
  h.env.OPENCODE_API_KEY = 'fake-opencode-secret';
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (offline) throw new Error(`Unexpected offline fetch: ${String(input)}`);
    calls.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    return new Response(JSON.stringify(catalog), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const { registry } = await createRuntime();
  const ids = await listModels(registry, 'opencode', { refresh: true });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, 'https://opencode.ai/inference/v1/models');
  assert.equal(call.headers.accept, 'application/json');
  assert.equal(call.headers.authorization, 'Bearer fake-opencode-secret');
  for (const id of [
    'opencode/big-pickle',
    'opencode/claude-opus-6',
    'opencode/kimi-k4',
    'opencode/gpt-zen',
  ])
    assert.ok(ids.includes(id), id);
  for (const id of [
    'opencode/gemini-5',
    'opencode/voyage-5',
    'opencode/degraded',
    'opencode/no-context',
  ])
    assert.ok(!ids.includes(id), id);

  const provider = registry.getProvider('opencode');
  assert.ok(provider);
  const opencodeProvider = provider;
  function sibling(api: Api) {
    return opencodeProvider
      .getModels()
      .find(
        (model) => model.api === api && !['claude-opus-6', 'kimi-k4', 'gpt-zen'].includes(model.id),
      )?.baseUrl;
  }
  const claude = registry.getModel('opencode', 'claude-opus-6');
  assert.deepEqual(claude, {
    id: 'claude-opus-6',
    name: 'Claude Opus 6',
    api: 'anthropic-messages',
    provider: 'opencode',
    baseUrl: sibling('anthropic-messages'),
    input: ['text', 'image'],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  });
  const kimi = registry.getModel('opencode', 'kimi-k4');
  assert.deepEqual(kimi, {
    id: 'kimi-k4',
    name: 'kimi-k4',
    api: 'openai-completions',
    provider: 'opencode',
    baseUrl: sibling('openai-completions'),
    input: ['text'],
    cost: ZERO_COST,
    reasoning: false,
    contextWindow: 262_144,
    maxTokens: 262_144,
  });
  const gpt = registry.getModel('opencode', 'gpt-zen');
  assert.equal(gpt?.api, 'openai-responses');
  assert.equal(gpt?.baseUrl, sibling('openai-responses'));
  assert.equal(gpt?.maxTokens, 50_000);
  assert.equal(gpt?.reasoning, true);
  const pickle = registry.getModel('opencode', 'big-pickle');
  assert.notEqual(pickle?.name, 'Hacked Pickle');
  const all = provider.getAllModels?.() ?? [];
  assert.ok(all.some((model) => model.type === 'classifier'));
  assert.equal(typeof provider.classify, 'function');

  const path = join(h.env.XDG_CACHE_HOME, 'slopq/models/opencode.json');
  const raw = readFileSync(path, 'utf8');
  assert.doesNotMatch(raw, /fake-opencode-secret/);
  const parsed = JSON.parse(raw) as {
    models: Array<{ id: string; provider: string; api: string; baseUrl: string }>;
  };
  assert.deepEqual(
    parsed.models.map((model) => model.id),
    ['claude-opus-6', 'kimi-k4', 'gpt-zen'],
  );
  for (const model of parsed.models) {
    assert.equal(model.provider, 'opencode');
    assert.ok(model.api);
    assert.ok(model.baseUrl);
  }

  delete h.env.OPENCODE_API_KEY;
  offline = true;
  const { registry: restored } = await createRuntime();
  await loadCachedModels(restored);
  assert.ok(restored.getModel('opencode', 'claude-opus-6'));
  assert.equal(restored.getModel('opencode', 'big-pickle')?.name, pickle?.name);
  assert.ok(restored.getModel('opencode', 'big-pickle'));
  assert.equal(calls.length, 1);
});

test('OpenCode restore keeps only provider-tagged dynamic models and builtin cards win', async (t) => {
  localHome(t);
  const { registry: first } = await createRuntime();
  const firstProvider = first.getProvider('opencode');
  assert.ok(firstProvider);
  const original = first.getModel('opencode', 'big-pickle');
  assert.ok(original);
  const classifier = (firstProvider.getAllModels?.() ?? []).find(
    (model) => model.type === 'classifier',
  );
  assert.ok(classifier);
  const builtinCopy = cachedCard('big-pickle', {
    name: 'Cached replacement',
    cost: { input: 999, output: 999, cacheRead: 999, cacheWrite: 999 },
  });
  const classifierCopy = cachedCard(classifier.id, {
    type: 'classifier',
    api: classifier.api,
    baseUrl: classifier.baseUrl,
    name: 'Cached classifier',
  });
  const wrongProvider = cachedCard('wrong-provider', { provider: 'other' });
  const missingProvider = { ...makeModel('missing-provider') } as unknown as Record<
    string,
    unknown
  >;
  delete missingProvider.provider;
  const dynamic = cachedCard('cached-dynamic', { provider: 'opencode' });
  await new FileModelsStore().write('opencode', {
    models: [
      builtinCopy,
      classifierCopy,
      wrongProvider,
      missingProvider as unknown as Model<Api>,
      dynamic,
    ],
    checkedAt: 1,
  });
  const { registry } = await createRuntime();
  await loadCachedModels(registry);
  const preserved = registry.getModel('opencode', 'big-pickle');
  assert.ok(preserved);
  assert.equal(preserved.name, original.name);
  assert.deepEqual(preserved.cost, original.cost);
  assert.equal(registry.getModel('opencode', 'cached-dynamic')?.id, 'cached-dynamic');
  const provider = registry.getProvider('opencode');
  assert.ok(provider);
  const all = provider.getAllModels?.() ?? [];
  assert.equal(
    all.some((model) => model.id === 'wrong-provider'),
    false,
  );
  assert.equal(
    all.some((model) => model.id === 'missing-provider'),
    false,
  );
  const restoredClassifier = all.find((model) => model.type === 'classifier');
  assert.equal(restoredClassifier?.name, classifier.name);
  assert.equal(typeof provider.classify, 'function');
});

test('OpenCode catalog fetches without a key and skips network when offline', async (t) => {
  localHome(t);
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    return new Response(
      JSON.stringify({
        data: [
          {
            id: 'public-model',
            type: 'chat',
            recommended_api: 'chat-completions',
            limit: { context: 64_000 },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  const { registry } = await createRuntime();
  const provider = registry.getProvider('opencode');
  assert.ok(provider);
  const published: ModelsStoreEntry[] = [];
  await provider.refreshModels?.({
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async (publication) => {
      if (publication.persist) published.push(publication.persist);
      publication.update?.();
      return true;
    },
  });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, 'https://opencode.ai/inference/v1/models');
  assert.equal(call.headers.accept, 'application/json');
  assert.equal('authorization' in call.headers, false);
  assert.deepEqual(
    published[0]?.models.map((model) => [model.id, model.provider]),
    [['public-model', 'opencode']],
  );
  assert.equal(registry.getModel('opencode', 'public-model')?.id, 'public-model');
  assert.equal(registry.getModel('opencode', 'big-pickle')?.provider, 'opencode');

  await provider.refreshModels?.({
    allowNetwork: false,
    signal: new AbortController().signal,
    publish: async () => true,
  });
  assert.equal(calls.length, 1);
  await assert.rejects(
    listModels(registry, 'opencode', { refresh: true }),
    /No credentials configured for opencode/,
  );
  assert.equal(calls.length, 1);
});

test('OpenCode catalog errors never echo response bodies or keys', async (t) => {
  const h = localHome(t);
  const key = 'fake-opencode-secret';
  h.env.OPENCODE_API_KEY = key;
  let mode: 'http' | 'json' | 'shape' = 'http';
  t.mock.method(globalThis, 'fetch', async () => {
    if (mode === 'http') return new Response(`500 body echoes ${key}`, { status: 500 });
    if (mode === 'json') return new Response(`not json ${key}`, { status: 200 });
    return new Response(JSON.stringify({ data: key }), { status: 200 });
  });
  const { registry } = await createRuntime();
  await assert.rejects(listModels(registry, 'opencode', { refresh: true }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /OpenCode model list failed: HTTP 500/);
    assert.doesNotMatch(error.message, new RegExp(key));
    assert.doesNotMatch(error.message, /500 body echoes/);
    return true;
  });
  mode = 'json';
  await assert.rejects(
    listModels(registry, 'opencode', { refresh: true }),
    /OpenCode model list returned invalid JSON/,
  );
  mode = 'shape';
  await assert.rejects(
    listModels(registry, 'opencode', { refresh: true }),
    /OpenCode model list has no data array/,
  );
  assert.equal(existsSync(join(h.env.XDG_CACHE_HOME, 'slopq/models/opencode.json')), false);
});

test('OpenCode free models work as combo members', async (t) => {
  const h = localHome(t);
  h.settings({ combo: { models: { cheap: ['opencode/big-pickle'] } } });
  h.env.OPENCODE_API_KEY = 'dummy';
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(plainSse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const runtime = await createRuntime();
  const answer = await run(
    await sessionConfig({ model: 'combo/cheap', cwd: h.env.HOME }),
    'question',
    runtime,
  );
  assert.equal(answer, 'Hello');
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.headers['user-agent'], 'opencode/1.19.0');
  assert.equal(request.headers['x-opencode-client'], 'cli');
  assert.match(header(request, 'x-opencode-session'), SESSION_ID);
});
