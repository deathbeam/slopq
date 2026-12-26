import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AgentEvent } from '@earendil-works/pi-agent-core';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';

import { configDir, readSettings } from '../src/config.ts';
import { builtins } from '../src/models.ts';
import {
  attemptStream,
  type RetrySettings,
  readRetrySettings,
  streamWithRetry,
} from '../src/retry.ts';
import { createSession } from '../src/session.ts';
import { freshAgent } from './support/agent.ts';
import { localHome, until, writeAgent } from './support/home.ts';
import { earlyError, generatedStream, script } from './support/stream-fixture.ts';

function environment(t: TestContext, retry?: RetrySettings) {
  const faux = fauxProvider({
    provider: 'faux',
    models: [{ id: 'main', contextWindow: 1000, maxTokens: 2000 }],
  });
  const h = localHome(t);
  if (retry) h.settings({ retry });
  t.mock.method(builtins, 'providers', () => [faux.provider]);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected network request');
  });
  return { h, faux };
}

function captureWarnings(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...parts: unknown[]) => lines.push(parts.join(' ')));
  return lines;
}

function mockBackoff(t: TestContext, hang = false, includeZero = false) {
  const delays: number[] = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms = 0) => {
    if (!includeZero && ms < 1000) return real(callback, ms);
    delays.push(ms);
    if (!hang) return real(callback, 0);
  });
  return delays;
}

async function customRetry(
  model: Model<Api>,
  attempts: AssistantMessageEvent[][],
  settings: RetrySettings,
  options?: SimpleStreamOptions,
  onOverflow?: (message: AssistantMessage) => Promise<boolean>,
) {
  let calls = 0;
  const stream = streamWithRetry(
    model,
    options,
    (requestOptions) => {
      const events = attempts[Math.min(calls, attempts.length - 1)];
      assert.ok(events);
      calls++;
      return generatedStream(model, requestOptions, async function* () {
        yield* events;
      });
    },
    onOverflow,
    settings,
  );
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { calls, events, message: await stream.result() };
}

const noWait = { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 } as const;

test('an unknown error is retried by default with one history message and one client start', async (t) => {
  const { h, faux } = environment(t);
  const delays = mockBackoff(t);
  const warnings = captureWarnings(t);
  const calls = script(faux, () =>
    calls.length === 1 ? earlyError('odd gateway blip') : fauxAssistantMessage('answer'),
  );
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME });
  const events: AgentEvent[] = [];
  const agent = await freshAgent(session, (event) => {
    events.push(event);
  });
  await agent.prompt('goal');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(contentText(last.content), 'answer');
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [2000]);
  assert.ok(
    calls.every((call) => call.maxRetries === 0),
    'provider retries stay off',
  );
  assert.deepEqual(
    h.messages(session.id).map((message) => message.role),
    ['user', 'assistant'],
  );
  assert.equal(
    events.filter((event) => event.type === 'message_start' && event.message.role === 'assistant')
      .length,
    1,
  );
  assert.equal(
    events.filter((event) => event.type === 'message_end' && event.message.role === 'assistant')
      .length,
    1,
  );
  assert.deepEqual(warnings, ['slopq: retry attempt 1/3 in 2000ms: odd gateway blip']);
});

test('a retry after a tool step does not repeat the tool or user message', async (t) => {
  const { h, faux } = environment(t, { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 });
  captureWarnings(t);
  const marker = join(h.env.HOME, 'tool-runs');
  h.extension(
    'echo.mjs',
    `import { appendFileSync } from 'node:fs';
     export default api => api.registerTool({
       name: 'echo', label: 'Echo', description: 'Echo', parameters: { type: 'object', properties: {} },
       execute: async () => {
         appendFileSync(${JSON.stringify(marker)}, 'x');
         return { content: [{ type: 'text', text: 'result' }], details: {} };
       },
     });`,
  );
  writeAgent(h.env.HOME, 'retry', '---\ntools: [echo]\n---\nTest.');
  const calls = script(faux, (call) => {
    const attempt = calls.length;
    if (attempt === 1)
      return fauxAssistantMessage([fauxToolCall('echo', {}, { id: 'once' })], {
        stopReason: 'toolUse',
      });
    if (attempt === 2) return earlyError('odd gateway blip');
    assert.ok(
      call.context.messages.some(
        (message) => message.role === 'toolResult' && message.toolCallId === 'once',
      ),
    );
    return fauxAssistantMessage('done');
  });
  const session = await createSession({ agent: 'retry', model: 'faux/main', cwd: h.env.HOME });
  const events: AgentEvent[] = [];
  const agent = await freshAgent(session, (event) => {
    events.push(event);
  });
  await agent.prompt('goal');
  assert.equal(calls.length, 3);
  assert.equal(readFileSync(marker, 'utf8'), 'x');
  assert.equal(events.filter((event) => event.type === 'tool_execution_start').length, 1);
  assert.deepEqual(
    h.messages(session.id).map((message) => message.role),
    ['user', 'assistant', 'toolResult', 'assistant'],
  );
});

for (const [name, errorMessage] of [
  ['quota', 'insufficient_quota: billing limit'],
  ['invalid key', '401 Invalid API key'],
  ['invalid key code', 'invalid_api_key'],
  ['incorrect key', 'Incorrect API key'],
  ['unauthorized', '401 Unauthorized'],
  ['unknown model', 'model not found: faux/main'],
  ['unknown model code', 'unknown_model'],
  ['unknown provider', 'Unknown provider: missing'],
  ['missing credentials', 'Provider is not configured: faux'],
  ['empty combo', 'Combo cheap has no available members: missing/a'],
  ['explicit abort', 'This operation was aborted'],
] as const) {
  test(`${name} is not retried`, async (t) => {
    const { h, faux } = environment(t, { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 });
    captureWarnings(t);
    const calls = script(faux, () => earlyError(errorMessage));
    const session = await createSession({ model: 'faux/main', cwd: h.env.HOME });
    const agent = await freshAgent(session);
    await agent.prompt('goal');
    assert.equal(calls.length, 1);
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.errorMessage, errorMessage);
  });
}

test('missing credentials from the auth resolver are not retried', async (t) => {
  const { h, faux } = environment(t, { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 });
  captureWarnings(t);
  const auth = faux.provider.auth.apiKey;
  assert.ok(auth);
  auth.resolve = async () => undefined;
  faux.setResponses([fauxAssistantMessage('must not run')]);
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME });
  const agent = await freshAgent(session);
  await agent.prompt('goal');
  assert.equal(faux.state.callCount, 0);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /Provider is not configured: faux/);
});

for (const [name, content] of [
  ['text', [fauxText('partial')]],
  ['thinking', [fauxThinking('private')]],
  ['tool call', [fauxToolCall('echo', { text: 'partial' })]],
] as const) {
  test(`an error after partial ${name} is not retried`, async (t) => {
    const { h, faux } = environment(t, { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 });
    captureWarnings(t);
    const calls = script(faux, () =>
      fauxAssistantMessage([...content], {
        stopReason: 'error',
        errorMessage: 'odd gateway blip',
      }),
    );
    const session = await createSession({ model: 'faux/main', cwd: h.env.HOME });
    const agent = await freshAgent(session);
    await agent.prompt('goal');
    assert.equal(calls.length, 1);
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.deepEqual(last.content, content);
  });
}

test('zero disables retries', async (t) => {
  const { h, faux } = environment(t, { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 });
  captureWarnings(t);
  const calls = script(faux, () => earlyError('odd gateway blip'));
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME });
  const agent = await freshAgent(session);
  await agent.prompt('goal');
  assert.equal(calls.length, 1);
});

test('exhausted retries return the last error after exactly 1 + maxRetries requests', async (t) => {
  const { h, faux } = environment(t, {
    maxRetries: 2,
    baseDelayMs: 2000,
    maxDelayMs: 3000,
  });
  const delays = mockBackoff(t);
  const warnings = captureWarnings(t);
  const calls = script(faux, () => earlyError('odd gateway blip'));
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME });
  const agent = await freshAgent(session);
  await agent.prompt('goal');
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [2000, 3000]);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /attempt 2\/2 in 3000ms: odd gateway blip/);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'error');
  assert.equal(last.errorMessage, 'odd gateway blip');
  assert.equal(
    h
      .messages(session.id)
      .filter((message) => message.role === 'assistant' && message.stopReason === 'error').length,
    1,
  );
});

test('abort during the retry wait ends the run as aborted', async (t) => {
  const { h, faux } = environment(t, {
    maxRetries: 3,
    baseDelayMs: 2000,
    maxDelayMs: 60000,
  });
  const delays = mockBackoff(t, true);
  captureWarnings(t);
  const calls = script(faux, () => earlyError('odd gateway blip'));
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME });
  const agent = await freshAgent(session);
  t.after(() => agent.abort());
  const prompting = agent.prompt('goal');
  await until(() => delays.length === 1);
  agent.abort();
  await prompting;
  assert.equal(calls.length, 1);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'aborted');
});

test('connection aborted is retried like an unknown transport error', async (t) => {
  const { h, faux } = environment(t, noWait);
  captureWarnings(t);
  const calls = script(faux, () =>
    calls.length === 1 ? earlyError('connection aborted') : fauxAssistantMessage('recovered'),
  );
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME });
  const agent = await freshAgent(session);
  await agent.prompt('goal');
  assert.equal(calls.length, 2);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(contentText(last.content), 'recovered');
});

test('usage-only terminal output prevents a retry and preserves the error', async (t) => {
  const model = fauxProvider({ models: [{ id: 'main', contextWindow: 1000 }] }).models[0];
  const error = earlyError('odd gateway blip');
  error.usage = { ...error.usage, output: 1 };
  const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
  const delays = mockBackoff(t, false, true);
  captureWarnings(t);
  const result = await customRetry(model, [[terminal]], noWait);
  assert.equal(result.calls, 1);
  assert.equal(result.message.usage.output, 1);
  assert.equal(result.events.at(-1), terminal);
  assert.deepEqual(delays, []);
});

test('usage-only buffered partial output prevents a retry with an empty terminal', async (t) => {
  const model = fauxProvider({ models: [{ id: 'main', contextWindow: 1000 }] }).models[0];
  const partial = fauxAssistantMessage([]);
  partial.stopReason = 'pending';
  partial.usage = { ...partial.usage, output: 1 };
  const error = earlyError('odd gateway blip');
  const start = { type: 'start', partial } as AssistantMessageEvent;
  const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
  const delays = mockBackoff(t, false, true);
  captureWarnings(t);
  const result = await customRetry(model, [[start, terminal]], noWait);
  assert.equal(result.calls, 1);
  assert.equal(result.message, error);
  assert.deepEqual(result.events, [start, terminal]);
  assert.deepEqual(delays, []);
});

test('an aborted event reason blocks retry even when the message says error', async (t) => {
  const model = fauxProvider({ models: [{ id: 'main', contextWindow: 1000 }] }).models[0];
  const error = earlyError('odd gateway blip');
  const terminal = { type: 'error', reason: 'aborted', error } as AssistantMessageEvent;
  const delays = mockBackoff(t, false, true);
  captureWarnings(t);
  const result = await customRetry(model, [[terminal]], noWait);
  assert.equal(result.calls, 1);
  assert.equal(result.events.at(-1), terminal);
  assert.deepEqual(delays, []);
});

test('abort metadata blocks forced overflow retries', async () => {
  const model = fauxProvider({ models: [{ id: 'main', contextWindow: 1000 }] }).models[0];
  for (const terminal of [
    {
      type: 'error',
      reason: 'aborted',
      error: earlyError('prompt is too long: 200 tokens > 100 maximum'),
    },
    {
      type: 'error',
      reason: 'error',
      error: fauxAssistantMessage([], {
        stopReason: 'aborted',
        errorMessage: 'prompt is too long: 200 tokens > 100 maximum',
      }),
    },
  ] as AssistantMessageEvent[]) {
    let overflows = 0;
    const result = await customRetry(model, [[terminal]], noWait, undefined, async () => {
      overflows++;
      return false;
    });
    assert.equal(result.calls, 1);
    assert.equal(overflows, 0);
    assert.equal(result.events.at(-1), terminal);
  }
});

test('zero base delay stays zero beyond attempt 1024', async (t) => {
  const model = fauxProvider({ models: [{ id: 'main', contextWindow: 1000 }] }).models[0];
  const error = earlyError('odd gateway blip');
  const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
  const delays = mockBackoff(t, false, true);
  captureWarnings(t);
  const result = await customRetry(model, [[terminal]], {
    maxRetries: 1025,
    baseDelayMs: 0,
    maxDelayMs: 60000,
  });
  assert.equal(result.calls, 1026);
  assert.equal(delays.length, 1025);
  assert.ok(delays.every((delay) => delay === 0));
});

test('delay caps are applied without overflow', async (t) => {
  const model = fauxProvider({ models: [{ id: 'main', contextWindow: 1000 }] }).models[0];
  const error = earlyError('odd gateway blip');
  const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
  const delays = mockBackoff(t);
  captureWarnings(t);
  const result = await customRetry(model, [[terminal]], {
    maxRetries: 2,
    baseDelayMs: 2147483647,
    maxDelayMs: 2147483647,
  });
  assert.equal(result.calls, 3);
  assert.deepEqual(delays, [2147483647, 2147483647]);
});

test('settings reader treats only a missing file as empty and never echoes malformed contents', async (t) => {
  localHome(t);
  const path = join(configDir(), 'settings.json');
  assert.deepEqual(readSettings(), {});
  writeFileSync(path, JSON.stringify({ combo: { cheap: ['faux/faux-1'] }, future: { ok: true } }));
  assert.deepEqual(readSettings(), {
    combo: { cheap: ['faux/faux-1'] },
    future: { ok: true },
  });
  const secret = 'DO_NOT_PRINT_THIS_SETTING';
  for (const source of [`{"secret":"${secret}"`, `["${secret}"]`]) {
    writeFileSync(path, source);
    assert.throws(
      () => readSettings(),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(path));
        assert.doesNotMatch(error.message, new RegExp(secret));
        return true;
      },
    );
  }
});

test('retry settings have defaults, accept custom values and zero, and reject invalid fields', async (t) => {
  localHome(t);
  assert.deepEqual(readRetrySettings({}), {
    maxRetries: 3,
    baseDelayMs: 2000,
    maxDelayMs: 60000,
  });
  assert.deepEqual(
    readRetrySettings({ retry: { maxRetries: 5, baseDelayMs: 25, maxDelayMs: 100 } }),
    { maxRetries: 5, baseDelayMs: 25, maxDelayMs: 100 },
  );
  assert.deepEqual(readRetrySettings({ retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 } }), {
    maxRetries: 0,
    baseDelayMs: 0,
    maxDelayMs: 0,
  });
  assert.deepEqual(
    readRetrySettings({ retry: { baseDelayMs: 2147483647, maxDelayMs: 2147483647 } }),
    { maxRetries: 3, baseDelayMs: 2147483647, maxDelayMs: 2147483647 },
  );
  for (const [retry, pattern] of [
    [null, /retry must be an object/],
    [[], /retry must be an object/],
    [{ maxRetries: -1 }, /retry\.maxRetries must be a non-negative integer/],
    [{ maxRetries: 1.5 }, /retry\.maxRetries must be a non-negative integer/],
    [{ maxRetries: '3' }, /retry\.maxRetries must be a non-negative integer/],
    [
      { maxRetries: Number.MAX_SAFE_INTEGER + 1 },
      /retry\.maxRetries must be a non-negative integer/,
    ],
    [
      { baseDelayMs: -1 },
      /retry\.baseDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { baseDelayMs: 0.5 },
      /retry\.baseDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { baseDelayMs: 2147483648 },
      /retry\.baseDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { baseDelayMs: Number.NaN },
      /retry\.baseDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { maxDelayMs: Number.POSITIVE_INFINITY },
      /retry\.maxDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { maxDelayMs: 0.5 },
      /retry\.maxDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { maxDelayMs: 2147483648 },
      /retry\.maxDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { maxDelayMs: false },
      /retry\.maxDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
  ] as const) {
    assert.throws(() => readRetrySettings({ retry }), pattern);
  }
});

test('held empty events flush when a stream ends without a terminal event', async () => {
  const model = fauxProvider({ models: [{ id: 'main', contextWindow: 1000 }] }).models[0];
  const partial = fauxAssistantMessage([]);
  partial.stopReason = 'pending';
  const start = { type: 'start', partial } as AssistantMessageEvent;
  let calls = 0;
  const stream = streamWithRetry(
    model,
    undefined,
    () => {
      calls++;
      return {
        async *[Symbol.asyncIterator]() {
          yield start;
        },
      } as unknown as AssistantMessageEventStream;
    },
    undefined,
    noWait,
  );
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  assert.equal(calls, 1);
  assert.deepEqual(events, [start]);
});

test('stopping attemptStream early closes the source and drops held events', async () => {
  const partial = fauxAssistantMessage([]);
  partial.stopReason = 'pending';
  const start = { type: 'start', partial } as AssistantMessageEvent;
  const delta = {
    type: 'text_delta',
    contentIndex: 0,
    delta: 'x',
    partial,
  } as AssistantMessageEvent;
  let closed = false;
  const source = (async function* () {
    try {
      yield start;
      yield delta;
    } finally {
      closed = true;
    }
  })();
  const events: AssistantMessageEvent[] = [];
  for await (const event of attemptStream(source, 1000, undefined, () => false)) {
    events.push(event);
    if (events.length === 1) break;
  }
  assert.equal(closed, true);
  assert.deepEqual(events, [start]);
});
