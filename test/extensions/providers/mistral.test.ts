import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  type Api,
  getSupportedThinkingLevels,
  type Model,
  normalizeContext,
  type Provider,
  type StreamOptions,
} from '@earendil-works/pi-ai';

import { run } from '../../../packages/cli/src/agent.ts';
import { createRuntime } from '../../../packages/cli/src/extensions.ts';
import { createRegistry, loadCachedModels } from '../../../packages/cli/src/models.ts';
import { createSession, sessionConfig } from '../../../packages/cli/src/session.ts';
import { freshAgent } from '../../support/agent.ts';
import { localHome, runChild } from '../../support/home.ts';
import {
  cacheDirectory,
  cacheFile,
  json,
  listFreshModels,
  mistralCard,
  mockFetch as mockModelFetch,
} from '../../support/model-helpers.ts';

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

const finish = `data: ${JSON.stringify({
  id: 'c1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'm',
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
})}\n\n`;

const SSE = `${chunk({ role: 'assistant', content: '' })}${chunk({ content: 'ok' })}${finish}data: [DONE]\n\n`;

type Captured = {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

function mockFetch(t: TestContext) {
  const requests: Captured[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, headers, body });
    return new Response(SSE, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  return requests;
}

const context = normalizeContext({
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 }],
});

async function send(
  provider: Provider,
  model: Model<Api>,
  method: 'stream' | 'streamSimple',
  options: StreamOptions = {},
) {
  const result = await provider[method](model, context, {
    apiKey: 'test-key',
    ...options,
  }).result();
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  return result;
}

const metadataPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test('Mistral Vibe shapes headers and metadata on stream and streamSimple', async (t) => {
  const h = localHome(t);
  h.env.TERM_PROGRAM = 'WezTerm';
  const requests = mockFetch(t);
  const session = await createSession({ model: 'mistral/mistral-large-latest', cwd: h.env.HOME });
  const { registry } = await createRuntime();
  const provider = registry.getProvider('mistral');
  const model = registry.getModel('mistral', 'mistral-large-latest');
  assert.ok(provider && model);

  for (const method of ['stream', 'streamSimple'] as const) {
    await send(provider, model, method, {
      sessionId: session.id,
      headers: {
        accept: 'text/event-stream',
        'user-agent': 'caller-agent',
        'X-AFFINITY': 'caller-affinity',
        'X-Custom': 'kept',
        'X-Dropped': null,
      },
    });
  }

  assert.equal(requests.length, 2);
  const messageIds = new Set<string>();
  for (const request of requests) {
    assert.equal(request.url, 'https://api.mistral.ai/v1/chat/completions');
    assert.equal(request.headers['user-agent'], 'mistral-client-python/Mistral-Vibe/3.2.4');
    assert.equal(request.headers.accept, 'text/event-stream');
    assert.equal(request.headers.authorization, 'Bearer test-key');
    assert.equal(request.headers['x-custom'], 'kept');
    assert.equal(request.headers['x-dropped'], undefined);
    const metadata = request.body.metadata as Record<string, string>;
    assert.deepEqual(Object.keys(metadata).sort(), [
      'agent_entrypoint',
      'agent_version',
      'arch',
      'call_source',
      'call_type',
      'client_name',
      'client_version',
      'host_kind',
      'message_id',
      'os',
      'os_version',
      'session_id',
      'terminal_emulator',
      'version',
    ]);
    assert.deepEqual(metadata, {
      os: platform(),
      arch: arch(),
      os_version: release(),
      version: '3.2.4',
      session_id: request.headers['x-affinity'],
      message_id: metadata.message_id,
      agent_entrypoint: 'cli',
      agent_version: '3.2.4',
      client_name: 'vibe_rs',
      client_version: '3.2.4',
      terminal_emulator: 'wezterm',
      call_type: 'main_call',
      call_source: 'vibe_code',
      host_kind: 'local',
    });
    assert.notEqual(request.headers['x-affinity'], 'caller-affinity');
    assert.match(metadata.session_id, metadataPattern);
    assert.match(
      metadata.message_id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    messageIds.add(metadata.message_id);
  }
  assert.equal(messageIds.size, 2);
});

test('Mistral null headers suppress defaults on the wire while keeping other null overrides', async (t) => {
  const h = localHome(t);
  const requests = mockFetch(t);
  const session = await createSession({ model: 'mistral/mistral-large-latest', cwd: h.env.HOME });
  const { registry } = await createRuntime();
  const provider = registry.getProvider('mistral');
  const model = registry.getModel('mistral', 'mistral-large-latest');
  assert.ok(provider && model);

  await send(provider, model, 'streamSimple', {
    sessionId: session.id,
    headers: {
      accept: null,
      authorization: null,
      'X-Dropped': null,
      'X-Kept': 'value',
    },
  });

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.headers.accept, undefined);
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.headers['x-dropped'], undefined);
  assert.equal(request.headers['x-kept'], 'value');
  assert.equal(request.headers['user-agent'], 'mistral-client-python/Mistral-Vibe/3.2.4');
  assert.equal(
    request.headers['x-affinity'],
    (request.body.metadata as Record<string, string>).session_id,
  );
});

test('caller onPayload runs before metadata shaping and controls the payload', async (t) => {
  const h = localHome(t);
  const requests = mockFetch(t);
  const session = await createSession({ model: 'mistral/mistral-large-latest', cwd: h.env.HOME });
  const { registry } = await createRuntime();
  const provider = registry.getProvider('mistral');
  const model = registry.getModel('mistral', 'mistral-large-latest');
  assert.ok(provider && model);

  const seen: { hasMetadata: boolean; model: string }[] = [];
  await send(provider, model, 'streamSimple', {
    sessionId: session.id,
    onPayload: async (payload, requestModel) => {
      seen.push({
        hasMetadata: Object.hasOwn(payload as object, 'metadata'),
        model: requestModel.id,
      });
      return {
        ...(payload as Record<string, unknown>),
        marker: 'caller',
        metadata: { stale: true },
      };
    },
  });
  assert.deepEqual(seen, [{ hasMetadata: false, model: model.id }]);
  assert.equal(requests[0].body.marker, 'caller');
  const metadata = requests[0].body.metadata as Record<string, string>;
  assert.equal(metadata.call_source, 'vibe_code');
  assert.equal((metadata as Record<string, unknown>).stale, undefined);

  await send(provider, model, 'stream', {
    sessionId: session.id,
    onPayload: async (payload) => {
      (payload as Record<string, unknown>).mutated = 'yes';
      return undefined;
    },
  });
  assert.equal(requests[1].body.mutated, 'yes');
  assert.equal((requests[1].body.metadata as Record<string, string>).call_source, 'vibe_code');

  const arrayPayload = Object.assign([], { messages: [] as unknown[] });
  await send(provider, model, 'streamSimple', {
    sessionId: session.id,
    onPayload: async () => arrayPayload,
  });
  assert.deepEqual(requests[2].body, { messages: [] });
});

test('named sessions persist Mistral affinity across fresh runtimes and processes', async (t) => {
  const h = localHome(t);
  const requests = mockFetch(t);
  const session = await createSession({ model: 'mistral/mistral-large-latest', cwd: h.env.HOME });

  for (let index = 0; index < 2; index++) {
    const { registry } = await createRuntime();
    const provider = registry.getProvider('mistral');
    const model = registry.getModel('mistral', 'mistral-large-latest');
    assert.ok(provider && model);
    await send(provider, model, 'streamSimple', { sessionId: session.id });
  }
  assert.equal(requests[0].headers['x-affinity'], requests[1].headers['x-affinity']);
  const affinity = requests[0].headers['x-affinity'];
  assert.equal(affinity, (requests[0].body.metadata as Record<string, string>).session_id);
  const stored = readFileSync(
    join(h.env.XDG_STATE_HOME, `slopq/sessions/${session.id}/extension-data/mistral.json`),
    'utf8',
  );
  assert.equal(JSON.parse(stored), affinity);

  const source = import.meta.resolve('../../../packages/cli/src/extensions.ts');
  const script = `
    import { createRuntime } from ${JSON.stringify(source)};
    globalThis.fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body));
      process.stdout.write(JSON.stringify({ affinity: headers.get('x-affinity'), session: body.metadata.session_id }));
      return new Response(null, { status: 400 });
    };
    const { registry } = await createRuntime();
    const provider = registry.getProvider('mistral');
    const model = registry.getModel('mistral', 'mistral-large-latest');
    await provider.streamSimple(
      model,
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 }] },
      { apiKey: 'test-key', sessionId: ${JSON.stringify(session.id)} },
    ).result();
  `;
  for (let index = 0; index < 2; index++) {
    const output = JSON.parse((await runChild(h.env, script)).trim()) as {
      affinity: string;
      session: string;
    };
    assert.equal(output.affinity, affinity);
    assert.equal(output.session, affinity);
  }
});

test('one-off Mistral affinity is process-local and rotates in a fresh process', async (t) => {
  const h = localHome(t);
  delete h.env.TERM_PROGRAM;
  const requests = mockFetch(t);
  const { registry } = await createRuntime();
  const provider = registry.getProvider('mistral');
  const model = registry.getModel('mistral', 'mistral-large-latest');
  assert.ok(provider && model);

  await send(provider, model, 'streamSimple');
  await send(provider, model, 'stream');
  const first = requests[0].headers['x-affinity'];
  const second = requests[1].headers['x-affinity'];
  assert.match(first, metadataPattern);
  assert.equal(second, first);
  assert.equal((requests[0].body.metadata as Record<string, string>).terminal_emulator, 'unknown');
  assert.equal(
    (requests[0].body.metadata as Record<string, string>).session_id,
    requests[0].headers['x-affinity'],
  );
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);

  const source = import.meta.resolve('../../../packages/cli/src/extensions.ts');
  const output = await runChild(
    h.env,
    `
      import { createRuntime } from ${JSON.stringify(source)};
      globalThis.fetch = async (_input, init) => {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body));
        process.stdout.write(JSON.stringify({ affinity: headers.get('x-affinity'), session: body.metadata.session_id }));
        return new Response(null, { status: 400 });
      };
      const { registry } = await createRuntime();
      const provider = registry.getProvider('mistral');
      const model = registry.getModel('mistral', 'mistral-large-latest');
      await provider.streamSimple(
        model,
        { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 }] },
        { apiKey: 'test-key' },
      ).result();
    `,
  );
  const fresh = JSON.parse(output.trim()) as { affinity: string; session: string };
  assert.match(fresh.affinity, metadataPattern);
  assert.notEqual(fresh.affinity, first);
  assert.equal(fresh.session, fresh.affinity);
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
});

test('combo routing keeps provider-injected headers while shaping Mistral requests', async (t) => {
  const h = localHome(t);
  h.settings({ combo: { models: { cheap: ['mistral/mistral-large-latest'] } } });
  h.env.MISTRAL_API_KEY = 'mistral-key';
  const requests = mockFetch(t);
  const session = await createSession({ model: 'combo/cheap', cwd: h.env.HOME });
  const { registry } = await createRuntime();
  const member = registry
    .getProvider('mistral')
    ?.getModels()
    .find((model) => model.id === 'mistral-large-latest');
  assert.ok(member);
  member.headers = {
    'X-Injected': 'member-header',
    'User-Agent': 'member-agent',
    'X-Affinity': 'member-affinity',
  };
  const combo = registry.getModel('combo', 'cheap');
  assert.ok(combo);

  const result = await registry
    .streamSimple(combo, context, {
      headers: { 'x-combo': 'must-not-pass' },
      sessionId: session.id,
    })
    .result();
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.headers['x-injected'], 'member-header');
  assert.equal(request.headers['user-agent'], 'mistral-client-python/Mistral-Vibe/3.2.4');
  assert.equal(request.headers['x-combo'], undefined);
  const metadata = request.body.metadata as Record<string, string>;
  assert.equal(request.headers['x-affinity'], metadata.session_id);
  assert.notEqual(request.headers['x-affinity'], 'member-affinity');
  assert.equal(request.headers.authorization, 'Bearer mistral-key');
});

test('Mistral refresh adds only new chat models and preserves known cards offline', async (t) => {
  const h = localHome(t);
  h.env.MISTRAL_API_KEY = 'fake-mistral-secret';
  const before = createRegistry().getModel('mistral', 'mistral-large-latest');
  assert.ok(before);
  let offline = false;
  const fetchMock = mockModelFetch(t, (url, init) => {
    if (offline) throw new Error(`Unexpected offline fetch: ${url}`);
    assert.equal(url, 'https://api.mistral.ai/v1/models');
    assert.equal(init.headers.authorization, 'Bearer fake-mistral-secret');
    assert.equal(init.headers.accept, 'application/json');
    return json({
      data: [
        mistralCard('mistral-large-latest', {
          name: 'Hacked',
          max_context_length: 1,
          aliases: ['mistral-known-alias'],
        }),
        mistralCard('mistral-new-vision', {
          name: 'Mistral New Vision',
          aliases: ['mistral-new-alias', 'mistral-new-other-alias'],
          max_context_length: 262144,
          capabilities: { completion_chat: true, reasoning: true, vision: true },
        }),
        mistralCard('mistral-new-alias', { max_context_length: 1000 }),
        mistralCard('mistral-known-alias', { max_context_length: 1000 }),
        mistralCard('mistral-embed', {
          max_context_length: 8192,
          capabilities: { completion_chat: false },
        }),
        mistralCard('mistral-text', { max_context_length: 1000000 }),
        { id: 'mistral-bad', name: 'Bad', capabilities: { completion_chat: true } },
      ],
    });
  });

  const ids = await listFreshModels('mistral', { refresh: true });
  assert.equal(fetchMock.calls, 1);
  for (const id of [
    'mistral/mistral-large-latest',
    'mistral/mistral-new-vision',
    'mistral/mistral-text',
  ])
    assert.ok(ids.includes(id), id);
  for (const id of [
    'mistral/mistral-new-alias',
    'mistral/mistral-known-alias',
    'mistral/mistral-new-other-alias',
    'mistral/mistral-embed',
    'mistral/mistral-bad',
  ])
    assert.ok(!ids.includes(id), id);

  const { registry } = await createRuntime();
  await loadCachedModels(registry);
  const known = registry.getModel('mistral', 'mistral-large-latest');
  assert.ok(known);
  assert.equal(known.name, before.name);
  assert.deepEqual(known.cost, before.cost);
  const vision = registry.getModel('mistral', 'mistral-new-vision');
  assert.ok(vision);
  assert.equal(vision.name, 'Mistral New Vision');
  assert.equal(vision.api, 'mistral-conversations');
  assert.equal(vision.provider, 'mistral');
  assert.equal(vision.baseUrl, 'https://api.mistral.ai');
  assert.deepEqual(vision.input, ['text', 'image']);
  assert.deepEqual(vision.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(vision.reasoning, true);
  assert.deepEqual(vision.thinkingLevelMap, { off: 'none', low: 'low', high: 'high', max: 'max' });
  assert.equal(vision.contextWindow, 262144);
  assert.equal(vision.maxTokens, 131072);
  assert.ok(getSupportedThinkingLevels(vision).includes('max'));
  const text = registry.getModel('mistral', 'mistral-text');
  assert.ok(text);
  assert.deepEqual(text.input, ['text']);
  assert.equal(text.reasoning, false);
  assert.equal(text.thinkingLevelMap, undefined);
  assert.equal(text.maxTokens, 131072);

  const path = cacheFile(h.env, 'mistral');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    models: { id: string; provider: string; baseUrl: string; api: string }[];
  };
  assert.deepEqual(
    parsed.models.map((model) => model.id),
    ['mistral-new-vision', 'mistral-text'],
  );
  for (const model of parsed.models) {
    assert.equal(model.provider, 'mistral');
    assert.equal(model.baseUrl, 'https://api.mistral.ai');
    assert.equal(model.api, 'mistral-conversations');
  }
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(h.env.XDG_CACHE_HOME, 'slopq')).mode & 0o777, 0o700);
  assert.equal(statSync(cacheDirectory(h.env)).mode & 0o777, 0o700);
  for (const name of readdirSync(cacheDirectory(h.env))) {
    assert.ok(!name.endsWith('.tmp'));
    assert.doesNotMatch(
      readFileSync(join(cacheDirectory(h.env), name), 'utf8'),
      /fake-mistral-secret/,
    );
  }

  delete h.env.MISTRAL_API_KEY;
  offline = true;
  assert.ok((await listFreshModels('mistral')).includes('mistral/mistral-new-vision'));
  assert.equal(fetchMock.calls, 1);
  const agent = await freshAgent(await sessionConfig({ model: 'mistral/mistral-new-vision' }));
  assert.equal(agent.state.model?.id, 'mistral-new-vision');

  h.extension(
    'override.mjs',
    `import { fauxProvider, fauxAssistantMessage } from '${import.meta.resolve('@earendil-works/pi-ai')}';
    export default api => {
      const faux = fauxProvider({ provider: 'mistral', models: [{ id: 'override-model' }] });
      faux.setResponses([fauxAssistantMessage('override')]);
      api.registerProvider(faux.provider);
    };`,
  );
  assert.equal(
    await run(
      await sessionConfig({ model: 'mistral/override-model' }),
      'hello',
      await createRuntime(),
    ),
    'override',
  );
  assert.equal(fetchMock.calls, 1);
});
