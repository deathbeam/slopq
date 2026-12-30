import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  type AssistantMessageEvent,
  contentText,
  createAssistantMessageEventStream,
  createProvider,
  type FauxContentBlock,
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getSupportedThinkingLevels,
  type Provider,
  type SimpleStreamOptions,
  type StreamOptions,
} from '@earendil-works/pi-ai';

import { freshAgent } from '../../../../test/support/agent.ts';
import { home, until, writeAgent } from '../../../../test/support/home.ts';
import {
  captureWarnings,
  earlyError,
  generatedStream,
  script,
  streamHome,
} from '../../../../test/support/stream-fixture.ts';
import { run } from '../../../cli/src/agent.ts';
import { createRuntime } from '../../../cli/src/extensions.ts';
import { type createRegistry, FileModelsStore, loadCachedModels } from '../../../cli/src/models.ts';
import { streamWithRetry } from '../../../cli/src/retry.ts';
import {
  createSession,
  loadSession,
  type Notice,
  sessionConfig,
} from '../../../cli/src/session.ts';

function settings(...members: string[]) {
  return { combo: { models: { cheap: members } } };
}

function emptyBlockEvents(type: 'text' | 'thinking'): AssistantMessageEvent[] {
  const partial = fauxAssistantMessage(type === 'text' ? [fauxText('')] : [fauxThinking('')]);
  partial.stopReason = 'pending';
  const start =
    type === 'text'
      ? ({ type: 'text_start', contentIndex: 0, partial } as const)
      : ({ type: 'thinking_start', contentIndex: 0, partial } as const);
  const end =
    type === 'text'
      ? ({ type: 'text_end', contentIndex: 0, content: '', partial } as const)
      : ({ type: 'thinking_end', contentIndex: 0, content: '', partial } as const);
  const error = { ...partial, stopReason: 'error' as const, errorMessage: `empty ${type}` };
  return [{ type: 'start', partial }, start, end, { type: 'error', reason: 'error', error }];
}

function eventProvider(faux: FauxProviderHandle, events: AssistantMessageEvent[]): Provider {
  const final = events.at(-1);
  if (final?.type !== 'error' && final?.type !== 'done') throw new Error('Expected a final event');
  const result = final.type === 'error' ? final.error : final.message;
  return {
    ...faux.provider,
    streamSimple: () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        for (const event of events) stream.push(event);
        stream.end(result);
      });
      return stream;
    },
  };
}

function statusErrorProvider(
  faux: FauxProviderHandle,
  status: number,
  message: string,
  onCall?: () => void,
): Provider {
  return {
    ...faux.provider,
    streamSimple: (model, _context, options) => {
      onCall?.();
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        await options?.onResponse?.({ status, headers: {} }, model);
        const failure = {
          ...earlyError(message),
          api: model.api,
          provider: model.provider,
          model: model.id,
        };
        stream.push({ type: 'error', reason: 'error', error: failure });
        stream.end(failure);
      });
      return stream;
    },
  };
}

async function setup(t: TestContext, value: unknown, providers: Provider[] = []) {
  const h = streamHome(t, providers, value);
  const { registry: models } = await createRuntime();
  await loadCachedModels(models);
  models.getModels('combo');
  return { h, models };
}

async function request(
  models: ReturnType<typeof createRegistry>,
  options?: SimpleStreamOptions,
  method: 'stream' | 'streamSimple' = 'streamSimple',
) {
  const model = models.getModel('combo', 'cheap');
  assert.ok(model);
  const context = {
    messages: [{ role: 'user' as const, content: 'question', timestamp: Date.now() }],
  };
  const stream =
    method === 'stream'
      ? models.stream(model, context, options as StreamOptions)
      : models.streamSimple(model, context, options);
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { message: await stream.result(), events };
}

async function retriedCombo(
  models: ReturnType<typeof createRegistry>,
  maxRetries: number,
  options?: SimpleStreamOptions,
) {
  const model = models.getModel('combo', 'cheap');
  assert.ok(model);
  const context = {
    messages: [{ role: 'user' as const, content: 'question', timestamp: Date.now() }],
  };
  const stream = streamWithRetry(
    model,
    options,
    (streamOptions) => models.streamSimple(model, context, streamOptions),
    undefined,
    { maxRetries, baseDelayMs: 0, maxDelayMs: 0 },
  );
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { message: await stream.result(), events };
}

async function scriptedAttempt(
  models: ReturnType<typeof createRegistry>,
  first: FauxProviderHandle,
  second: FauxProviderHandle,
  firstFails: boolean,
  secondFails: boolean,
) {
  const order: string[] = [];
  for (const [faux, fails] of [
    [first, firstFails],
    [second, secondFails],
  ] as const) {
    faux.setResponses([
      () => {
        const id = faux.provider.id;
        order.push(id);
        return fails ? earlyError(`${id} failed`) : fauxAssistantMessage(id);
      },
    ]);
  }
  const { message } = await request(models);
  return { order, message };
}

test('1. no combo configuration gives an empty catalog', async (t) => {
  const { models } = await setup(t, undefined);
  assert.ok(models.getProvider('combo'));
  assert.deepEqual(models.getModels('combo'), []);
});

test('1. members resolve after later registration and saved catalog restoration', async (t) => {
  streamHome(t, [], settings('late/nested/model'));
  const late = fauxProvider({
    provider: 'late',
    api: 'late-api',
    models: [{ id: 'nested/model', contextWindow: 4321 }],
  });
  await new FileModelsStore().write('late', { models: late.models, checkedAt: 1 });
  const { registry: models } = await createRuntime();
  models.setProvider(
    createProvider({
      id: 'late',
      auth: late.provider.auth,
      models: [],
      api: { stream: late.provider.stream, streamSimple: late.provider.streamSimple },
      fetchModels: async () => late.models,
    }),
  );
  assert.equal(models.getModel('late', 'nested/model'), undefined);
  await loadCachedModels(models);
  assert.equal(models.getModel('late', 'nested/model')?.id, 'nested/model');
  assert.equal(models.getModel('combo', 'cheap')?.contextWindow, 4321);
});

test('1. parallel runs both use a first member known only from the saved catalog', async (t) => {
  const first = fauxProvider({ provider: 'first', models: [{ id: 'one' }] });
  const backup = fauxProvider({ provider: 'backup', models: [{ id: 'two' }] });
  first.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('first')]);
  backup.setResponses([fauxAssistantMessage('backup'), fauxAssistantMessage('backup')]);
  const h = streamHome(
    t,
    [
      createProvider({
        id: 'first',
        auth: first.provider.auth,
        models: [],
        api: { stream: first.provider.stream, streamSimple: first.provider.streamSimple },
        fetchModels: async () => first.models,
      }),
      backup.provider,
    ],
    settings('first/one', 'backup/two'),
  );
  await new FileModelsStore().write('first', { models: first.models, checkedAt: 1 });
  const runtime = await createRuntime();
  const refresh = runtime.registry.refresh;
  let refreshCalls = 0;
  let releaseReads!: () => void;
  const bothStarted = new Promise<void>((resolve) => {
    releaseReads = resolve;
  });
  runtime.registry.refresh = (options) => {
    if (++refreshCalls === 2) releaseReads();
    return refresh(options);
  };
  const { read } = FileModelsStore.prototype;
  t.mock.method(FileModelsStore.prototype, 'read', async (id: string) => {
    // Hold the catalog read open until both runs have started.
    await bothStarted;
    return read(id);
  });
  const config = await sessionConfig({ model: 'combo/cheap', cwd: h.env.HOME });
  const answers = await Promise.all([run(config, 'a', runtime), run(config, 'b', runtime)]);
  assert.deepEqual(answers, ['first', 'first']);
});

test('1. edited and added combo models apply without a restart', async (t) => {
  const a = fauxProvider({ provider: 'a', models: [{ id: 'one' }] });
  const b = fauxProvider({ provider: 'b', models: [{ id: 'two' }] });
  a.setResponses([fauxAssistantMessage('from a'), fauxAssistantMessage('from a')]);
  b.setResponses([fauxAssistantMessage('from b')]);
  const h = streamHome(t, [a.provider, b.provider], settings('a/one'));
  const runtime = await createRuntime();
  async function ask(model: string) {
    return run(await sessionConfig({ model, cwd: h.env.HOME }), 'question', runtime);
  }
  assert.equal(await ask('combo/cheap'), 'from a');
  h.settings({ combo: { models: { cheap: ['b/two'], added: ['a/one'] } } });
  assert.equal(await ask('combo/cheap'), 'from b');
  assert.equal(await ask('combo/added'), 'from a');
});

test('1. a combo edited during a run keeps its members until the run ends', async (t) => {
  const a = fauxProvider({ provider: 'a', models: [{ id: 'one' }] });
  const b = fauxProvider({ provider: 'b', models: [{ id: 'two' }] });
  a.setResponses([fauxAssistantMessage('from a')]);
  b.setResponses([fauxAssistantMessage('from b')]);
  const { h, models } = await setup(t, settings('a/one'), [a.provider, b.provider]);
  const started = models.getModel('combo', 'cheap');
  assert.ok(started);
  h.settings(settings('b/two'));
  assert.equal(contentText((await request(models)).message.content), 'from b');
  const next = await models.completeSimple(started, {
    messages: [{ role: 'user', content: 'next turn', timestamp: Date.now() }],
  });
  assert.equal(contentText(next.content), 'from a');
});

test('1. nested combo models are rejected', async (t) => {
  await assert.rejects(
    setup(t, settings('combo/other')),
    /Combo cheap must be a list of provider\/model IDs, without nested combo models/,
  );
});

for (const [label, value] of [
  ['null', null],
  ['numeric', 7],
  ['boolean', true],
  ['array', ['DO_NOT_PRINT_SETTING']],
  ['string', 'DO_NOT_PRINT_SETTING'],
] as const) {
  test(`1. rejects ${label} combo settings without echoing content`, async (t) => {
    await assert.rejects(setup(t, { combo: value }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /settings\.json.*combo/i);
      assert.doesNotMatch(error.message, /DO_NOT_PRINT_SETTING/);
      return true;
    });
  });
}

test('1. rejects a non-object combo.models setting', async (t) => {
  await assert.rejects(setup(t, { combo: { models: [] } }), /settings\.json.*combo\.models/i);
});

test('1. rejects an empty combo name with a settings path and field', async (t) => {
  await assert.rejects(
    setup(t, { combo: { models: { '': ['faux/faux-1'] } } }),
    /settings\.json.*combo.*name/i,
  );
});

test('2. metadata uses available members, common capabilities and thinking suffixes', async (t) => {
  const first = fauxProvider({
    provider: 'meta-a',
    models: [
      {
        id: 'nested/model',
        contextWindow: 1000,
        maxTokens: 100,
        input: ['text', 'image'],
        reasoning: true,
      },
    ],
  });
  const second = fauxProvider({
    provider: 'meta-b',
    models: [
      { id: 'other', contextWindow: 2000, maxTokens: 200, input: ['text'], reasoning: true },
    ],
  });
  first.models[0].thinkingLevelMap = {
    off: 'none',
    minimal: null,
    low: 'low',
    medium: 'medium',
    high: null,
    xhigh: 'xhigh',
    max: null,
  };
  second.models[0].thinkingLevelMap = {
    off: 'none',
    minimal: 'minimal',
    low: null,
    medium: 'medium',
    high: 'high',
    xhigh: null,
    max: 'max',
  };
  const { models } = await setup(
    t,
    {
      combo: {
        models: {
          cheap: ['missing/nope', 'meta-a/nested/model:high', 'meta-b/other'],
          other: ['meta-b/other'],
        },
      },
      future: { ignored: true },
    },
    [first.provider, second.provider],
  );
  const combo = models.getModel('combo', 'cheap');
  assert.ok(combo);
  assert.equal(combo.contextWindow, 1000);
  assert.equal(combo.maxTokens, 100);
  assert.deepEqual(combo.input, ['text']);
  assert.deepEqual(getSupportedThinkingLevels(combo), ['off', 'minimal', 'medium', 'high', 'max']);
  assert.deepEqual(
    models.getModels('combo').map((model) => model.id),
    ['cheap', 'other'],
  );
});

test('2. a combo with no available members names the combo and every configured member', async (t) => {
  const { models } = await setup(t, settings('missing/a', 'also-missing/b/c'));
  const warnings = captureWarnings(t);
  const { message } = await retriedCombo(models, 1);
  assert.equal(message.stopReason, 'error');
  assert.match(message.errorMessage ?? '', /Combo cheap has no available members/);
  assert.match(message.errorMessage ?? '', /missing\/a/);
  assert.match(message.errorMessage ?? '', /also-missing\/b\/c/);
  assert.equal('failure' in message, false);
  assert.deepEqual(warnings, []);
});

test('3. members run in order with pinned and requested thinking', async (t) => {
  const first = fauxProvider({
    provider: 'auth-a',
    models: [{ id: 'one', reasoning: true }],
  });
  first.models[0].thinkingLevelMap = { xhigh: null, max: null };
  const second = fauxProvider({
    provider: 'auth-b',
    models: [{ id: 'two', reasoning: true }],
  });
  const seen: string[] = [];
  for (const [faux, name] of [
    [first, 'a'],
    [second, 'b'],
  ] as const) {
    const auth = faux.provider.auth.apiKey;
    assert.ok(auth);
    auth.resolve = async () => ({
      auth: {
        apiKey: `fake-key-${name}`,
        headers: { 'x-member': name },
        baseUrl: `https://${name}.invalid`,
      },
      env: { MEMBER: name },
    });
    faux.setResponses([
      (_, options, _state, model) => {
        seen.push(
          `${model.provider}:${options?.maxTokens}:${options?.apiKey}:${options?.headers?.['x-member']}:${options?.env?.MEMBER}:${model.baseUrl}:${options?.reasoning ?? 'off'}`,
        );
        return faux === first ? earlyError('first early') : fauxAssistantMessage('second answered');
      },
    ]);
  }
  const { models } = await setup(t, settings('auth-a/one:max', 'auth-b/two'), [
    first.provider,
    second.provider,
  ]);
  const { message } = await request(models, {
    maxTokens: 20_000,
    apiKey: 'combo-key',
    headers: { 'x-member': 'combo' },
    env: { MEMBER: 'combo' },
    reasoning: 'low',
  });
  assert.equal(contentText(message.content), 'second answered');
  assert.equal(message.provider, 'auth-b');
  assert.equal(message.model, 'two');
  assert.deepEqual(seen, [
    'auth-a:20000:fake-key-a:a:a:https://a.invalid:high',
    'auth-b:20000:fake-key-b:b:b:https://b.invalid:low',
  ]);
});

test('3. full stream applies pinned thinking and off through simple member options', async (t) => {
  const member = fauxProvider({
    provider: 'full-stream',
    models: [{ id: 'one', reasoning: true }],
  });
  const seen: unknown[] = [];
  const respond: FauxResponseFactory = (_, options) => {
    seen.push(options?.reasoning);
    return fauxAssistantMessage('done');
  };
  member.setResponses([respond, respond]);
  const { h, models } = await setup(t, settings('full-stream/one:low'), [member.provider]);
  await request(models, undefined, 'stream');
  h.settings(settings('full-stream/one:off'));
  await request(models, undefined, 'stream');
  assert.deepEqual(seen, ['low', undefined]);
});

test('3. a real agent hook keeps member auth and headers isolated', async (t) => {
  const first = fauxProvider({
    provider: 'hook-a',
    models: [{ id: 'one', maxTokens: 40, contextWindow: 1000 }],
  });
  const second = fauxProvider({
    provider: 'hook-b',
    models: [{ id: 'two', maxTokens: 100, contextWindow: 2000 }],
  });
  const seen: unknown[] = [];
  for (const [faux, name, fails] of [
    [first, 'a', true],
    [second, 'b', false],
  ] as const) {
    const auth = faux.provider.auth.apiKey;
    assert.ok(auth);
    auth.resolve = async () => ({
      auth: {
        apiKey: `fake-key-${name}`,
        headers: { 'x-member': name, authorization: `auth-${name}` },
      },
    });
    faux.models[0].headers = { 'x-model': name };
    faux.setResponses([
      (_, options, _state, model) => {
        const nested = (options as (SimpleStreamOptions & { model?: typeof model }) | undefined)
          ?.model;
        seen.push({
          provider: model.provider,
          maxTokens: model.maxTokens,
          contextWindow: model.contextWindow,
          apiKey: options?.apiKey,
          authorization: options?.headers?.authorization,
          member: options?.headers?.['x-member'],
          model: options?.headers?.['x-model'],
          hook: options?.headers?.['x-hook'],
          nestedProvider: nested?.provider,
          nestedId: nested?.id,
          nestedHeaders: nested?.headers,
        });
        return fails ? earlyError(`${name} failed`) : fauxAssistantMessage('hooked');
      },
    ]);
  }
  const h = streamHome(t, [first.provider, second.provider], settings('hook-a/one', 'hook-b/two'));
  h.extension(
    'hook.mjs',
    `export default api => {
      api.on('prepareRequest', ({ model }) => {
        model.maxTokens = 42;
        model.contextWindow = 1001;
        model.headers = { 'x-hook': 'yes', authorization: 'combo-must-not-win' };
      });
    };`,
  );
  writeAgent(h.env.HOME, 'empty', '---\n---\n');
  const agent = await freshAgent(
    await sessionConfig({ agent: 'empty', model: 'combo/cheap', cwd: h.env.HOME }),
  );
  await agent.prompt('question');
  const message = agent.state.messages.at(-1);
  assert.ok(message?.role === 'assistant');
  assert.equal(contentText(message.content), 'hooked');
  assert.equal(message.provider, 'hook-b');
  assert.deepEqual(seen, [
    {
      provider: 'hook-a',
      maxTokens: 40,
      contextWindow: 1000,
      apiKey: 'fake-key-a',
      authorization: 'auth-a',
      member: 'a',
      model: 'a',
      hook: undefined,
      nestedProvider: 'hook-a',
      nestedId: 'one',
      nestedHeaders: { 'x-model': 'a' },
    },
    {
      provider: 'hook-b',
      maxTokens: 42,
      contextWindow: 1001,
      apiKey: 'fake-key-b',
      authorization: 'auth-b',
      member: 'b',
      model: 'b',
      hook: undefined,
      nestedProvider: 'hook-b',
      nestedId: 'two',
      nestedHeaders: { 'x-model': 'b' },
    },
  ]);
});

test('3. missing credentials are an early failure and fall through to the next member', async (t) => {
  const first = fauxProvider({ provider: 'no-auth-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'no-auth-b', models: [{ id: 'two' }] });
  const auth = first.provider.auth.apiKey;
  assert.ok(auth);
  auth.resolve = async () => undefined;
  first.setResponses([fauxAssistantMessage('must not run')]);
  second.setResponses([fauxAssistantMessage('authenticated')]);
  const { models } = await setup(t, settings('no-auth-a/one', 'no-auth-b/two'), [
    first.provider,
    second.provider,
  ]);
  const { message } = await request(models);
  assert.equal(contentText(message.content), 'authenticated');
  assert.equal(first.state.callCount, 0);
  assert.equal(second.state.callCount, 1);
});

for (const partialOutput of [false, true]) {
  test(`3. ${partialOutput ? 'partial-output' : 'fallback'} errors cancel the attempt and finish delayed cleanup`, async (t) => {
    const first = fauxProvider({
      provider: `cancel-${partialOutput}-a`,
      models: [{ id: 'one' }],
    });
    const second = fauxProvider({
      provider: `cancel-${partialOutput}-b`,
      models: [{ id: 'two' }],
    });
    let cleaned = false;
    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    const partial = fauxAssistantMessage(partialOutput ? [fauxText('partial')] : []);
    partial.stopReason = 'pending';
    const failure = { ...partial, stopReason: 'error' as const, errorMessage: 'first failed' };
    const terminal = {
      type: 'error',
      reason: 'error',
      error: failure,
    } as AssistantMessageEvent;
    const firstProvider: Provider = {
      ...first.provider,
      streamSimple: (model, _context, options) => {
        firstSignal = options?.signal;
        return generatedStream(model, options, async function* () {
          try {
            if (partialOutput) {
              yield { type: 'start', partial } as AssistantMessageEvent;
            }
            yield terminal;
            await new Promise<void>((resolve) => {
              const signal = options?.signal;
              function cleanedUp() {
                return setTimeout(resolve, 10);
              }
              if (!signal) resolve();
              else if (signal.aborted) cleanedUp();
              else signal.addEventListener('abort', cleanedUp, { once: true });
            });
          } finally {
            cleaned = true;
          }
        });
      },
    };
    second.setResponses([
      (_, options) => {
        assert.equal(firstSignal?.aborted, true, 'cancel the failed attempt before fallback');
        secondSignal = options?.signal;
        return fauxAssistantMessage(partialOutput ? 'must not run' : 'fallback');
      },
    ]);
    const { models } = await setup(
      t,
      settings(`cancel-${partialOutput}-a/one`, `cancel-${partialOutput}-b/two`),
      [firstProvider, second.provider],
    );
    const parent = new AbortController();
    try {
      const { message, events } = await request(models, { signal: parent.signal });
      await until(() => cleaned, 1000);
      if (partialOutput) {
        assert.equal(message.stopReason, 'error');
        assert.equal(message.errorMessage, 'first failed');
        assert.equal(events.at(-1), terminal);
        assert.equal(second.state.callCount, 0);
      } else {
        assert.equal(contentText(message.content), 'fallback');
        assert.equal(secondSignal?.aborted, false);
      }
      assert.equal(firstSignal?.aborted, true);
      assert.equal(parent.signal.aborted, false);
    } finally {
      parent.abort();
      await until(() => cleaned, 1000);
    }
  });
}

test('3. deferred done does not cancel its attempt or fall back', async (t) => {
  const first = fauxProvider({ provider: 'deferred-a', models: [{ id: 'one' }], deferred: {} });
  const second = fauxProvider({ provider: 'deferred-b', models: [{ id: 'two' }] });
  let firstSignal: AbortSignal | undefined;
  const firstProvider: Provider = {
    ...first.provider,
    streamSimple: (model, context, options) => {
      firstSignal = options?.signal;
      return first.provider.streamSimple(model, context, options);
    },
  };
  first.setResponses([fauxAssistantMessage('later')]);
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('deferred-a/one', 'deferred-b/two'), [
    firstProvider,
    second.provider,
  ]);
  const { message } = await request(models, { deferred: true });
  assert.equal(message.stopReason, 'deferred');
  assert.ok(message.deferred);
  assert.equal(firstSignal?.aborted, false);
  assert.equal(second.state.callCount, 0);
});

const partialCases: [string, FauxContentBlock[]][] = [
  ['text', [fauxText('partial')]],
  ['thinking', [fauxThinking('private')]],
  ['tool call', [fauxToolCall('echo', { text: 'hello' })]],
  ['signed text', [{ ...fauxText(''), textSignature: 'text-signature' }]],
  ['signed thinking', [{ ...fauxThinking(''), thinkingSignature: 'thinking-signature' }]],
  ['redacted thinking', [{ ...fauxThinking(''), redacted: true }]],
];

for (const [index, [name, content]] of partialCases.entries()) {
  test(`4. ${name} makes a later error final`, async (t) => {
    const first = fauxProvider({ provider: `partial-${index}-a`, models: [{ id: 'one' }] });
    const second = fauxProvider({ provider: `partial-${index}-b`, models: [{ id: 'two' }] });
    first.setResponses([
      fauxAssistantMessage(content, { stopReason: 'error', errorMessage: 'after output' }),
    ]);
    second.setResponses([fauxAssistantMessage('must not run')]);
    const { models } = await setup(
      t,
      settings(`partial-${index}-a/one`, `partial-${index}-b/two`),
      [first.provider, second.provider],
    );
    const { message } = await request(models);
    assert.equal(message.stopReason, 'error');
    assert.equal(message.errorMessage, 'after output');
    assert.equal(message.provider, first.provider.id);
    assert.deepEqual(message.content, content);
    assert.equal(second.state.callCount, 0);
  });
}

test('4. signed thinking at step start is meaningful without deltas', async (t) => {
  const first = fauxProvider({ provider: 'signed-start-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'signed-start-b', models: [{ id: 'two' }] });
  const thought = { ...fauxThinking(''), thinkingSignature: 'google-step-start' };
  const partial = fauxAssistantMessage([thought]);
  partial.stopReason = 'pending';
  const failure = { ...partial, stopReason: 'error' as const, errorMessage: 'after thought' };
  const firstEvents: AssistantMessageEvent[] = [
    { type: 'start', partial },
    { type: 'thinking_start', contentIndex: 0, partial },
    { type: 'error', reason: 'error', error: failure },
  ];
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('signed-start-a/one', 'signed-start-b/two'), [
    eventProvider(first, firstEvents),
    second.provider,
  ]);
  const { message, events } = await request(models);
  assert.equal(message.stopReason, 'error');
  assert.equal(message.errorMessage, 'after thought');
  assert.deepEqual(message.content, [thought]);
  assert.equal(events.at(-1), firstEvents.at(-1));
  assert.equal(second.state.callCount, 0);
});

for (const type of ['text', 'thinking'] as const) {
  test(`4. empty ${type} events are buffered and an early error falls back`, async (t) => {
    const first = fauxProvider({ provider: `empty-${type}-a`, models: [{ id: 'one' }] });
    const second = fauxProvider({ provider: `empty-${type}-b`, models: [{ id: 'two' }] });
    const firstEvents = emptyBlockEvents(type);
    second.setResponses([fauxAssistantMessage('fallback')]);
    const { models } = await setup(t, settings(`empty-${type}-a/one`, `empty-${type}-b/two`), [
      eventProvider(first, firstEvents),
      second.provider,
    ]);
    const { message, events } = await request(models);
    assert.equal(contentText(message.content), 'fallback');
    assert.equal(second.state.callCount, 1);
    assert.equal(
      events.some((event) => firstEvents.includes(event)),
      false,
    );
  });
}

test('4. abort preserves a tool call and never falls back', async (t) => {
  const first = fauxProvider({ provider: 'tool-abort-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'tool-abort-b', models: [{ id: 'two' }] });
  const partial = fauxAssistantMessage([fauxToolCall('echo', { text: 'hello' })]);
  partial.stopReason = 'pending';
  const error = { ...partial, stopReason: 'aborted' as const, errorMessage: 'stopped' };
  const firstEvents: AssistantMessageEvent[] = [
    { type: 'start', partial },
    { type: 'toolcall_start', contentIndex: 0, partial },
    { type: 'error', reason: 'aborted', error },
  ];
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('tool-abort-a/one', 'tool-abort-b/two'), [
    eventProvider(first, firstEvents),
    second.provider,
  ]);
  const { message, events } = await request(models);
  assert.equal(message.stopReason, 'aborted');
  assert.equal(message.content[0].type, 'toolCall');
  assert.equal(message.content[0].name, 'echo');
  assert.equal(
    events.some((event) => event.type === 'toolcall_start'),
    true,
  );
  assert.equal(second.state.callCount, 0);
});

test('4. overflow preserves thinking content and never falls back', async (t) => {
  const first = fauxProvider({ provider: 'think-overflow-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'think-overflow-b', models: [{ id: 'two' }] });
  let firstSignal: AbortSignal | undefined;
  first.setResponses([
    (_, options) => {
      firstSignal = options?.signal;
      return fauxAssistantMessage([fauxThinking('private')], {
        stopReason: 'error',
        errorMessage: 'prompt is too long: 200 tokens > 100 maximum',
      });
    },
  ]);
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('think-overflow-a/one', 'think-overflow-b/two'), [
    first.provider,
    second.provider,
  ]);
  const { message } = await request(models);
  assert.equal(message.stopReason, 'error');
  assert.deepEqual(message.content, [fauxThinking('private')]);
  assert.equal(second.state.callCount, 0);
  assert.equal(firstSignal?.aborted, true);
});

test('4. abort is final and never falls back', async (t) => {
  const first = fauxProvider({ provider: 'abort-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'abort-b', models: [{ id: 'two' }] });
  let firstSignal: AbortSignal | undefined;
  first.setResponses([
    (_, options) => {
      firstSignal = options?.signal;
      return fauxAssistantMessage([], { stopReason: 'aborted', errorMessage: 'stopped' });
    },
  ]);
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('abort-a/one', 'abort-b/two'), [
    first.provider,
    second.provider,
  ]);
  const { message } = await request(models);
  assert.equal(message.stopReason, 'aborted');
  assert.equal(second.state.callCount, 0);
  assert.equal(firstSignal?.aborted, true);
});

test('4. an already-aborted parent never falls back', async (t) => {
  const first = fauxProvider({ provider: 'pre-abort-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'pre-abort-b', models: [{ id: 'two' }] });
  first.setResponses([earlyError('must not fall back')]);
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('pre-abort-a/one', 'pre-abort-b/two'), [
    first.provider,
    second.provider,
  ]);
  const parent = new AbortController();
  parent.abort();
  const { message } = await request(models, { signal: parent.signal });
  assert.equal(message.stopReason, 'aborted');
  assert.equal(second.state.callCount, 0);
});

test('4. parent abort between attempts preserves the first error', async (t) => {
  const first = fauxProvider({ provider: 'between-abort-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'between-abort-b', models: [{ id: 'two' }] });
  const parent = new AbortController();
  const firstProvider: Provider = {
    ...first.provider,
    streamSimple: (model, context, options) => {
      options?.signal?.addEventListener('abort', () => parent.abort(), { once: true });
      return first.provider.streamSimple(model, context, options);
    },
  };
  first.setResponses([earlyError('first failed')]);
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('between-abort-a/one', 'between-abort-b/two'), [
    firstProvider,
    second.provider,
  ]);
  const { message } = await request(models, { signal: parent.signal });
  assert.equal(parent.signal.aborted, true);
  assert.equal(message.stopReason, 'error');
  assert.match(message.errorMessage ?? '', /first failed/);
  assert.equal(second.state.callCount, 0);
});

test('4. recognized context overflow is final and never falls back', async (t) => {
  const first = fauxProvider({ provider: 'overflow-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'overflow-b', models: [{ id: 'two' }] });
  first.setResponses([earlyError('prompt is too long: 200 tokens > 100 maximum')]);
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('overflow-a/one', 'overflow-b/two'), [
    first.provider,
    second.provider,
  ]);
  const { message } = await request(models);
  assert.equal(message.stopReason, 'error');
  assert.match(message.errorMessage ?? '', /prompt is too long/);
  assert.equal(second.state.callCount, 0);

  // A long conversation is not the member's fault, so a retry goes to the same one.
  first.setResponses([fauxAssistantMessage('shorter')]);
  assert.equal((await request(models)).message.provider, 'overflow-a');
});

test('5. cooling members go last, are not skipped, and success resets cooldown', async (t) => {
  const first = fauxProvider({ provider: 'order-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'order-b', models: [{ id: 'two' }] });
  const { models } = await setup(t, settings('order-a/one', 'order-b/two'), [
    first.provider,
    second.provider,
  ]);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  assert.deepEqual((await scriptedAttempt(models, first, second, true, false)).order, [
    'order-a',
    'order-b',
  ]);
  const cooled = await scriptedAttempt(models, first, second, false, true);
  assert.deepEqual(cooled.order, ['order-b', 'order-a']);
  assert.equal(cooled.message.provider, 'order-a');
  assert.deepEqual((await scriptedAttempt(models, first, second, true, false)).order, [
    'order-a',
    'order-b',
  ]);
});

test('5. an error after output cools the member without falling back', async (t) => {
  const first = fauxProvider({ provider: 'cool-after-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'cool-after-b', models: [{ id: 'two' }] });
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  first.setResponses([
    fauxAssistantMessage([fauxText('partial')], {
      stopReason: 'error',
      errorMessage: 'after output',
    }),
  ]);
  second.setResponses([fauxAssistantMessage('second')]);
  const { models } = await setup(t, settings('cool-after-a/one', 'cool-after-b/two'), [
    first.provider,
    second.provider,
  ]);
  const { message } = await request(models);
  assert.equal(message.stopReason, 'error');
  assert.equal(message.errorMessage, 'after output');
  assert.equal(message.provider, first.provider.id);
  const next = await request(models);
  assert.equal(next.message.provider, second.provider.id);
  assert.equal(first.state.callCount, 1, 'the cooled member goes last');
});

test('5. each failure cools the member for exactly 60 seconds', async (t) => {
  const first = fauxProvider({ provider: 'backoff-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'backoff-b', models: [{ id: 'two' }] });
  const { models } = await setup(t, settings('backoff-a/one', 'backoff-b/two'), [
    first.provider,
    second.provider,
  ]);
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual((await scriptedAttempt(models, first, second, true, false)).order, [
      'backoff-a',
      'backoff-b',
    ]);
    t.mock.timers.tick(59_999);
    assert.deepEqual((await scriptedAttempt(models, first, second, false, false)).order, [
      'backoff-b',
    ]);
    t.mock.timers.tick(1);
  }
  assert.deepEqual((await scriptedAttempt(models, first, second, false, false)).order, [
    'backoff-a',
  ]);
});

test('6. total failure names each member with its own error and tries each once', async (t) => {
  const first = fauxProvider({ provider: 'failure-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'failure-b', models: [{ id: 'two' }] });
  first.setResponses([earlyError('first broken')]);
  second.setResponses([earlyError('second broken')]);
  const { models } = await setup(
    t,
    settings('failure-a/one', 'failure-a/one', 'failure-b/two', 'failure-b/two'),
    [first.provider, second.provider],
  );
  const { message } = await request(models);
  assert.equal(message.stopReason, 'error');
  assert.match(message.errorMessage ?? '', /Combo cheap failed/);
  assert.match(message.errorMessage ?? '', /failure-a\/one: first broken/);
  assert.match(message.errorMessage ?? '', /failure-b\/two: second broken/);
  assert.equal(first.state.callCount, 1);
  assert.equal(second.state.callCount, 1);
});

for (const [label, errorMessage] of [
  ['absent', undefined],
  ['empty', ''],
] as const) {
  test(`6. ${label} failure text uses the event reason`, async (t) => {
    const first = fauxProvider({ provider: `${label}-a`, models: [{ id: 'one' }] });
    const second = fauxProvider({ provider: `${label}-b`, models: [{ id: 'two' }] });
    const failure = fauxAssistantMessage([], { stopReason: 'error' });
    if (errorMessage !== undefined) failure.errorMessage = errorMessage;
    first.setResponses([failure]);
    second.setResponses([earlyError('second broken')]);
    const { models } = await setup(t, settings(`${label}-a/one`, `${label}-b/two`), [
      first.provider,
      second.provider,
    ]);
    const { message } = await request(models);
    assert.ok(message.errorMessage?.includes(`${label}-a/one: error`));
    assert.ok(message.errorMessage?.includes(`${label}-b/two: second broken`));
  });
}

test('6. actual member identity replays into a following turn answered by another member', async (t) => {
  const first = fauxProvider({ provider: 'replay-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'replay-b', models: [{ id: 'two' }] });
  const h = streamHome(
    t,
    [first.provider, second.provider],
    settings('replay-a/one', 'replay-b/two'),
  );
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let replayed = false;
  script(first, ({ context }) => {
    const prompt = context.messages.findLast((message) => message.role === 'user');
    const text = prompt ? contentText(prompt.content) : '';
    if (text === 'first') return earlyError('first turn fails early');
    replayed ||= context.messages.some(
      (message) =>
        message.role === 'assistant' && message.provider === 'replay-b' && message.model === 'two',
    );
    return fauxAssistantMessage('first member answered second');
  });
  script(second, ({ context }) => {
    const prompt = context.messages.findLast((message) => message.role === 'user');
    return fauxAssistantMessage(
      `second member answered ${prompt ? contentText(prompt.content) : ''}`,
    );
  });
  const id = (await createSession({ model: 'combo/cheap', cwd: h.env.HOME, title: 'Combo test' }))
    .id;
  const initial = await freshAgent(loadSession(id));
  await initial.prompt('first');
  assert.equal(initial.state.messages.at(-1)?.role, 'assistant');
  const initialAnswer = initial.state.messages.at(-1);
  assert.ok(initialAnswer?.role === 'assistant');
  assert.equal(initialAnswer.provider, 'replay-b');
  t.mock.timers.tick(60_000);
  const following = await freshAgent(loadSession(id));
  await following.prompt('second');
  const followingAnswer = following.state.messages.at(-1);
  assert.ok(followingAnswer?.role === 'assistant');
  assert.equal(followingAnswer.provider, 'replay-a');
  assert.equal(replayed, true);
  const assistants = h.messages(id).filter((message) => message.role === 'assistant');
  assert.deepEqual(
    assistants.map((message) => [message.provider, message.model, contentText(message.content)]),
    [
      ['replay-b', 'two', 'second member answered first'],
      ['replay-a', 'one', 'first member answered second'],
    ],
  );
});

test('6. a fully failed combo retries all members in order before succeeding', async (t) => {
  const first = fauxProvider({ provider: 'retry-round-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'retry-round-b', models: [{ id: 'two' }] });
  const h = streamHome(t, [first.provider, second.provider], {
    ...settings('retry-round-a/one', 'retry-round-b/two'),
    retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
  });
  t.mock.method(console, 'error', () => {});
  const firstCalls = script(first, () =>
    firstCalls.length === 1 ? earlyError('first temporary') : fauxAssistantMessage('recovered'),
  );
  const secondCalls = script(second, () => earlyError('second temporary'));
  const session = await createSession({
    model: 'combo/cheap',
    cwd: h.env.HOME,
    title: 'Combo test',
  });
  const agent = await freshAgent(session);
  await agent.prompt('question');
  assert.equal(firstCalls.length, 2);
  assert.equal(secondCalls.length, 1);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(contentText(last.content), 'recovered');
});

test('6. connection aborted makes a combo with another quota failure retryable', async (t) => {
  const first = fauxProvider({ provider: 'retry-mixed-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'retry-mixed-b', models: [{ id: 'two' }] });
  const h = streamHome(t, [first.provider, second.provider], {
    ...settings('retry-mixed-a/one', 'retry-mixed-b/two'),
    retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
  });
  const warnings: string[] = [];
  t.mock.method(console, 'error', (...parts: unknown[]) => warnings.push(parts.join(' ')));
  const firstCalls = script(first, () => earlyError('connection aborted'));
  const secondCalls = script(second, () =>
    secondCalls.length === 1 ? earlyError('insufficient_quota') : fauxAssistantMessage('recovered'),
  );
  const session = await createSession({
    model: 'combo/cheap',
    cwd: h.env.HOME,
    title: 'Combo test',
  });
  const agent = await freshAgent(session);
  await agent.prompt('question');
  assert.equal(firstCalls.length, 2);
  assert.equal(secondCalls.length, 2);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(contentText(last.content), 'recovered');
  assert.ok(
    warnings.some(
      (line) =>
        line.includes('retry-mixed-a/one: connection aborted') &&
        !line.includes('insufficient_quota'),
    ),
  );
});

test('6. a quota failure before a connection aborted failure is still retried', async (t) => {
  const first = fauxProvider({ provider: 'retry-mixed-c', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'retry-mixed-d', models: [{ id: 'two' }] });
  const h = streamHome(t, [first.provider, second.provider], {
    ...settings('retry-mixed-c/one', 'retry-mixed-d/two'),
    retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
  });
  const warnings: string[] = [];
  t.mock.method(console, 'error', (...parts: unknown[]) => warnings.push(parts.join(' ')));
  const firstCalls = script(first, () =>
    firstCalls.length === 1 ? earlyError('insufficient_quota') : fauxAssistantMessage('recovered'),
  );
  const secondCalls = script(second, () => earlyError('connection aborted'));
  const session = await createSession({
    model: 'combo/cheap',
    cwd: h.env.HOME,
    title: 'Combo test',
  });
  const agent = await freshAgent(session);
  await agent.prompt('question');
  assert.equal(firstCalls.length, 2);
  assert.equal(secondCalls.length, 1);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(contentText(last.content), 'recovered');
  assert.ok(
    warnings.some(
      (line) =>
        line.includes('retry-mixed-d/two: connection aborted') &&
        !line.includes('insufficient_quota'),
    ),
  );
});

test('6. quota on every combo member is not retried and names every member', async (t) => {
  const first = fauxProvider({ provider: 'retry-quota-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'retry-quota-b', models: [{ id: 'two' }] });
  const h = streamHome(t, [first.provider, second.provider], {
    ...settings('retry-quota-a/one', 'retry-quota-b/two'),
    retry: { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 },
  });
  t.mock.method(console, 'error', () => {});
  const firstCalls = script(first, () => earlyError('insufficient_quota'));
  const secondCalls = script(second, () => earlyError('billing limit'));
  const session = await createSession({
    model: 'combo/cheap',
    cwd: h.env.HOME,
    title: 'Combo test',
  });
  const agent = await freshAgent(session);
  await agent.prompt('question');
  assert.equal(firstCalls.length, 1);
  assert.equal(secondCalls.length, 1);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /retry-quota-a\/one: insufficient_quota/);
  assert.match(last.errorMessage ?? '', /retry-quota-b\/two: billing limit/);
});

test('6. usage-only member output prevents fallback and a whole-combo retry', async (t) => {
  const first = fauxProvider({ provider: 'retry-usage-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'retry-usage-b', models: [{ id: 'two' }] });
  const failure = earlyError('first empty');
  failure.usage = { ...failure.usage, output: 1 };
  const terminal = { type: 'error', reason: 'error', error: failure } as AssistantMessageEvent;
  const eventsProvider = eventProvider(first, [terminal]);
  let firstCalls = 0;
  const firstProvider: Provider = {
    ...eventsProvider,
    streamSimple: (model, context, options) => {
      firstCalls++;
      return eventsProvider.streamSimple(model, context, options);
    },
  };
  const h = streamHome(t, [firstProvider, second.provider], {
    ...settings('retry-usage-a/one', 'retry-usage-b/two'),
    retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
  });
  t.mock.method(console, 'error', () => {});
  const secondCalls = script(second, () => earlyError('second unknown'));
  const session = await createSession({
    model: 'combo/cheap',
    cwd: h.env.HOME,
    title: 'Combo test',
  });
  const agent = await freshAgent(session);
  await agent.prompt('question');
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls.length, 0);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'error');
  assert.equal(last.errorMessage, 'first empty');
  assert.equal(last.usage.output, 1);
});

test('4. usage in a buffered partial prevents fallback and preserves events', async (t) => {
  const first = fauxProvider({ provider: 'buffered-usage-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'buffered-usage-b', models: [{ id: 'two' }] });
  const partial = fauxAssistantMessage([]);
  partial.stopReason = 'pending';
  partial.usage = { ...partial.usage, output: 1 };
  const failure = earlyError('empty terminal');
  const firstEvents: AssistantMessageEvent[] = [
    { type: 'start', partial },
    { type: 'error', reason: 'error', error: failure },
  ];
  second.setResponses([fauxAssistantMessage('must not run')]);
  const { models } = await setup(t, settings('buffered-usage-a/one', 'buffered-usage-b/two'), [
    eventProvider(first, firstEvents),
    second.provider,
  ]);
  const { message, events } = await request(models);
  assert.equal(message, failure);
  assert.deepEqual(events, firstEvents);
  assert.equal(second.state.callCount, 0);
});

for (const [index, [name, terminal]] of (
  [
    ['event reason', { type: 'error', reason: 'aborted', error: earlyError('odd gateway blip') }],
    [
      'message stop reason',
      {
        type: 'error',
        reason: 'error',
        error: fauxAssistantMessage([], {
          stopReason: 'aborted',
          errorMessage: 'odd gateway blip',
        }),
      },
    ],
  ] as const
).entries()) {
  test(`4. abort ${name} is final with inconsistent metadata`, async (t) => {
    const first = fauxProvider({ provider: `abort-metadata-${index}-a`, models: [{ id: 'one' }] });
    const second = fauxProvider({ provider: `abort-metadata-${index}-b`, models: [{ id: 'two' }] });
    second.setResponses([fauxAssistantMessage('must not run')]);
    const { models } = await setup(
      t,
      settings(`abort-metadata-${index}-a/one`, `abort-metadata-${index}-b/two`),
      [eventProvider(first, [terminal]), second.provider],
    );
    const { message, events } = await request(models);
    assert.equal(message.errorMessage, terminal.error.errorMessage);
    assert.equal(events.at(-1), terminal);
    assert.equal(second.state.callCount, 0);
  });
}

test('4. a timeout without an aborted signal is retried and makes combo try the next member', async (t) => {
  const first = fauxProvider({ provider: 'timeout-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'timeout-b', models: [{ id: 'two' }] });
  const firstCalls = script(first, () => earlyError('This operation was aborted'));
  const secondCalls = script(second, () =>
    secondCalls.length === 1
      ? earlyError('This operation was aborted')
      : fauxAssistantMessage('recovered'),
  );
  const { models } = await setup(t, settings('timeout-a/one', 'timeout-b/two'), [
    first.provider,
    second.provider,
  ]);
  const warnings = captureWarnings(t);
  const { message } = await retriedCombo(models, 1);
  assert.equal(contentText(message.content), 'recovered');
  assert.equal(firstCalls.length, 2);
  assert.equal(secondCalls.length, 2);
  assert.ok(warnings.some((line) => line.includes('This operation was aborted')));
});

test('4. a cancelled signal stops at once with the same error text', async (t) => {
  const first = fauxProvider({ provider: 'cancel-text-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'cancel-text-b', models: [{ id: 'two' }] });
  const parent = new AbortController();
  let firstCalls = 0;
  const firstProvider: Provider = {
    ...first.provider,
    streamSimple: (model, _context, options) => {
      firstCalls++;
      return generatedStream(model, options, async function* () {
        parent.abort();
        yield {
          type: 'error',
          reason: 'error',
          error: earlyError('This operation was aborted'),
        } as AssistantMessageEvent;
      });
    },
  };
  const { models } = await setup(t, settings('cancel-text-a/one', 'cancel-text-b/two'), [
    firstProvider,
    second.provider,
  ]);
  const warnings = captureWarnings(t);
  const { message } = await retriedCombo(models, 3, { signal: parent.signal });
  assert.equal(firstCalls, 1);
  assert.equal(second.state.callCount, 0);
  assert.equal(message.stopReason, 'error');
  assert.equal(message.errorMessage, 'This operation was aborted');
  assert.deepEqual(warnings, []);
});

test('7. models lists combo IDs and combo models never implicitly select a model', async (t) => {
  const h = home(t);
  h.fake();
  h.settings(settings('faux/faux-1', 'faux/faux-2'));
  assert.equal(h.ok(['models', 'combo']), 'combo/cheap\n');
  assert.match(h.ok(['models']), /^combo\/cheap$/m);
  for (const args of [['run', 'hello'], ['new']]) {
    const result = h.cli(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Select a model with --model provider\/model/);
  }
});

test('8. combo notifies the first member, a fallback, and ignores failed and repeated replies', async (t) => {
  const first = fauxProvider({ provider: 'notify-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'notify-b', models: [{ id: 'two' }] });
  const h = streamHome(t, [first.provider, second.provider], {
    ...settings('notify-a/one', 'notify-b/two'),
    retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
  });
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  let firstCalls = 0;
  script(first, () =>
    ++firstCalls === 1 || firstCalls === 4 ? fauxAssistantMessage('a') : earlyError('a down'),
  );
  let secondCalls = 0;
  script(second, () => (++secondCalls === 3 ? earlyError('b down') : fauxAssistantMessage('b')));
  const notices: Notice[] = [];
  const agent = await freshAgent(
    await createSession({ model: 'combo/cheap', cwd: h.env.HOME, title: 'Combo test' }),
    undefined,
    (notice) => notices.push(notice),
  );
  function fields(notice: Notice | undefined) {
    assert.ok(notice?.id);
    return { title: notice.title, text: notice.text, state: notice.state };
  }
  await agent.prompt('one');
  assert.deepEqual(notices.map(fields), [{ title: 'Model', text: 'notify-a/one', state: 'done' }]);
  await agent.prompt('two');
  assert.deepEqual(fields(notices.at(-1)), {
    title: 'Model',
    text: 'notify-a/one → notify-b/two',
    state: 'done',
  });
  const afterFallback = notices.length;
  await agent.prompt('three');
  assert.equal(notices.length, afterFallback);
  await agent.prompt('four');
  assert.equal(notices.length, afterFallback);
  await agent.prompt('five');
  assert.deepEqual(notices.slice(-1).map(fields), [
    { title: 'Model', text: 'notify-b/two → notify-a/one', state: 'done' },
  ]);
  assert.equal(notices.length, afterFallback + 1);
  assert.equal(new Set(notices.map((notice) => notice.id)).size, notices.length);
});

test('6. combo passes the classification and error data from the same member', async (t) => {
  const first = fauxProvider({ provider: 'field-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'field-b', models: [{ id: 'two' }] });
  const { models } = await setup(t, settings('field-a/one', 'field-b/two'), [
    statusErrorProvider(first, 500, 'first temporary'),
    statusErrorProvider(second, 400, 'second permanent'),
  ]);
  const { message } = await request(models);
  assert.equal(message.stopReason, 'error');
  assert.equal(message.provider, 'field-a');
  assert.equal(message.model, 'one');
  assert.equal(message.errorMessage, 'Combo cheap failed: field-a/one: first temporary');
  assert.equal((message as { failure?: string }).failure, 'retryable');
});

test('6. combo retries when a retryable member is followed by a permanent member', async (t) => {
  const first = fauxProvider({ provider: 'field-mixed-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'field-mixed-b', models: [{ id: 'two' }] });
  first.setResponses([fauxAssistantMessage('recovered')]);
  let firstCalls = 0;
  const firstProvider: Provider = {
    ...first.provider,
    streamSimple: (model, context, options) => {
      firstCalls++;
      if (firstCalls > 1) return first.provider.streamSimple(model, context, options);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        await options?.onResponse?.({ status: 500, headers: {} }, model);
        const failure = earlyError('first temporary');
        stream.push({ type: 'error', reason: 'error', error: failure });
        stream.end(failure);
      });
      return stream;
    },
  };
  let secondCalls = 0;
  const { models } = await setup(
    t,
    {
      ...settings('field-mixed-a/one', 'field-mixed-b/two'),
      retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
    },
    [
      firstProvider,
      statusErrorProvider(second, 400, 'second permanent', () => {
        secondCalls++;
      }),
    ],
  );
  const warnings = captureWarnings(t);
  const { message } = await retriedCombo(models, 1);
  assert.equal(contentText(message.content), 'recovered');
  assert.equal(firstCalls, 2);
  assert.equal(secondCalls, 1);
  assert.ok(warnings.some((line) => line.includes('first temporary')));
});

test('6. combo does not retry members that fail with permanent statuses', async (t) => {
  const first = fauxProvider({ provider: 'field-permanent-a', models: [{ id: 'one' }] });
  const second = fauxProvider({ provider: 'field-permanent-b', models: [{ id: 'two' }] });
  let firstCalls = 0;
  let secondCalls = 0;
  const { models } = await setup(t, settings('field-permanent-a/one', 'field-permanent-b/two'), [
    statusErrorProvider(first, 400, 'odd gateway blip', () => {
      firstCalls++;
    }),
    statusErrorProvider(second, 404, 'another odd blip', () => {
      secondCalls++;
    }),
  ]);
  captureWarnings(t);
  const { message } = await retriedCombo(models, 1);
  assert.equal(message.stopReason, 'error');
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 1);
  assert.match(message.errorMessage ?? '', /field-permanent-a\/one: odd gateway blip/);
  assert.match(message.errorMessage ?? '', /field-permanent-b\/two: another odd blip/);
});
