import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AgentEvent } from '@earendil-works/pi-agent-core';
import {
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
  normalizeContext,
  type OAuthAuth,
  type Provider,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { streamSimple as openaiStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';

import { configDir, readSettings } from '../packages/cli/src/config.ts';
import { createRuntime } from '../packages/cli/src/extensions.ts';
import { builtins, createRegistry } from '../packages/cli/src/models.ts';
import {
  attemptStream,
  type RetrySettings,
  readRetrySettings,
  streamWithRetry,
} from '../packages/cli/src/retry.ts';
import { createSession } from '../packages/cli/src/session.ts';
import { freshAgent } from './support/agent.ts';
import { writeAuth } from './support/auth-fixture.ts';
import { localHome, until, writeAgent } from './support/home.ts';
import {
  captureWarnings,
  earlyError,
  generatedStream,
  mockBackoff,
  script,
} from './support/stream-fixture.ts';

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

function mainModel() {
  const model = fauxProvider({ models: [{ id: 'main', contextWindow: 1000 }] }).models[0];
  assert.ok(model);
  return model;
}

async function customRetry(
  attempts: AssistantMessageEvent[][],
  settings: RetrySettings = retryOnce,
  options?: SimpleStreamOptions,
  onOverflow?: (message: AssistantMessage) => Promise<boolean>,
) {
  return statusRetry(
    attempts.map((events) => ({ events })),
    settings,
    options,
    onOverflow,
  );
}

const retryOnce = { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 } as const;
const retryThree = { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 } as const;

type StatusAttempt = {
  status?: number;
  message?: string;
  failure?: 'retryable' | 'permanent';
  events?: AssistantMessageEvent[];
};

async function statusRetry(
  attempts: StatusAttempt[],
  settings: RetrySettings = retryOnce,
  options?: SimpleStreamOptions,
  onOverflow?: (message: AssistantMessage) => Promise<boolean>,
) {
  const model = mainModel();
  let calls = 0;
  const stream = streamWithRetry(
    model,
    options,
    (requestOptions) => {
      const attempt = attempts[Math.min(calls, attempts.length - 1)];
      assert.ok(attempt);
      calls++;
      return generatedStream(model, requestOptions, async function* () {
        if (attempt.status !== undefined)
          await requestOptions.onResponse?.({ status: attempt.status, headers: {} }, model);
        if (attempt.events) yield* attempt.events;
        else if (attempt.message === undefined) {
          yield { type: 'done', reason: 'stop', message: fauxAssistantMessage('ok') };
        } else {
          const error: AssistantMessage & { failure?: StatusAttempt['failure'] } = {
            ...earlyError(attempt.message),
            ...(attempt.failure ? { failure: attempt.failure } : {}),
          };
          yield { type: 'error', reason: 'error', error };
        }
      });
    },
    onOverflow,
    settings,
  );
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { calls, events, message: await stream.result() };
}

test('an unknown error is retried by default with one history message and one client start', async (t) => {
  const { h, faux } = environment(t);
  const delays = mockBackoff(t);
  const warnings = captureWarnings(t);
  const calls = script(faux, () =>
    calls.length === 1 ? earlyError('odd gateway blip') : fauxAssistantMessage('answer'),
  );
  const session = await createSession({
    model: 'faux/main',
    cwd: h.env.HOME,
    title: 'Retry test',
  });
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
  const { h, faux } = environment(t, retryOnce);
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
  const session = await createSession(
    { agent: 'retry', model: 'faux/main', cwd: h.env.HOME, title: 'Retry test' },
    undefined,
    await createRuntime(),
  );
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

test('no-response errors are not retried', async (t) => {
  captureWarnings(t);
  for (const errorMessage of [
    'Unknown provider: missing',
    'Provider is not configured: faux',
    'No API key for provider: faux',
    'No credentials for provider: faux',
  ]) {
    const result = await statusRetry([{ message: errorMessage }], retryThree);
    assert.equal(result.calls, 1, errorMessage);
    assert.equal(result.message.errorMessage, errorMessage);
  }
});

test('missing credentials from the auth resolver are not retried', async (t) => {
  const { h, faux } = environment(t, retryThree);
  captureWarnings(t);
  const auth = faux.provider.auth.apiKey;
  assert.ok(auth);
  auth.resolve = async () => undefined;
  faux.setResponses([fauxAssistantMessage('must not run')]);
  const session = await createSession({
    model: 'faux/main',
    cwd: h.env.HOME,
    title: 'Retry test',
  });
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
  ['signed text', [{ ...fauxText(''), textSignature: 'text-signature' }]],
  ['signed thinking', [{ ...fauxThinking(''), thinkingSignature: 'thinking-signature' }]],
  ['redacted-only thinking', [{ ...fauxThinking(''), redacted: true }]],
] as const) {
  test(`an error after partial ${name} is not retried`, async (t) => {
    captureWarnings(t);
    const error = fauxAssistantMessage([...content], {
      stopReason: 'error',
      errorMessage: 'odd gateway blip',
    });
    const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
    const result = await customRetry([[terminal]], retryThree);
    assert.equal(result.calls, 1);
    assert.deepEqual(result.message.content, content);
  });
}

test('zero disables retries', async (t) => {
  const { h, faux } = environment(t, { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 });
  captureWarnings(t);
  const calls = script(faux, () => earlyError('odd gateway blip'));
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME, title: 'Retry test' });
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
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME, title: 'Retry test' });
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
  const session = await createSession({ model: 'faux/main', cwd: h.env.HOME, title: 'Retry test' });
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
  captureWarnings(t);
  const result = await statusRetry([{ message: 'connection aborted' }, {}]);
  assert.equal(result.calls, 2);
  assert.equal(contentText(result.message.content), 'ok');
});

test('usage-only terminal output prevents a retry and preserves the error', async (t) => {
  const error = earlyError('odd gateway blip');
  error.usage = { ...error.usage, output: 1 };
  const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
  const delays = mockBackoff(t, false, true);
  captureWarnings(t);
  const result = await customRetry([[terminal]]);
  assert.equal(result.calls, 1);
  assert.equal(result.message.usage.output, 1);
  assert.equal(result.events.at(-1), terminal);
  assert.deepEqual(delays, []);
});

test('usage-only buffered partial output prevents a retry with an empty terminal', async (t) => {
  const partial = fauxAssistantMessage([]);
  partial.stopReason = 'pending';
  partial.usage = { ...partial.usage, output: 1 };
  const error = earlyError('odd gateway blip');
  const start = { type: 'start', partial } as AssistantMessageEvent;
  const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
  const delays = mockBackoff(t, false, true);
  captureWarnings(t);
  const result = await customRetry([[start, terminal]]);
  assert.equal(result.calls, 1);
  assert.equal(result.message, error);
  assert.deepEqual(result.events, [start, terminal]);
  assert.deepEqual(delays, []);
});

test('abort metadata blocks forced overflow retries', async () => {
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
    const result = await customRetry([[terminal]], retryOnce, undefined, async () => {
      overflows++;
      return false;
    });
    assert.equal(result.calls, 1);
    assert.equal(overflows, 0);
    assert.equal(result.events.at(-1), terminal);
  }
});

test('first tokens from a retry arrive live and the failed start is suppressed', async (t) => {
  const model = mainModel();
  captureWarnings(t);
  const error = earlyError('odd gateway blip');
  const failed = { ...error, content: [], stopReason: 'pending' } as AssistantMessage;
  const final = fauxAssistantMessage('live');
  const live = {
    ...final,
    content: [{ type: 'text', text: '' }],
    stopReason: 'pending',
  } as AssistantMessage;
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  t.after(() => gate.resolve());
  const stream = streamWithRetry(
    model,
    undefined,
    () => {
      calls++;
      return generatedStream(model, undefined, async function* () {
        if (calls === 1) {
          yield { type: 'start', partial: failed };
          yield { type: 'error', reason: 'error', error };
          return;
        }
        yield { type: 'start', partial: live };
        yield { type: 'text_delta', contentIndex: 0, delta: 'live', partial: live };
        await gate.promise;
        yield { type: 'done', reason: 'stop', message: final };
      });
    },
    undefined,
    retryOnce,
  );
  const events: AssistantMessageEvent[] = [];
  const consuming = (async () => {
    for await (const event of stream) events.push(event);
  })();
  await until(() => events.some((event) => event.type === 'text_delta'));
  assert.equal(calls, 2);
  assert.deepEqual(
    events.map((event) => event.type),
    ['start', 'text_delta'],
  );
  gate.resolve();
  await consuming;
  assert.deepEqual(
    events.map((event) => event.type),
    ['start', 'text_delta', 'done'],
  );
  assert.equal(contentText((await stream.result()).content), 'live');
});

test('zero base delay stays zero beyond attempt 1024', async (t) => {
  const error = earlyError('odd gateway blip');
  const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
  const delays = mockBackoff(t, false, true);
  captureWarnings(t);
  const result = await customRetry([[terminal]], {
    maxRetries: 1025,
    baseDelayMs: 0,
    maxDelayMs: 60000,
  });
  assert.equal(result.calls, 1026);
  assert.equal(delays.length, 1025);
  assert.ok(delays.every((delay) => delay === 0));
});

test('delay caps are applied without overflow', async (t) => {
  const error = earlyError('odd gateway blip');
  const terminal = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
  const delays = mockBackoff(t);
  captureWarnings(t);
  const result = await customRetry([[terminal]], {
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
  writeFileSync(
    path,
    JSON.stringify({ combo: { models: { cheap: ['faux/faux-1'] } }, future: { ok: true } }),
  );
  assert.deepEqual(readSettings(), {
    combo: { models: { cheap: ['faux/faux-1'] } },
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

test('empty text updates are held and dropped when a retry starts a new attempt', async (t) => {
  captureWarnings(t);
  const error = earlyError('odd gateway blip');
  const done = {
    type: 'done',
    reason: 'stop',
    message: fauxAssistantMessage('ok'),
  } as AssistantMessageEvent;
  const partial: AssistantMessage = { ...error, content: [], stopReason: 'pending' };
  function empty(kind: 'text_delta' | 'text_end'): AssistantMessageEvent {
    return kind === 'text_delta'
      ? { type: 'text_delta', contentIndex: 0, delta: '', partial }
      : { type: 'text_end', contentIndex: 0, content: '', partial };
  }
  for (const kind of ['text_delta', 'text_end'] as const) {
    const failed = { type: 'error', reason: 'error', error } as AssistantMessageEvent;
    const result = await customRetry([
      [empty(kind), failed],
      [empty(kind), done],
    ]);
    assert.equal(result.calls, 2, kind);
    assert.deepEqual(result.events, [empty(kind), done], kind);
  }
});

test('held empty events flush when a stream ends without a terminal event', async () => {
  const model = mainModel();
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
    retryOnce,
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

for (const [status, expected, first, second] of [
  [400, 'permanent', 'odd gateway blip', 'Invalid API key'],
  [408, 'retryable', 'Invalid API key', 'model not found'],
  [409, 'retryable', 'Invalid API key', 'model not found'],
  [413, 'overflow', 'odd gateway blip', 'Invalid request body'],
  [500, 'retryable', 'Invalid API key', 'model not found'],
] as const) {
  test(`status ${status} decides the same for different error text`, async (t) => {
    captureWarnings(t);
    for (const message of [first, second]) {
      let overflows = 0;
      const result = await statusRetry([{ status, message }], retryOnce, undefined, async () => {
        overflows++;
        return false;
      });
      assert.equal(overflows, expected === 'overflow' ? 1 : 0, `${status} ${message} overflow`);
      assert.equal(result.calls, expected === 'retryable' ? 2 : 1, `${status} ${message} calls`);
    }
  });
}

test('429 is retried unless pi-ai recognises a quota error', async (t) => {
  captureWarnings(t);
  for (const message of ['odd gateway blip', 'too many requests']) {
    const result = await statusRetry([{ status: 429, message }]);
    assert.equal(result.calls, 2, message);
  }
  for (const message of ['insufficient_quota', 'billing limit', 'quota exceeded']) {
    const result = await statusRetry([{ status: 429, message }]);
    assert.equal(result.calls, 1, message);
  }
  const quota = await statusRetry([{ message: 'insufficient_quota: billing limit' }]);
  assert.equal(quota.calls, 1);
  assert.equal(quota.message.errorMessage, 'insufficient_quota: billing limit');
});

test('an explicit failure field beats overflow text', async (t) => {
  captureWarnings(t);
  let overflows = 0;
  const result = await statusRetry(
    [{ message: 'prompt is too long: 200 tokens > 100 maximum', failure: 'retryable' }],
    retryOnce,
    undefined,
    async () => {
      overflows++;
      return false;
    },
  );
  assert.equal(overflows, 0);
  assert.equal(result.calls, 2);
});

test('pi-ai overflow detection runs before any status', async () => {
  let overflows = 0;
  for (const status of [400, 500]) {
    const result = await statusRetry(
      [{ status, message: 'prompt is too long: 200 tokens > 100 maximum' }],
      retryOnce,
      undefined,
      async () => {
        overflows++;
        return false;
      },
    );
    assert.equal(result.calls, 1, `status ${status}`);
  }
  assert.equal(overflows, 2);
});

test('a status from an earlier attempt never affects a later one', async (t) => {
  captureWarnings(t);
  const result = await statusRetry(
    [{ status: 429, message: 'slow down' }, { message: 'Provider is not configured: faux' }],
    retryThree,
  );
  assert.equal(result.calls, 2);
  assert.equal(result.message.errorMessage, 'Provider is not configured: faux');

  const changed = await statusRetry(
    [
      { status: 500, message: 'odd gateway blip' },
      { status: 400, message: 'odd gateway blip' },
    ],
    retryThree,
  );
  assert.equal(changed.calls, 2);
  assert.equal(changed.message.errorMessage, 'odd gateway blip');
});

test('a caller onResponse callback still sees every response', async (t) => {
  captureWarnings(t);
  const statuses: number[] = [];
  const result = await statusRetry(
    [{ status: 503, message: 'odd gateway blip' }, { status: 200 }],
    retryOnce,
    {
      onResponse: async (response) => {
        statuses.push(response.status);
      },
    },
  );
  assert.deepEqual(statuses, [503, 200]);
  assert.equal(result.calls, 2);
  assert.equal(contentText(result.message.content), 'ok');
});

test('a real pi-ai adapter reports its HTTP status to the retry decision', async (t) => {
  captureWarnings(t);
  const model: Model<'openai-completions'> = {
    id: 'test-model',
    name: 'Test',
    api: 'openai-completions',
    provider: 'openai',
    baseUrl: 'https://example.invalid/v1',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 1000,
    maxTokens: 100,
  };
  const context = normalizeContext({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 }],
  });
  function reply(status: number, message: string) {
    return new Response(JSON.stringify({ error: { message, type: 'invalid_request_error' } }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }
  async function decision(status: number, message: string) {
    let fetches = 0;
    const stream = streamWithRetry(
      model,
      {
        apiKey: 'sk-test',
        fetch: async () => {
          fetches++;
          return reply(status, message);
        },
      },
      (options) => openaiStreamSimple(model, context, options),
      undefined,
      retryOnce,
    );
    for await (const _event of stream) {
      // drain
    }
    const result = await stream.result();
    assert.equal(result.stopReason, 'error');
    return fetches;
  }
  assert.equal(await decision(400, 'odd gateway blip'), 1);
  assert.equal(await decision(503, 'model not found'), 2);
});

test('a network failure while refreshing an OAuth token is retried', async (t) => {
  const h = localHome(t);
  const warnings = captureWarnings(t);
  let refreshAttempts = 0;
  const faux = fauxProvider({ provider: 'oauth', models: [{ id: 'm' }] });
  faux.setResponses([fauxAssistantMessage('ok')]);
  const oauth: OAuthAuth = {
    name: 'Test OAuth',
    login: async () => {
      throw new Error('unused');
    },
    refresh: async (credential) => {
      refreshAttempts++;
      if (refreshAttempts === 1) throw new TypeError('fetch failed');
      return {
        ...credential,
        access: 'fresh',
        refresh: 'fresh',
        expires: Date.now() + 3_600_000,
      };
    },
    toAuth: async (credential) => ({ apiKey: credential.access }),
  };
  const provider: Provider = { ...faux.provider, auth: { oauth } };
  writeAuth(
    h.env,
    JSON.stringify({
      oauth: { type: 'oauth', access: 'old', refresh: 'old', expires: Date.now() - 1000 },
    }),
  );
  t.mock.method(builtins, 'providers', () => [provider]);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected network request');
  });
  const registry = createRegistry();
  const model = registry.getModel('oauth', 'm');
  assert.ok(model);
  const context = normalizeContext({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 }],
  });
  const stream = streamWithRetry(
    model,
    undefined,
    (options) => registry.streamSimple(model, context, options),
    undefined,
    retryOnce,
  );
  for await (const _event of stream) {
    // drain
  }
  assert.equal(refreshAttempts, 2);
  assert.equal(contentText((await stream.result()).content), 'ok');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /OAuth refresh failed for oauth/);
});
