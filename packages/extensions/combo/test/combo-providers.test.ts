import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  type AssistantMessageEvent,
  contentText,
  envApiKeyAuth,
  fauxAssistantMessage,
  fauxProvider,
  type Provider,
  type SimpleStreamOptions,
  type StreamOptions,
} from '@earendil-works/pi-ai';

import { readAuth, scriptedInteraction, writeAuth } from '../../../../test/support/auth-fixture.ts';
import { earlyError, streamHome } from '../../../../test/support/stream-fixture.ts';
import { createRuntime } from '../../../cli/src/extensions.ts';
import { loadCachedModels } from '../../../cli/src/models.ts';

const context = {
  messages: [{ role: 'user' as const, content: 'question', timestamp: Date.now() }],
};

function target(id: string, envVars: string[] = []) {
  const faux = fauxProvider({ provider: id, models: [{ id: 'm', contextWindow: 4321 }] });
  return {
    faux,
    provider: { ...faux.provider, auth: { apiKey: envApiKeyAuth('Target API key', envVars) } },
  };
}

async function runtimeHome(
  t: TestContext,
  settings: unknown,
  providers: Provider[] = [],
  credentials?: Record<string, unknown>,
) {
  const h = streamHome(t, providers, settings);
  if (credentials) writeAuth(h.env, JSON.stringify(credentials));
  const { registry: models } = await createRuntime((error) => {
    throw error;
  });
  await loadCachedModels(models);
  return { h, models };
}

async function request(
  models: Awaited<ReturnType<typeof createRuntime>>['registry'],
  provider: string,
  method: 'stream' | 'streamSimple' = 'streamSimple',
  options?: SimpleStreamOptions,
) {
  const model = models.getModel(provider, 'm');
  assert.ok(model);
  const stream =
    method === 'stream'
      ? models.stream(model, context, options as StreamOptions)
      : models.streamSimple(model, context, options);
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { message: await stream.result(), events };
}

test('a request through an alias uses the alias key and reaches the target provider', async (t) => {
  const { faux, provider } = target('direct-target', ['DIRECT_TARGET_API_KEY']);
  const seen: { apiKey?: string; provider: string }[] = [];
  function respond(
    _context: unknown,
    options?: SimpleStreamOptions,
    _state?: unknown,
    model?: { provider: string },
  ) {
    seen.push({ apiKey: options?.apiKey, provider: model?.provider ?? '' });
    return fauxAssistantMessage('direct answer');
  }
  faux.setResponses([respond, respond]);
  const { models } = await runtimeHome(
    t,
    { combo: { providers: { 'direct-work': 'direct-target' } } },
    [provider],
    {
      'direct-target': { type: 'api_key', key: 'target-key' },
      'direct-work': { type: 'api_key', key: 'work-key' },
    },
  );
  assert.equal(models.getModel('direct-work', 'm')?.provider, 'direct-work');
  for (const method of ['stream', 'streamSimple'] as const) {
    const { message } = await request(models, 'direct-work', method);
    assert.equal(contentText(message.content), 'direct answer');
    assert.equal(message.provider, 'direct-target');
    assert.equal(message.model, 'm');
  }
  assert.deepEqual(seen, [
    { apiKey: 'work-key', provider: 'direct-target' },
    { apiKey: 'work-key', provider: 'direct-target' },
  ]);
});

test('a combo falls over between keys of the same model', async (t) => {
  const { faux, provider } = target('combo-target');
  const keys: string[] = [];
  faux.setResponses([
    (_, options) => {
      keys.push(options?.apiKey ?? '');
      return earlyError('quota');
    },
    (_, options) => {
      keys.push(options?.apiKey ?? '');
      return fauxAssistantMessage('from alias');
    },
  ]);
  const { models } = await runtimeHome(
    t,
    {
      combo: {
        models: { cheap: ['combo-target/m', 'combo-work/m'] },
        providers: { 'combo-work': 'combo-target' },
      },
    },
    [provider],
    {
      'combo-target': { type: 'api_key', key: 'target-key' },
      'combo-work': { type: 'api_key', key: 'work-key' },
    },
  );
  const model = models.getModel('combo', 'cheap');
  assert.ok(model);
  const stream = models.streamSimple(model, context);
  for await (const _event of stream) {
    // drain
  }
  const message = await stream.result();
  assert.equal(contentText(message.content), 'from alias');
  assert.equal(message.provider, 'combo-target');
  assert.deepEqual(keys, ['target-key', 'work-key']);
});

test('an alias without a stored credential is unconfigured beside the target env var and login', async (t) => {
  const { provider } = target('env-target');
  const auth = envApiKeyAuth('Target API key', ['ENV_TARGET_API_KEY']);
  auth.check = async ({ credential }) => ({
    type: 'api_key',
    source: credential ? 'stored' : 'ENV_TARGET_API_KEY',
  });
  const withCheck = { ...provider, auth: { ...provider.auth, apiKey: auth } };
  const { h, models } = await runtimeHome(
    t,
    { combo: { providers: { 'env-work': 'env-target' } } },
    [withCheck],
    { 'env-target': { type: 'api_key', key: 'target-key' } },
  );
  h.env.ENV_TARGET_API_KEY = 'env-secret';
  assert.equal(await models.checkAuth('env-work'), undefined);
  assert.equal(await models.getAuth('env-work'), undefined);
  assert.deepEqual(await models.checkAuth('env-target'), { source: 'stored', type: 'api_key' });
  assert.equal((await models.getAuth('env-target'))?.auth.apiKey, 'target-key');
  const available = await models.getAvailable();
  assert.deepEqual(
    available.map((model) => `${model.provider}/${model.id}`),
    ['env-target/m'],
  );
  const model = models.getModel('env-work', 'm');
  assert.ok(model);
  const message = await models.completeSimple(model, context);
  assert.equal(message.stopReason, 'error');
  assert.match(message.errorMessage ?? '', /Provider is not configured: env-work/);
  writeAuth(
    h.env,
    JSON.stringify({
      'env-target': { type: 'api_key', key: 'target-key' },
      'env-work': { type: 'api_key' },
    }),
  );
  assert.equal(await models.getAuth('env-work'), undefined);
  writeAuth(
    h.env,
    JSON.stringify({
      'env-target': { type: 'api_key', key: 'target-key' },
      'env-work': { type: 'api_key', key: 'alias-key', env: { STORED_ENV: 'stored' } },
    }),
  );
  const resolved = await models.getAuth('env-work');
  assert.equal(resolved?.auth.apiKey, 'alias-key');
  assert.deepEqual(resolved?.env, { STORED_ENV: 'stored' });
});

test('an alias works when its target registers after the alias or is replaced', async (t) => {
  const initial = target('first-target');
  const { models } = await runtimeHome(
    t,
    {
      combo: {
        models: { cheap: ['late-work/m'] },
        providers: { 'late-work': 'late-target', 'replaced-work': 'first-target' },
      },
    },
    [initial.provider],
    {
      'late-work': { type: 'api_key', key: 'late-key' },
      'replaced-work': { type: 'api_key', key: 'replaced-key' },
    },
  );
  assert.ok(models.getProvider('late-work'));
  assert.deepEqual(models.getModels('late-work'), []);
  assert.equal(models.getModel('late-work', 'm'), undefined);
  assert.equal(models.getModel('replaced-work', 'm')?.contextWindow, 4321);

  const replacement = target('first-target');
  replacement.faux.models[0].contextWindow = 9999;
  const replacedSeen: string[] = [];
  function respondReplaced(_context: unknown, options?: SimpleStreamOptions) {
    replacedSeen.push(options?.apiKey ?? '');
    return fauxAssistantMessage('replacement answer');
  }
  replacement.faux.setResponses([respondReplaced]);
  models.setProvider(replacement.provider);
  assert.equal(models.getModel('replaced-work', 'm')?.contextWindow, 9999);
  const replaced = await request(models, 'replaced-work');
  assert.equal(contentText(replaced.message.content), 'replacement answer');
  assert.equal(replaced.message.provider, 'first-target');
  assert.deepEqual(replacedSeen, ['replaced-key']);
  assert.equal(initial.faux.state.callCount, 0);

  const { faux, provider } = target('late-target');
  const seen: string[] = [];
  function respond(_context: unknown, options?: SimpleStreamOptions) {
    seen.push(options?.apiKey ?? '');
    return fauxAssistantMessage('late answer');
  }
  faux.setResponses([respond, respond]);
  models.setProvider(provider);
  assert.equal(models.getModel('late-work', 'm')?.provider, 'late-work');
  assert.equal((await request(models, 'late-work')).message.provider, 'late-target');
  const combo = models.getModel('combo', 'cheap');
  assert.ok(combo);
  const stream = models.streamSimple(combo, context);
  for await (const _event of stream) {
    // drain
  }
  assert.equal(contentText((await stream.result()).content), 'late answer');
  assert.deepEqual(seen, ['late-key', 'late-key']);
});

test('alias login, OAuth refresh and logout use the alias credential ID', async (t) => {
  const faux = fauxProvider({ provider: 'oauth-target', models: [{ id: 'm' }] });
  const refreshes: string[] = [];
  const provider: Provider = {
    ...faux.provider,
    auth: {
      apiKey: envApiKeyAuth('Target API key', ['OAUTH_TARGET_API_KEY']),
      oauth: {
        name: 'Target OAuth',
        async login() {
          return {
            type: 'oauth',
            access: 'login-access',
            refresh: 'login-refresh',
            expires: Date.now() - 1,
          };
        },
        async refresh(credential) {
          refreshes.push(credential.refresh);
          return {
            ...credential,
            access: 'refreshed-access',
            refresh: 'refreshed-refresh',
            expires: Date.now() + 3_600_000,
          };
        },
        async toAuth(credential) {
          return { apiKey: credential.access };
        },
      },
    },
  };
  const { h, models } = await runtimeHome(
    t,
    { combo: { providers: { 'oauth-work': 'oauth-target' } } },
    [provider],
    { 'oauth-target': { type: 'api_key', key: 'target-key' } },
  );
  await models.login('oauth-work', 'api_key', scriptedInteraction(['alias-key']).interaction);
  assert.deepEqual(readAuth(h.env)['oauth-work'], { type: 'api_key', key: 'alias-key' });
  assert.deepEqual(readAuth(h.env)['oauth-target'], { type: 'api_key', key: 'target-key' });
  await models.login('oauth-work', 'oauth', scriptedInteraction().interaction);
  assert.equal(readAuth(h.env)['oauth-work']?.access, 'login-access');
  assert.equal(readAuth(h.env)['oauth-target']?.key, 'target-key');
  assert.equal((await models.getAuth('oauth-work'))?.auth.apiKey, 'refreshed-access');
  assert.deepEqual(refreshes, ['login-refresh']);
  assert.equal(readAuth(h.env)['oauth-work']?.access, 'refreshed-access');
  assert.equal(readAuth(h.env)['oauth-target']?.key, 'target-key');
  await models.logout('oauth-work');
  assert.equal(readAuth(h.env)['oauth-work'], undefined);
  assert.equal(readAuth(h.env)['oauth-target']?.key, 'target-key');
});

const invalidProviders: [string, unknown][] = [
  ['null', null],
  ['array', []],
  ['string', 'target'],
  ['empty alias', { '': 'target' }],
  ['alias with slash', { 'a/b': 'target' }],
  ['alias with at sign', { 'work@corp': 'target' }],
  ['registered alias', { registered: 'target' }],
  ['combo alias', { combo: 'target' }],
  ['empty target', { work: '' }],
  ['non-string target', { work: 7 }],
  ['alias target', { work: 'other', other: 'target' }],
  ['combo target', { work: 'combo' }],
];

for (const [label, providers] of invalidProviders) {
  test(`invalid combo.providers settings are rejected: ${label}`, async (t) => {
    const registered = fauxProvider({ provider: 'registered', models: [{ id: 'm' }] }).provider;
    streamHome(t, [registered], { combo: { providers } });
    const errors: Error[] = [];
    const { registry } = await createRuntime((error) => errors.push(error));
    assert.equal(errors.length, 1, errors.map((error) => error.message).join('\n'));
    assert.match(errors[0].message, /Invalid settings\.json combo\.providers/);
    assert.ok(registry.getProvider('combo'));
  });
}
