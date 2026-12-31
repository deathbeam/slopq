import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createProvider, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';

import { run } from '../packages/cli/src/agent.ts';
import { cacheDir, stateDir } from '../packages/cli/src/config.ts';
import { createRuntime } from '../packages/cli/src/extensions.ts';
import {
  builtins,
  createRegistry,
  FileCredentialStore,
  FileModelsStore,
  listModels,
  loadCachedModels,
} from '../packages/cli/src/models.ts';
import { sessionConfig } from '../packages/cli/src/session.ts';
import { freshAgent } from './support/agent.ts';
import { barrierScript, home, localHome, noFetch, runChild, until } from './support/home.ts';
import {
  cacheDirectory,
  cacheFile,
  cachedModel,
  json,
  listFreshModels,
  mistralCard,
  mockFetch,
} from './support/model-helpers.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

test('offline JS and CLI listing needs no credentials, network or cache writes', async (t) => {
  const h = localHome(t);
  const fetchMock = mockFetch(t, (url) => {
    throw new Error(`Unexpected fetch: ${url}`);
  });
  const all = await listFreshModels();
  assert.ok(all.length > 0);
  assert.deepEqual(all, [...all].sort());
  for (const id of [
    'mistral/mistral-large-latest',
    'anthropic/claude-sonnet-4-6',
    'opencode-go/deepseek-v4.1-flash',
  ])
    assert.ok(all.includes(id), id);
  const mistral = await listFreshModels('mistral');
  assert.deepEqual(
    mistral,
    all.filter((id) => id.startsWith('mistral/')),
  );
  await assert.rejects(listFreshModels('missing-provider'), /Unknown provider: missing-provider/);
  await assert.rejects(
    listFreshModels('mistral', { refresh: true }),
    /No credentials configured for mistral/,
  );
  await assert.rejects(
    listFreshModels('anthropic', { refresh: true }),
    /No credentials configured for anthropic/,
  );
  const refresh = h.cli(['models', 'mistral', '--refresh']);
  assert.equal(refresh.status, 1);
  assert.equal(refresh.stdout, '');
  assert.match(refresh.stderr, /No credentials configured for mistral/);
  assert.equal(fetchMock.calls, 0);
  assert.equal(existsSync(cacheDir()), false);
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);

  h.preload(noFetch);
  const cli = h.cli(['models', 'mistral']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stderr, '');
  assert.equal(cli.stdout, `${mistral.join('\n')}\n`);
  delete h.env.NODE_OPTIONS;

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(listFreshModels('mistral', { signal: aborted.signal }), /abort/i);
});

test('refreshing all providers skips unconfigured catalogs', async (t) => {
  localHome(t);
  const providers = builtins.providers;
  t.mock.method(builtins, 'providers', () =>
    providers().filter((provider) => provider.id === 'mistral'),
  );
  const fetchMock = mockFetch(t, (url) => {
    throw new Error(`Unexpected fetch: ${url}`);
  });
  const ids = await listFreshModels(undefined, { refresh: true });
  assert.ok(ids.length > 0);
  assert.ok(ids.every((id) => id.startsWith('mistral/')));
  assert.equal(fetchMock.calls, 0);
});

test('CLI models --refresh selects one catalog and reuses its cache offline', async (t) => {
  const h = home(t);
  const log = join(h.env.HOME, 'fetch-log');
  h.preload(
    `import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (url, init) => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: String(url), auth: init?.headers?.Authorization }) + '\\n');
      if (String(url) !== 'https://api.mistral.ai/v1/models') throw new Error('unexpected fetch ' + String(url));
      return new Response(JSON.stringify({ data: [{ id: 'cli-new', name: 'CLI New', max_context_length: 128000, capabilities: { completion_chat: true } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };`,
  );
  h.env.MISTRAL_API_KEY = 'cli-mistral-secret';
  assert.match(h.ok(['models', 'mistral']), /^mistral\/mistral-large-latest$/m);
  assert.equal(existsSync(log), false);
  assert.match(h.ok(['models', 'mistral', '--refresh']), /^mistral\/cli-new$/m);
  assert.deepEqual(
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    [{ url: 'https://api.mistral.ai/v1/models', auth: 'Bearer cli-mistral-secret' }],
  );
  assert.ok(existsSync(cacheFile(h.env, 'mistral')));
  rmSync(log);
  assert.match(h.ok(['models', 'mistral']), /^mistral\/cli-new$/m);
  assert.equal(existsSync(log), false);
});

test('failures, aborts and corrupt caches preserve last good state', async (t) => {
  const h = localHome(t);
  h.env.MISTRAL_API_KEY = 'fake-mistral-secret';
  mkdirSync(cacheDir(), { recursive: true, mode: 0o755 });
  chmodSync(cacheDir(), 0o755);
  let mode: 'one' | 'two' | 'fail' | 'hang' = 'one';
  let started: (() => void) | undefined;
  const fetchMock = mockFetch(t, (url, init) => {
    assert.equal(url, 'https://api.mistral.ai/v1/models');
    if (mode === 'fail') return new Response('boom', { status: 500 });
    if (mode === 'hang') {
      started?.();
      return new Promise<Response>((_, reject) => {
        const signal = init.signal;
        if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      });
    }
    const id = mode === 'one' ? 'mistral-good-one' : 'mistral-good-two';
    return json({ data: [mistralCard(id)] });
  });

  await listFreshModels('mistral', { refresh: true });
  const path = cacheFile(h.env, 'mistral');
  const good = readFileSync(path, 'utf8');
  assert.equal(statSync(cacheDir()).mode & 0o777, 0o755);
  assert.equal(statSync(cacheDirectory(h.env)).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  mode = 'fail';
  await assert.rejects(
    listFreshModels('mistral', { refresh: true }),
    /Mistral model list failed: HTTP 500/,
  );
  assert.equal(readFileSync(path, 'utf8'), good);
  assert.ok((await listFreshModels('mistral')).includes('mistral/mistral-good-one'));
  const callsAfterFailure = fetchMock.calls;

  mode = 'hang';
  const release = new Promise<void>((resolve) => {
    started = resolve;
  });
  const controller = new AbortController();
  const pending = listFreshModels('mistral', { refresh: true, signal: controller.signal });
  await release;
  controller.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal(readFileSync(path, 'utf8'), good);
  assert.ok((await listFreshModels('mistral')).includes('mistral/mistral-good-one'));
  assert.equal(fetchMock.calls, callsAfterFailure + 1);

  writeFileSync(path, '{not json', { mode: 0o600 });
  const recovered = await listFreshModels('mistral');
  assert.ok(recovered.includes('mistral/mistral-large-latest'));
  assert.ok(!recovered.includes('mistral/mistral-good-one'));
  mode = 'two';
  assert.ok(
    (await listFreshModels('mistral', { refresh: true })).includes('mistral/mistral-good-two'),
  );

  assert.ok(readdirSync(cacheDirectory(h.env)).every((name) => !name.endsWith('.tmp')));
});

test('concurrent explicit refreshes leave one complete cache file', async (t) => {
  const h = home(t);
  const ready = join(h.env.HOME, 'ready');
  const counter = join(h.env.HOME, 'fetch-count');
  const url = import.meta.resolve('../packages/cli/src/index.ts');
  function script(index: number) {
    return `
    import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    ${barrierScript(index, 2, ready)}
    globalThis.fetch = async (url, init) => {
      if (String(url) !== 'https://api.mistral.ai/v1/models') throw new Error('unexpected fetch ' + String(url));
      if (init?.headers?.Authorization !== 'Bearer fake-mistral-secret') throw new Error('bad authorization');
      appendFileSync(${JSON.stringify(counter)}, process.pid + '\\n');
      // Hold each fetch open so both cache writes overlap.
      await sleep(50);
      return new Response(JSON.stringify({ data: [{ id: 'mistral-concurrent', name: 'Concurrent', max_context_length: 128000, capabilities: { completion_chat: true } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const { slopq } = await import(${JSON.stringify(url)});
    const ids = await slopq.models('mistral', { refresh: true });
    process.stdout.write(ids.join('\\n'));
  `;
  }
  const env = { ...h.env, MISTRAL_API_KEY: 'fake-mistral-secret' };
  const outputs = await Promise.all([0, 1].map((index) => runChild(env, script(index))));
  for (const output of outputs) assert.match(output, /^mistral\/mistral-concurrent$/m);
  assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 2);
  assert.match(readFileSync(cacheFile(h.env, 'mistral'), 'utf8'), /"mistral-concurrent"/);
  assert.match(h.cli(['models', 'mistral']).stdout, /^mistral\/mistral-concurrent$/m);
  assert.ok(readdirSync(cacheDirectory(h.env)).every((name) => !name.endsWith('.tmp')));
});

test('agent startup ignores bad caches and credentials per provider', async (t) => {
  const h = localHome(t);
  const fetchMock = mockFetch(t, (url) => {
    throw new Error(`Unexpected fetch: ${url}`);
  });
  mkdirSync(cacheDirectory(h.env), { recursive: true });
  const mistralPath = cacheFile(h.env, 'mistral');
  writeFileSync(mistralPath, '{bad json');
  writeFileSync(
    cacheFile(h.env, 'inferhub'),
    JSON.stringify({
      models: [
        cachedModel(
          'inferhub',
          'cached-inferhub',
          'openai-completions',
          'https://api.inferhub.dev/v1',
        ),
      ],
      checkedAt: 1,
    }),
  );
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(join(stateDir(), 'auth.json'), '{bad auth', { mode: 0o600 });
  async function config() {
    return await sessionConfig({ model: 'mistral/mistral-large-latest' });
  }
  assert.equal((await freshAgent(await config())).state.model?.id, 'mistral-large-latest');

  const { registry } = await createRuntime();
  await loadCachedModels(registry);
  assert.ok(registry.getModel('mistral', 'mistral-large-latest'));
  assert.ok(registry.getModel('inferhub', 'cached-inferhub'));
  rmSync(mistralPath);
  writeFileSync(mistralPath, '{}', { mode: 0o600 });
  chmodSync(mistralPath, 0);
  assert.equal((await freshAgent(await config())).state.model?.id, 'mistral-large-latest');
  chmodSync(mistralPath, 0o600);
  assert.equal(fetchMock.calls, 0);
});

test('HTTP errors never echo response bodies or keys to errors, CLI or cache', async (t) => {
  const h = localHome(t);
  const key = 'fake-mistral-secret';
  h.env.MISTRAL_API_KEY = key;
  mockFetch(t, () => new Response(`401 body echoes ${key}`, { status: 401 }));
  await assert.rejects(listFreshModels('mistral', { refresh: true }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Mistral model list failed: HTTP 401/);
    assert.doesNotMatch(error.message, new RegExp(key));
    assert.doesNotMatch(error.message, /401 body echoes/);
    return true;
  });
  h.preload(
    `globalThis.fetch = async () => new Response(${JSON.stringify(`401 body echoes ${key}`)}, { status: 401 });`,
  );
  const result = h.cli(['models', 'mistral', '--refresh']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Mistral model list failed: HTTP 401/);
  assert.doesNotMatch(result.stderr, new RegExp(key));
  assert.doesNotMatch(result.stderr, /401 body echoes/);
  assert.equal(existsSync(cacheFile(h.env, 'mistral')), false);
});

test('restore drops cached copies of built-in model cards', async (t) => {
  localHome(t);
  const before = createRegistry().getModel('mistral', 'mistral-large-latest');
  assert.ok(before);
  const builtInCopy = {
    ...cachedModel('mistral', before.id, 'mistral-conversations', 'https://api.mistral.ai'),
    name: 'Cached replacement',
    cost: { input: 999, output: 999, cacheRead: 999, cacheWrite: 999 },
  };
  const dynamic = cachedModel(
    'mistral',
    'mistral-cached-dynamic',
    'mistral-conversations',
    'https://api.mistral.ai',
  );
  await new FileModelsStore().write('mistral', {
    models: [builtInCopy, dynamic],
    checkedAt: 1,
  });
  const { registry } = await createRuntime();
  await loadCachedModels(registry);
  const preserved = registry.getModel('mistral', before.id);
  assert.ok(preserved);
  assert.equal(preserved.name, before.name);
  assert.deepEqual(preserved.cost, before.cost);
  assert.equal(registry.getModel('mistral', dynamic.id)?.name, dynamic.id);
});

test('a package catalog extension overrides a provider and CLI IDs are safe', async (t) => {
  const h = localHome(t);
  const fetchMock = mockFetch(t, (url) => {
    throw new Error(`Unexpected fetch: ${url}`);
  });
  const id = 'user-\x1b[31m\x07override';
  h.extension(
    'zz-mistral.mjs',
    `import { fauxProvider } from '${import.meta.resolve('@earendil-works/pi-ai')}';
    export default api => {
      const faux = fauxProvider({ provider: 'mistral', models: [{ id: ${JSON.stringify(id)} }] });
      api.registerProvider(faux.provider);
    };`,
  );
  assert.deepEqual(await listFreshModels('mistral'), [`mistral/${id}`]);
  h.preload(noFetch);
  assert.equal(h.ok(['models', 'mistral']), 'mistral/user-override\n');
  assert.equal(fetchMock.calls, 0);
  assert.equal(existsSync(cacheDir()), false);
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
});

test('the generic store restores pi-ai dynamic model types', async (t) => {
  const h = localHome(t);
  const fetchMock = mockFetch(t, (url) => {
    throw new Error(`Unexpected fetch: ${url}`);
  });
  const provider = createRegistry().getProvider('radius');
  assert.ok(provider);
  const available = provider.getAllModels?.() ?? provider.getModels();
  const selected = ['chat', 'image', 'classifier']
    .map((type) => available.find((model) => (model.type ?? 'chat') === type))
    .filter((model) => model !== undefined);
  assert.equal(selected.length, 3);
  mkdirSync(cacheDirectory(h.env), { recursive: true });
  const path = cacheFile(h.env, 'radius');
  writeFileSync(path, JSON.stringify({ models: selected, checkedAt: 1 }));
  const registry = createRegistry();
  await loadCachedModels(registry);
  const restored = registry.getProvider('radius')?.getAllModels?.() ?? [];
  for (const model of selected) {
    assert.ok(
      restored.some(
        (entry) => entry.id === model.id && (entry.type ?? 'chat') === (model.type ?? 'chat'),
      ),
      model.id,
    );
  }
  assert.equal(fetchMock.calls, 0);
});

test('provider API capabilities and default model id survive registry wrapping', async (t) => {
  localHome(t);
  const base = fauxProvider({ provider: 'meta', models: [{ id: 'm' }] }).provider;
  const provider = {
    ...base,
    chatApis: ['openai-completions'],
    imageApis: ['pi-image'],
    classifierApis: ['pi-decision'],
    defaultId: 'm',
    getDefaultModelId() {
      return this.defaultId;
    },
  };
  const registry = createRegistry();
  registry.setProvider(provider);
  const wrapped = registry.getProvider('meta');
  assert.deepEqual(wrapped?.chatApis, ['openai-completions']);
  assert.deepEqual(wrapped?.imageApis, ['pi-image']);
  assert.deepEqual(wrapped?.classifierApis, ['pi-decision']);
  assert.equal(wrapped?.getDefaultModelId?.(), 'm');
});

test('file store encodes provider names and ignores missing or malformed caches', async (t) => {
  const h = localHome(t);
  const store = new FileModelsStore();
  const provider = 'fake/provider';
  assert.equal(await store.read(provider), undefined);
  await store.write(provider, { models: [] });
  const path = join(cacheDirectory(h.env), `${encodeURIComponent(provider)}.json`);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(await store.read(provider), { models: [] });
  writeFileSync(path, '{bad json');
  assert.equal(await store.read(provider), undefined);
});

test('refresh rotates an expired OAuth token before fetching the catalog', async (t) => {
  localHome(t);
  const base = fauxProvider({ provider: 'fake-oauth', models: [{ id: 'old' }] }).provider;
  const card = base.getModels()[0];
  let used: string | undefined;
  const provider = createProvider({
    id: 'fake-oauth',
    name: 'Fake OAuth',
    auth: {
      oauth: {
        name: 'Fake OAuth',
        login: async () => ({ type: 'oauth', access: 'a', refresh: 'r', expires: 0 }),
        refresh: async (credential) => ({
          ...credential,
          access: 'rotated-access',
          refresh: 'rotated-refresh',
          expires: Date.now() + 3_600_000,
        }),
        toAuth: async (credential) => ({ apiKey: credential.access }),
      },
    },
    models: [card],
    api: { stream: base.stream, streamSimple: base.streamSimple },
    fetchModels: async ({ credential }) => {
      used = credential?.type === 'oauth' ? credential.access : undefined;
      return [{ ...card, id: 'new' }];
    },
  });
  t.mock.method(builtins, 'providers', () => [provider]);
  await new FileCredentialStore().modify('fake-oauth', async () => ({
    type: 'oauth',
    access: 'expired-access',
    refresh: 'expired-refresh',
    expires: 1,
  }));
  const ids = await listFreshModels('fake-oauth', { refresh: true });
  assert.deepEqual(ids, ['fake-oauth/new', 'fake-oauth/old']);
  assert.equal(used, 'rotated-access');
  const stored = await new FileCredentialStore().read('fake-oauth');
  assert.equal(stored?.type === 'oauth' && stored.refresh, 'rotated-refresh');
});

async function savedCatalog(t: TestContext) {
  localHome(t);
  const faux = fauxProvider({ provider: 'saved', models: [{ id: 'old' }, { id: 'new' }] });
  faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')]);
  const [old] = faux.models;
  await new FileModelsStore().write('saved', { models: [old], checkedAt: 1 });
  let started = false;
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.mock.method(builtins, 'providers', () => [
    createProvider({
      id: 'saved',
      auth: faux.provider.auth,
      models: [],
      api: { stream: faux.provider.stream, streamSimple: faux.provider.streamSimple },
      fetchModels: async () => {
        started = true;
        await released;
        return faux.models;
      },
    }),
  ]);
  return { runtime: await createRuntime(), fetching: () => started, release };
}

test('parallel runs both find a model known only from the saved catalog', async (t) => {
  const { runtime } = await savedCatalog(t);
  const config = await sessionConfig({ model: 'saved/old' });
  const answers = await Promise.all([run(config, 'a', runtime), run(config, 'b', runtime)]);
  assert.deepEqual(answers.map((answer) => answer.text).sort(), ['one', 'two']);
});

test('a run started during a forced refresh does not cancel it', async (t) => {
  const { runtime, fetching, release } = await savedCatalog(t);
  const refresh = listModels(runtime.registry, 'saved', { refresh: true });
  await until(fetching);
  const answer = run(await sessionConfig({ model: 'saved/old' }), 'a', runtime);
  release();
  assert.deepEqual(await refresh, ['saved/new', 'saved/old']);
  assert.equal((await answer).text, 'one');
  const saved = await new FileModelsStore().read('saved');
  assert.deepEqual(saved?.models.map(({ id }) => id).sort(), ['new', 'old']);
});

test('native class providers support offline refresh and cross-provider request hooks', async (t) => {
  const { extension, fake, ok } = home(t);
  fake();
  extension(
    'second.mjs',
    `import { fauxProvider, fauxAssistantMessage } from '${pi}';
    export default async api => {
      const second = fauxProvider({provider:'second', models:[{id:'hidden'}, {id:'faux-1'}]});
      second.setResponses([fauxAssistantMessage('second')]);
      class Provider {
        #source = second.provider;
        #models = [];
        get id() { return this.#source.id; }
        get name() { return this.#source.name; }
        get auth() { return this.#source.auth; }
        async refreshModels({publish}) {
          await publish({update: () => { this.#models = this.#source.getModels(); }});
        }
        getModels() { return this.#models; }
        filterModels() { return this.#models.slice(1); }
        stream(...args) { return this.#source.stream(...args); }
        streamSimple(...args) { return this.#source.streamSimple(...args); }
      }
      api.registerProvider(new Provider());
      api.on('prepareRequest', async () => {
        const { errors } = await api.registry.refresh({providers:['second'], allowNetwork:false});
        if (errors.size) throw errors.get('second');
        const [model] = await api.registry.getAvailable('second');
        if (model?.id !== 'faux-1') throw Error('missing refreshed or filtered model');
        return {model};
      });
    }`,
  );
  assert.equal(ok(['run', 'test', '--model', 'faux/faux-1']), 'second\n');
});

test('refreshed provider catalog and filter methods are resolved and checked live', async (t) => {
  const { extension, fake, ok } = home(t);
  fake();
  extension(
    'live.mjs',
    `import assert from 'node:assert/strict';
    import { fauxProvider } from '${pi}';
    export default api => {
      const { registry } = api;
      const old = fauxProvider({ provider: 'live', models: [{ id: 'old' }] });
      const fresh = fauxProvider({ provider: 'live', models: [{ id: 'new' }] });
      const wrong = fauxProvider({ provider: 'wrong', models: [{ id: 'bad' }] });
      class Provider {
        get id() { return 'live'; }
        get name() { return 'Live'; }
        get auth() { return old.provider.auth; }
        getModels() { return old.provider.getModels(); }
        filterModels() { return old.provider.getModels(); }
        stream(...args) { return old.provider.stream(...args); }
        streamSimple(...args) { return old.provider.streamSimple(...args); }
        async refreshModels({ publish }) {
          await publish({ update: () => {
            this.getModels = () => fresh.provider.getModels();
            this.filterModels = () => fresh.provider.getModels();
          }});
        }
      }
      const provider = new Provider();
      api.registerProvider(provider);
      api.on('prepareRequest', async () => {
      await registry.refresh({ providers: ['live'], allowNetwork: false });
      assert.equal(registry.getModel('live', 'new')?.id, 'new');
      assert.equal(registry.getModel('live', 'old'), undefined);
      const [available] = await registry.getAvailable('live');
      assert.equal(available?.id, 'new');
      provider.getModels = () => wrong.provider.getModels();
      assert.throws(() => registry.getModels('live'), /Provider mismatch for live/);
      });
    }`,
  );
  assert.equal(ok(['run', 'test', '--model', 'faux/faux-1']), 'test\n');
});

for (const lookup of ["getModel('other', 'one')", "getProvider('other').getModels()[0]"]) {
  test(`a hook using ${lookup} rejects a copied catalog before dispatch`, async (t) => {
    const { extension } = localHome(t);
    const providers = ['configured', 'original', 'other'].map((provider) =>
      fauxProvider({ provider, models: [{ id: 'one' }] }),
    );
    for (const faux of providers) faux.setResponses([fauxAssistantMessage(faux.provider.id)]);
    t.mock.method(builtins, 'providers', () => providers.map((faux) => faux.provider));
    extension(
      'route.mjs',
      `export default api => {
    api.registerProvider({...api.registry.getProvider('original'), id:'other'});
    api.on('prepareRequest', (_, ctx) => ({model:ctx.registry.${lookup}}));
  }`,
    );
    await assert.rejects(
      run(await sessionConfig({ model: 'configured/one' }), 'test', await createRuntime()),
      /provider.*other\/one.*original/i,
    );
    assert.deepEqual(
      providers.map((faux) => faux.state.callCount),
      [0, 0, 0],
    );
  });
}

test('the registry checks filtered and refreshed catalogs on every read', async (t) => {
  const { extension } = localHome(t);
  const path = extension(
    'catalog.mjs',
    `import assert from 'node:assert/strict';
    import { fauxProvider } from '${pi}';
    const second = fauxProvider({provider:'second', models:[{id:'one'}]});
    let catalog = second.models;
    let wrong;
    const provider = {
      ...second.provider, getModels: () => catalog, getAllModels: () => catalog,
      filterModels: () => wrong, filterAllModels: () => wrong,
      refreshModels: ({publish}) => publish({update: () => { catalog = wrong; }}),
    };
    export default api => {
      wrong = api.registry.getModels('mistral');
      api.registerProvider(provider);
    }
    export async function check(registry) {
      const mismatch = /Provider mismatch for second.*mistral/;
      assert.equal(registry.getModel('second','one').provider, 'second');
      await assert.rejects(registry.getAvailable('second'), mismatch);
      await assert.rejects(registry.getAllAvailable('second'), mismatch);
      const second = registry.getProvider('second');
      assert.throws(() => second.filterModels(second.getModels()), mismatch);
      assert.throws(() => second.filterAllModels(second.getAllModels()), mismatch);
      await registry.refresh({providers:['second'], allowNetwork:false});
      for (const key of ['getModels', 'getAllModels']) {
        assert.throws(() => registry[key]('second'), mismatch);
        assert.throws(() => registry[key](), mismatch);
        assert.throws(() => second[key](), mismatch);
        assert.throws(() => registry.getProviders().find(p => p.id === 'second')[key](), mismatch);
      }
    }`,
  );
  const runtime = await createRuntime();
  const fixture = await import(pathToFileURL(path).href);
  await fixture.check(runtime.registry);
});

test('a copied catalog cannot route a configured prompt to another provider', async (t) => {
  const { extension, fake, ok, cli, pending, messages } = home(t);
  fake();
  extension(
    'second.mjs',
    `export default api => {
    api.registerProvider({...api.registry.getProvider('faux'), id:'second'});
  }`,
  );
  const id = ok(['new', '--model', 'second/faux-1']).trim();
  const request = ok(['send', id, 'test']).trim();
  assert.match(cli(['wait', id]).stderr, /provider.*second\/faux-1/i);
  assert.deepEqual(pending(id), [request]);
  assert.deepEqual(messages(id), []);
});
