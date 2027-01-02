import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import {
  createProvider,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { streamSimple as anthropicStreamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as piMessagesStreamSimple } from '@earendil-works/pi-ai/api/pi-messages';

import { createAgentContext, run } from '../packages/cli/src/agent.ts';
import { loadRuntime } from '../packages/cli/src/extensions.ts';
import { builtins } from '../packages/cli/src/models.ts';
import { createSession, loadSession, sessionConfig } from '../packages/cli/src/session.ts';
import { localHome } from './support/home.ts';
import { usage } from './support/transcript-fixture.ts';

type TestApi = 'anthropic-messages' | 'pi-messages';

type StreamSimple = (
  model: never,
  context: TranscriptContext,
  options: SimpleStreamOptions,
) => AsyncIterable<unknown>;

function testProvider(
  api: TestApi,
  id: string,
  baseUrl: string,
  reasoning: boolean,
  streamSimple: StreamSimple,
) {
  const model: Model<TestApi> = {
    id: 'test-model',
    name: 'test-model',
    api,
    provider: id,
    baseUrl,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning,
    contextWindow: 100_000,
    maxTokens: 1000,
  };
  return createProvider({
    id,
    name: id,
    baseUrl,
    auth: { apiKey: { name: 'test key', resolve: async () => ({ auth: { apiKey: 'test-key' } }) } },
    models: [model as never],
    api: { stream: streamSimple as never, streamSimple: streamSimple as never },
  });
}

async function requestBody(
  h: ReturnType<typeof localHome>,
  options: {
    provider: string;
    streamSimple: StreamSimple;
    messages: object[];
    errorBody: object;
  },
) {
  const session = await createSession({
    model: `${options.provider}/test-model`,
    cwd: h.env.HOME,
  });
  writeFileSync(
    h.path(session.id, 'messages.jsonl'),
    `${options.messages.map((message) => JSON.stringify(message)).join('\n')}\n`,
  );
  const runtime = await loadRuntime();
  const { nextRequest } = await createAgentContext(loadSession(session.id), runtime);
  const { context, model: requestModel } = await nextRequest();
  const bodies: string[] = [];
  const stream = options.streamSimple(requestModel as never, context, {
    apiKey: 'test-key',
    maxRetries: 0,
    fetch: async (_input, init) => {
      bodies.push(String(init?.body ?? ''));
      return new Response(JSON.stringify(options.errorBody), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  for await (const _event of stream) {
    // Drain the error response.
  }
  assert.equal(bodies.length, 1);
  return bodies[0]!;
}

test('run is stateless, accepts a signal and never installs process handlers', async (t) => {
  const { env, fake } = localHome(t);
  fake();
  const { faux } = await import('./support/faux.ts');
  const { fauxAssistantMessage } = await import('@earendil-works/pi-ai');
  const runtime = await loadRuntime();
  assert.equal(
    (await run(await sessionConfig({ model: 'faux/faux-1' }), 'hello', runtime)).text,
    'hello',
  );
  const controller = new AbortController();
  const listeners = process.listeners('SIGINT');
  let active: AbortSignal | undefined;
  let handlers: typeof listeners | undefined;
  faux.setResponses([
    (_, options) => {
      active = options?.signal;
      handlers = process.listeners('SIGINT');
      controller.abort(new Error('cancel run'));
      return fauxAssistantMessage('discard');
    },
  ]);
  const options = { signal: controller.signal, model: 'faux/faux-1' };
  await assert.rejects(
    run(await sessionConfig(options), 'stop', runtime, options.signal),
    /cancel run/,
  );
  assert.ok(active?.aborted);
  assert.deepEqual(handlers, listeners);
  await assert.rejects(
    run(await sessionConfig(options), 'never start', runtime, options.signal),
    /cancel run/,
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('a real provider adapter sends the same request body with the new stored fields', async (t) => {
  const h = localHome(t, { packages: false });
  const provider = testProvider(
    'anthropic-messages',
    'anthropic',
    'https://api.anthropic.com',
    true,
    anthropicStreamSimple as StreamSimple,
  );
  t.mock.method(builtins, 'providers', () => [provider]);

  function assistant(extra: {
    id?: string;
    runId?: string;
    contextWindow?: number;
    durationMs?: number;
    timing?: object;
  }) {
    return {
      role: 'assistant' as const,
      id: extra.id,
      content: [
        {
          type: 'thinking' as const,
          thinking: 'private thought',
          thinkingSignature: 'sig-123',
          ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
        },
        { type: 'text' as const, text: 'answer' },
      ],
      api: 'anthropic-messages' as const,
      provider: 'anthropic',
      model: 'test-model',
      usage: usage(10, 5, 0, 0),
      stopReason: 'stop' as const,
      timestamp: 2,
      ...(extra.runId === undefined ? {} : { runId: extra.runId }),
      ...(extra.contextWindow === undefined ? {} : { contextWindow: extra.contextWindow }),
      ...(extra.timing === undefined ? {} : { timing: extra.timing }),
    };
  }
  const user = {
    role: 'user' as const,
    requestId: 'r1',
    content: [{ type: 'text' as const, text: 'question' }],
    timestamp: 1,
  };
  function body(savedAssistant: ReturnType<typeof assistant>) {
    return requestBody(h, {
      provider: 'anthropic',
      streamSimple: anthropicStreamSimple as StreamSimple,
      messages: [user, savedAssistant],
      errorBody: {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'x' },
      },
    });
  }

  const before = await body(assistant({}));
  const after = await body(
    assistant({
      id: 'assistant-1',
      runId: 'run-1',
      contextWindow: 100000,
      durationMs: 1234,
      timing: { firstTokenMs: 123 },
    }),
  );
  assert.equal(after, before);
  assert.match(before, /"signature":"sig-123"/);
  assert.doesNotMatch(after, /durationMs|assistant-1|run-1|contextWindow|timing/);
});

test('pi-messages request body drops saved ids and sender', async (t) => {
  const h = localHome(t, { packages: false });
  const provider = testProvider(
    'pi-messages',
    'radius',
    'https://example.invalid',
    false,
    piMessagesStreamSimple as StreamSimple,
  );
  t.mock.method(builtins, 'providers', () => [provider]);
  function assistant(extra: { id?: string } = {}) {
    return {
      role: 'assistant' as const,
      ...(extra.id === undefined ? {} : { id: extra.id }),
      content: [
        { type: 'thinking' as const, thinking: 'private thought', thinkingSignature: 'sig-123' },
        { type: 'text' as const, text: 'answer' },
      ],
      api: 'pi-messages' as const,
      provider: 'radius',
      model: 'test-model',
      usage: usage(10, 5, 0, 0),
      stopReason: 'stop' as const,
      timestamp: 2,
    };
  }
  function body(extra: { id?: string; sender?: { id: string } } = {}) {
    const user = {
      role: 'user',
      requestId: 'r1',
      ...(extra.sender === undefined ? {} : { sender: extra.sender }),
      content: [{ type: 'text' as const, text: 'question' }],
      timestamp: 1,
    };
    return requestBody(h, {
      provider: 'radius',
      streamSimple: piMessagesStreamSimple as StreamSimple,
      messages: [user, assistant(extra)],
      errorBody: { error: { message: 'x', type: 'invalid_request_error' } },
    });
  }
  const without = await body();
  const withFields = await body({ id: 'assistant-1', sender: { id: 'parent-1' } });
  assert.doesNotMatch(withFields, /assistant-1|"sender"/);
  assert.equal(withFields, without);
});
