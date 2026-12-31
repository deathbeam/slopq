import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import { createProvider, type Model } from '@earendil-works/pi-ai';
import { streamSimple as anthropicStreamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as piMessagesStreamSimple } from '@earendil-works/pi-ai/api/pi-messages';

import { createAgent, createAgentContext, run } from '../packages/cli/src/agent.ts';
import { createRuntime } from '../packages/cli/src/extensions.ts';
import { builtins } from '../packages/cli/src/models.ts';
import { createSession, loadSession, sessionConfig } from '../packages/cli/src/session.ts';
import { localHome } from './support/home.ts';
import { usage } from './support/transcript-fixture.ts';

test('run is stateless, accepts a signal and never installs process handlers', async (t) => {
  const { env, fake } = localHome(t);
  fake();
  const { faux } = await import('./support/faux.ts');
  const { fauxAssistantMessage } = await import('@earendil-works/pi-ai');
  const runtime = await createRuntime();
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
  const model: Model<'anthropic-messages'> = {
    id: 'test-model',
    name: 'test-model',
    api: 'anthropic-messages',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 100_000,
    maxTokens: 1000,
  };
  const provider = createProvider({
    id: 'anthropic',
    name: 'anthropic',
    baseUrl: model.baseUrl,
    auth: {
      apiKey: {
        name: 'test key',
        resolve: async () => ({ auth: { apiKey: 'test-key' } }),
      },
    },
    models: [model],
    api: { stream: anthropicStreamSimple, streamSimple: anthropicStreamSimple },
  });
  t.mock.method(builtins, 'providers', () => [provider]);

  function assistant(extra: { id?: string; durationMs?: number }) {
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
    };
  }
  const user = {
    role: 'user' as const,
    requestId: 'r1',
    content: [{ type: 'text' as const, text: 'question' }],
    timestamp: 1,
  };
  async function requestBody(savedAssistant: ReturnType<typeof assistant>) {
    const session = await createSession({ model: 'anthropic/test-model', cwd: h.env.HOME });
    writeFileSync(
      h.path(session.id, 'messages.jsonl'),
      `${JSON.stringify(user)}\n${JSON.stringify(savedAssistant)}\n`,
    );
    const runtime = await createRuntime();
    const { nextRequest } = await createAgentContext(loadSession(session.id), runtime);
    const { context, model: requestModel } = await nextRequest();
    const bodies: string[] = [];
    const stream = anthropicStreamSimple(requestModel as Model<'anthropic-messages'>, context, {
      apiKey: 'test-key',
      maxRetries: 0,
      fetch: async (input, init) => {
        bodies.push(String(init?.body ?? ''));
        return new Response(
          JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'x' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    for await (const _event of stream) {
      // Drain the error response.
    }
    assert.equal(bodies.length, 1);
    return bodies[0]!;
  }

  const before = await requestBody(assistant({}));
  const after = await requestBody(assistant({ id: 'assistant-1', durationMs: 1234 }));
  assert.equal(after, before);
  assert.match(before, /"signature":"sig-123"/);
  assert.doesNotMatch(after, /durationMs|assistant-1/);
});

test('pi-messages request body drops saved ids and sender', async (t) => {
  const h = localHome(t, { packages: false });
  const model: Model<'pi-messages'> = {
    id: 'test-model',
    name: 'test-model',
    api: 'pi-messages',
    provider: 'radius',
    baseUrl: 'https://example.invalid',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 100_000,
    maxTokens: 1000,
  };
  const provider = createProvider({
    id: 'radius',
    name: 'radius',
    baseUrl: model.baseUrl,
    auth: { apiKey: { name: 'test key', resolve: async () => ({ auth: { apiKey: 'test-key' } }) } },
    models: [model],
    api: { stream: piMessagesStreamSimple, streamSimple: piMessagesStreamSimple },
  });
  t.mock.method(builtins, 'providers', () => [provider]);
  async function requestBody(extra: { id?: string; sender?: { id: string } } = {}) {
    const session = await createSession({ model: 'radius/test-model', cwd: h.env.HOME });
    const user = {
      role: 'user' as const,
      requestId: 'r1',
      ...(extra.sender === undefined ? {} : { sender: extra.sender }),
      content: [{ type: 'text' as const, text: 'question' }],
      timestamp: 1,
    };
    const assistant = {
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
    writeFileSync(
      h.path(session.id, 'messages.jsonl'),
      `${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`,
    );
    const runtime = await createRuntime();
    const { nextRequest } = await createAgentContext(loadSession(session.id), runtime);
    const { context, model: requestModel } = await nextRequest();
    const bodies: string[] = [];
    const stream = piMessagesStreamSimple(requestModel as Model<'pi-messages'>, context, {
      apiKey: 'test-key',
      maxRetries: 0,
      fetch: async (_input, init) => {
        bodies.push(String(init?.body ?? ''));
        return new Response(
          JSON.stringify({ error: { message: 'x', type: 'invalid_request_error' } }),
          {
            status: 400,
            headers: { 'content-type': 'application/json' },
          },
        );
      },
    });
    for await (const _event of stream) {
      // Drain the error response.
    }
    assert.equal(bodies.length, 1);
    return bodies[0]!;
  }
  const without = await requestBody();
  const withFields = await requestBody({
    id: 'assistant-1',
    sender: { id: 'parent-1' },
  });
  assert.doesNotMatch(withFields, /assistant-1|"sender"/);
  assert.equal(withFields, without);
});

test('a failed combo run saves no failure field', async (t) => {
  const h = localHome(t);
  h.settings({ combo: { models: { cheap: ['missing/nope'] } } });
  const runtime = await createRuntime();
  const session = await createSession(
    { model: 'combo/cheap', cwd: h.env.HOME },
    undefined,
    runtime,
  );
  const agent = await createAgent(loadSession(session.id), runtime);
  await agent.prompt('goal');
  const saved = h.messages(session.id).at(-1);
  assert.ok(saved?.role === 'assistant');
  assert.equal(saved.stopReason, 'error');
  assert.match(saved.errorMessage ?? '', /Combo cheap has no available members/);
  assert.equal('failure' in saved, false);
});
