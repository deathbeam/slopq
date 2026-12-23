import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';

import { run } from '../src/agent.ts';
import { createRuntime } from '../src/extensions.ts';
import { builtins } from '../src/models.ts';
import { sessionConfig } from '../src/session.ts';
import { home, localHome } from './home.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

test('native class providers support offline refresh and cross-provider request hooks', (t) => {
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

test('refreshed provider catalog and filter methods are resolved and checked live', (t) => {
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
      run(sessionConfig({ model: 'configured/one' }), 'test', await createRuntime()),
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

test('a copied catalog cannot route a configured prompt to another provider', (t) => {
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
