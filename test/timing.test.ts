import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  createProvider,
  fauxText,
  fauxThinking,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';

import { createAgent } from '../packages/cli/src/agent.ts';
import { loadRuntime } from '../packages/cli/src/extensions.ts';
import { createSession, type StoredAssistantMessage } from '../packages/cli/src/session.ts';
import { captureWarnings, generatedStream, streamHome } from './support/stream-fixture.ts';
import { usage } from './support/transcript-fixture.ts';

type Clock = { now: number };
type Generate = () => AsyncGenerator<AssistantMessageEvent>;

function lastTiming(agent: Awaited<ReturnType<typeof createAgent>>) {
  const last = agent.state.messages.at(-1);
  return last?.role === 'assistant' ? (last as StoredAssistantMessage).timing : undefined;
}

function timingProvider(plans: ((model: Model<Api>) => Generate)[]) {
  const model: Model<Api> = {
    id: 'clock',
    name: 'clock',
    api: 'timing',
    provider: 'timing',
    baseUrl: 'http://localhost:0',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 100_000,
    maxTokens: 1000,
  };
  let call = 0;
  function streamSimple(
    requestModel: Model<Api>,
    _context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const plan = plans[call++];
    if (!plan) throw new Error('Unexpected request');
    return generatedStream(requestModel, options, plan(model));
  }
  const provider = createProvider({
    id: 'timing',
    name: 'timing',
    baseUrl: 'http://localhost:0',
    auth: { apiKey: { name: 'key', resolve: async () => ({ auth: { apiKey: 'test-key' } }) } },
    models: [model],
    api: {
      stream: streamSimple as never,
      streamSimple: streamSimple as never,
    },
  });
  return { provider, model };
}

function assistant(
  model: Model<Api>,
  content: AssistantMessage['content'],
  messageUsage: Usage,
  stopReason: AssistantMessage['stopReason'] = 'stop',
  errorMessage?: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: messageUsage,
    stopReason,
    timestamp: 1,
    ...(errorMessage === undefined ? {} : { errorMessage }),
  };
}

function startEvent(message: AssistantMessage): AssistantMessageEvent {
  return {
    type: 'start',
    partial: { ...message, content: [], usage: usage(0, 0, 0, 0), stopReason: 'pending' },
  };
}

function successResponse(
  model: Model<Api>,
  clock: Clock,
  message: AssistantMessage,
  firstAt: number,
  endAt: number,
): Generate {
  return async function* () {
    yield startEvent(message);
    clock.now = firstAt;
    yield {
      type: 'text_delta',
      contentIndex: 0,
      delta: 'x',
      partial: { ...message, usage: usage(0, 0, 0, 0) },
    };
    // Let the consumer read the first output before the stream ends.
    await new Promise((resolve) => setTimeout(resolve, 0));
    clock.now = endAt;
    yield { type: 'done', reason: 'stop', message };
  };
}

test('response timing uses first output and handles hidden reasoning, bursts and empty responses', async (t) => {
  const clock: Clock = { now: 0 };
  t.mock.method(performance, 'now', () => clock.now);
  const { provider } = timingProvider([
    (model) => {
      const normal = assistant(model, [fauxThinking('abcdef'), fauxText('answer')], {
        ...usage(10, 200, 0, 0),
        reasoning: 1,
      });
      return successResponse(model, clock, normal, 1600, 2600);
    },
    (model) => {
      const hidden = assistant(model, [fauxThinking(''), fauxText('answer')], {
        ...usage(10, 260, 0, 0),
        reasoning: 50,
      });
      return successResponse(model, clock, hidden, 3600, 5600);
    },
    (model) => {
      const burst = assistant(model, [fauxText('answer')], usage(10, 100, 0, 0));
      return successResponse(model, clock, burst, 6500, 6501);
    },
    (model) => {
      const empty = assistant(model, [], usage(10, 0, 0, 0));
      return async function* () {
        yield startEvent(empty);
        clock.now = 8500;
        yield { type: 'done', reason: 'stop', message: empty };
      };
    },
  ]);

  const h = streamHome(t, [provider]);
  const session = await createSession({ model: 'timing/clock', cwd: h.env.HOME, title: 'Timing' });
  const runtime = await loadRuntime();
  runtime.hooks.beforeModelCall.push(() => {
    clock.now += 200;
  });
  const agent = await createAgent(session, runtime);

  clock.now = 1000;
  await agent.prompt('one');
  assert.deepEqual(lastTiming(agent), { firstTokenMs: 400, generationMs: 1000 });

  clock.now = 3000;
  await agent.prompt('two');
  assert.deepEqual(lastTiming(agent), { firstTokenMs: 400, generationMs: 2400 });

  clock.now = 6000;
  await agent.prompt('three');
  assert.deepEqual(lastTiming(agent), { firstTokenMs: 300 });

  clock.now = 8000;
  await agent.prompt('four');
  assert.equal(lastTiming(agent), undefined);
});

test('retry backoff, overflow attempts and hooks do not count toward first token time', async (t) => {
  captureWarnings(t);
  const clock: Clock = { now: 0 };
  t.mock.method(performance, 'now', () => clock.now);
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms = 0) => {
    if (ms < 1000) return realSetTimeout(callback, ms);
    clock.now += ms;
    return realSetTimeout(callback, 0);
  });
  const { provider } = timingProvider([
    (model) => {
      const failed = assistant(model, [], usage(0, 0, 0, 0), 'error', 'odd gateway blip');
      return async function* () {
        yield startEvent(failed);
        clock.now = 5000;
        yield { type: 'error', reason: 'error', error: failed };
      };
    },
    (model) => {
      const overflow = assistant(model, [], usage(0, 0, 0, 0), 'error', 'prompt is too long');
      return async function* () {
        yield startEvent(overflow);
        clock.now = 9000;
        yield { type: 'error', reason: 'error', error: overflow };
      };
    },
    (model) => {
      const answer = assistant(model, [fauxText('answer')], usage(10, 100, 0, 0));
      return successResponse(model, clock, answer, 9550, 10550);
    },
  ]);

  const h = streamHome(t, [provider], {
    retry: { maxRetries: 1, baseDelayMs: 1500, maxDelayMs: 1500 },
  });
  const session = await createSession({ model: 'timing/clock', cwd: h.env.HOME, title: 'Retry' });
  const runtime = await loadRuntime();
  let hooks = 0;
  runtime.hooks.beforeModelCall.push((input) => {
    hooks++;
    clock.now += 250;
    if (input.overflow)
      return {
        ...input.context,
        messages: [
          ...input.context.messages,
          { role: 'system' as const, content: 'overflow replacement', timestamp: 1 },
        ],
      };
  });
  const agent = await createAgent(session, runtime);

  clock.now = 1000;
  await agent.prompt('retry');
  assert.equal(hooks, 2);
  assert.deepEqual(lastTiming(agent), { firstTokenMs: 300, generationMs: 1000 });
});
