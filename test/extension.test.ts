import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { slopq } from 'slopq';
import { defaults } from '../src/registry.ts';
import { bin, home, scriptSync, withEnv } from './home.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

function setup(t: TestContext) {
  const h = home(t);
  const dir = join(h.env.XDG_CONFIG_HOME, 'slopq/extensions');
  mkdirSync(dir);
  const extension = (name: string, source: string, suffix = '.mjs') =>
    writeFileSync(join(dir, name + suffix), source);
  return { ...h, extension };
}

test('async global providers and hook-only files compose in filename order for each agent', async (t) => {
  const { extension, ok, idle, messages } = setup(t);
  extension(
    'b',
    `export default api => {
    api.on('prepareRequest', ({ model, thinkingLevel, context }) => {
      if (model.id !== 'two' || thinkingLevel !== 'high' || context.tools.length) throw Error('wrong request');
      return { context: { ...context, messages: [...context.messages, {role:'user', content:'b'}] } };
    });
    api.on('transformContext', messages => [...messages, { role:'user', content:'d' }]);
  }`,
  );
  extension(
    'a',
    `import { fauxProvider, fauxAssistantMessage, contentText } from '${pi}';
    export default async api => {
      await new Promise(setImmediate);
      const faux = fauxProvider({provider:'local', models:[{id:'one'}, {id:'two', reasoning:true}]});
      faux.setResponses([({messages}, options, _, model) => fauxAssistantMessage(
        [model.id, options.reasoning, ...messages.filter(m => m.role === 'user').map(m => contentText(m.content))].join(':')
      )]);
      api.registerProvider(faux.provider);
      api.on('prepareRequest', ({context}, ctx) => ({
        model: ctx.models.getModel('local','two'), thinkingLevel:'high',
        context: {...context, messages: [...context.messages, {role:'user', content:'a'}]},
      }));
      api.on('transformContext', async messages => [...messages, {role:'user', content:'c'}]);
    }`,
  );
  assert.equal(ok(['run', 'prompt', '--model', 'local/one']), 'two:high:prompt:a:b:c:d\n');
  const id = ok(['new', '--model', 'local/one']).trim();
  for (const text of ['first', 'second']) {
    ok(['send', id, text]);
    await idle(id);
  }
  assert.deepEqual(
    messages(id).map((m) => contentText(m.content)),
    ['first', 'two:high:first:a:b:c:d', 'second', 'two:high:first:second:a:b:c:d'],
  );
});

test('in-place request and catalog edits stay in one agent', async (t) => {
  const { env, extension } = setup(t);
  withEnv(t, env);
  extension(
    'provider',
    `import { fauxProvider, fauxAssistantMessage } from '${pi}';
    const faux = fauxProvider({provider:'local', models:[{id:'one', maxTokens:200}]});
    export default api => {
      api.registerProvider(faux.provider);
      const builtin = api.models.getProvider('openai');
      api.on('prepareRequest', ({ model }, ctx) => {
        if (ctx.session.agent === 'worker') {
          model.maxTokens = 42;
          ctx.models.getModel('local','one').cost.input = 999;
          builtin.getAllModels()[0].cost.input = 999;
          builtin.auth.apiKey.name = 'changed';
        }
        faux.setResponses([(_, options, state, actual) => fauxAssistantMessage(
          [actual.maxTokens, actual.cost.input, builtin.getModels()[0].cost.input, builtin.auth.apiKey.name].join(':')
        )]);
      });
    }`,
  );
  const initial = await slopq.run('initial', { model: 'local/one' });
  assert.match(await slopq.run('edit', { agent: 'worker', model: 'local/one' }), /^42:/);
  assert.equal(await slopq.run('again', { model: 'local/one' }), initial);
});

test('a replacement provider does not escape its agent, even with cached modules', async (t) => {
  const { env, extension } = setup(t);
  withEnv(t, env);
  const original = fauxProvider({ models: [{ id: 'faux-1' }] });
  original.setResponses([fauxAssistantMessage('original')]);
  t.mock.method(defaults, 'providers', () => [original.provider]);
  extension(
    'provider',
    `import { fauxProvider, fauxAssistantMessage } from '${pi}';
    export default api => {
      if (api.session.agent !== 'worker') return;
      const faux = fauxProvider({ models: [{id:'faux-1'}] });
      faux.setResponses([fauxAssistantMessage('replacement')]);
      api.registerProvider(faux.provider);
    }`,
  );
  assert.equal(
    await slopq.run('original', { agent: 'worker', model: 'faux/faux-1' }),
    'replacement',
  );
  assert.equal(await slopq.run('original', { model: 'faux/faux-1' }), 'original');
  assert.equal(await slopq.run('again', { agent: 'worker', model: 'faux/faux-1' }), 'replacement');
});

test('multi-tool registration enforces the saved selection and composes native call hooks', async (t) => {
  const { env, agentDir, extension, ok, idle, messages } = setup(t);
  env.NODE_OPTIONS = `--import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  const agentFile = join(agentDir, 'tester.md');
  writeFileSync(agentFile, '---\ntools: [echo]\n---\nTest');
  extension(
    'bundle',
    `export default api => {
    const echo = {
      name:'echo', description:'Echo', parameters:{type:'object', properties:{text:{type:'string'}}, required:['text']},
      async execute(id, args, signal, update, ctx) {
        if (id !== ctx.messages.at(-1).content[0].id || ctx.signal !== signal || typeof update !== 'function' ||
            ctx.session !== api.session || ctx.slopq !== api.slopq) throw Error('bad tool context');
        return {content:[{type:'text', text:args.text}], structuredContent:{old:true}};
      },
    };
    const extra = {...echo, name:'extra'};
    api.registerTool(echo);
    api.registerTool(extra);
    api.on('prepareRequest', ({context}) => ({context:{...context, tools:[extra]}}));
    api.on('beforeToolCall', async ({args}, ctx) => {
      ctx.signal.throwIfAborted();
      if (args.text === 'stop') return {block:true, reason:'blocked'};
    });
    api.on('beforeToolCall', ({args}) => {
      if (args.text === 'stop') throw Error('did not short-circuit');
      if (args.text === 'fail') throw Error('before failed');
    });
    api.on('afterToolCall', async ({result}) => ({
      content:[{type:'text', text:result.content[0].text + '1'}], details:{first:true}, isError:true,
    }));
    api.on('afterToolCall', ({args, result, isError}) => {
      if (args.text === 'after') throw Error('after failed');
      if (!isError || result.structuredContent) throw Error('stale result');
      return {content:[{type:'text', text:result.content[0].text + '2'}], isError:false};
    });
  }`,
  );
  const call = (name: string, text: string) => JSON.stringify(fauxToolCall(name, { text }));
  assert.equal(
    ok(['run', call('echo', 'stop'), '--agent', 'tester', '--model', 'faux/faux-1']),
    'blocked\n',
  );
  assert.equal(
    ok(['run', call('echo', 'fail'), '--agent', 'tester', '--model', 'faux/faux-1']),
    'before failed\n',
  );
  assert.equal(
    ok(['run', call('echo', 'after'), '--agent', 'tester', '--model', 'faux/faux-1']),
    'after failed\n',
  );
  assert.match(
    ok(['run', call('extra', 'x'), '--agent', 'tester', '--model', 'faux/faux-1']),
    /Tool extra not found/,
  );
  const id = ok(['new', '--agent', 'tester', '--model', 'faux/faux-1']).trim();
  writeFileSync(agentFile, '---\ntools: [extra]\n---');
  ok(['send', id, call('echo', 'hello')]);
  await idle(id);
  const result = messages(id)[2];
  assert.equal(result.role, 'toolResult');
  assert.equal(contentText(result.content), 'hello12');
  assert.deepEqual(result.details, { first: true });
  assert.equal(result.isError, false);
});

test('tool results preserve object and getter-based content and isError', async (t) => {
  const { env, agentDir, extension, ok, idle, messages } = setup(t);
  env.NODE_OPTIONS = `--import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [result]\n---');
  extension(
    'bundle',
    `export default api => {
    api.registerTool({
      name: 'result', description: 'Result', parameters: { type: 'object' },
      async execute() {
        return Object.create({
          get content() { return [{ type: 'text', text: 'getter result' }]; },
          get isError() { return true; },
        });
      },
    });
  }`,
  );
  const id = ok(['new', '--agent', 'tester', '--model', 'faux/faux-1']).trim();
  ok(['send', id, JSON.stringify(fauxToolCall('result', {}))]);
  await idle(id);
  const result = messages(id)[2];
  assert.equal(result.role, 'toolResult');
  assert.equal(contentText(result.content), 'getter result');
  assert.equal(result.isError, true);
});

test('request and tool hooks cannot change which tools execute in a parallel batch', async (t) => {
  const { extension, agentDir, fake, ok, idle, messages } = setup(t);
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [echo]\n---');
  extension(
    'bundle',
    `export default api => {
    const tool = name => ({
      name, description:name, parameters:{type:'object'},
      async execute() { return {content:[{type:'text', text:name}]}; },
    });
    for (const name of ['echo', 'renamed', 'appended']) api.registerTool(tool(name));
    api.on('prepareRequest', ({context}) => {
      if (typeof context.tools[0].execute !== 'function' || context.tools[0].parameters.type !== 'object') {
        throw Error('bad tool snapshot');
      }
      Object.assign(context.tools[0], tool('renamed'));
    });
    api.on('beforeToolCall', ({context}) => { context.tools.push(tool('appended')); });
    api.on('afterToolCall', ({context}) => { context.tools[0].parameters.type = 'string'; });
  }`,
  );
  const calls = ['echo', 'renamed', 'appended'].map((name) => fauxToolCall(name, {}));
  fake([
    fauxAssistantMessage(calls, { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('echo', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
  ]);
  const id = ok(['new', '--agent', 'tester', '--model', 'faux/faux-1']).trim();
  ok(['send', id, 'try']);
  await idle(id);
  assert.deepEqual(
    messages(id)
      .filter((m) => m.role === 'toolResult')
      .map((m) => contentText(m.content)),
    ['echo', 'Tool renamed not found', 'Tool appended not found', 'echo'],
  );
});

test('native class providers support offline refresh and cross-provider request hooks', (t) => {
  const { extension, fake, ok } = setup(t);
  fake();
  extension(
    'second',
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
      const { errors } = await api.models.refresh({providers:['second'], allowNetwork:false});
      if (errors.size) throw errors.get('second');
      const [model] = await api.models.getAvailable('second');
      if (model?.id !== 'faux-1') throw Error('missing refreshed or filtered model');
      model.cost.input = 999;
      if (second.getModel('faux-1').cost.input === 999) throw Error('shared catalog');
      api.on('prepareRequest', () => ({model}));
    }`,
  );
  assert.equal(ok(['run', 'test', '--model', 'faux/faux-1']), 'second\n');
});

test('refreshed provider catalog and filter methods are resolved and checked live', (t) => {
  const { extension, fake, ok } = setup(t);
  fake();
  extension(
    'live',
    `import assert from 'node:assert/strict';
    import { fauxProvider } from '${pi}';
    export default async ({ models }) => {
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
      models.setProvider(provider);
      await models.refresh({ providers: ['live'], allowNetwork: false });
      assert.equal(models.getModel('live', 'new')?.id, 'new');
      assert.equal(models.getModel('live', 'old'), undefined);
      const [available] = await models.getAvailable('live');
      assert.equal(available?.id, 'new');
      available.cost.input = 999;
      assert.notEqual(fresh.provider.getModels()[0].cost.input, 999);
      provider.getModels = () => wrong.provider.getModels();
      assert.throws(() => models.getModels('live'), /Provider mismatch for live/);
    }`,
  );
  assert.equal(ok(['run', 'test', '--model', 'faux/faux-1']), 'test\n');
});

test('a hook lookup in a copied catalog fails without dispatching to any provider', async (t) => {
  const { env, extension } = setup(t);
  withEnv(t, env);
  const providers = ['configured', 'original', 'other'].map((provider) =>
    fauxProvider({ provider, models: [{ id: 'one' }] }),
  );
  for (const faux of providers) faux.setResponses([fauxAssistantMessage(faux.provider.id)]);
  t.mock.method(defaults, 'providers', () => providers.map((faux) => faux.provider));
  extension(
    'route',
    `export default api => {
    api.registerProvider({...api.models.getProvider('original'), id:'other'});
    api.on('prepareRequest', (_, ctx) => ({model:ctx.models.getModel('other', 'one')}));
  }`,
  );
  await assert.rejects(
    slopq.run('test', { model: 'configured/one' }),
    /provider.*other\/one.*original/i,
  );
  assert.deepEqual(
    providers.map((faux) => faux.state.callCount),
    [0, 0, 0],
  );
});

test('the registry checks filtered and refreshed catalogs on every read', (t) => {
  const { extension, fake, ok } = setup(t);
  fake();
  extension(
    'catalog',
    `import assert from 'node:assert/strict';
    import { fauxProvider } from '${pi}';
    export default async ({models}) => {
      const second = fauxProvider({provider:'second', models:[{id:'one'}]});
      const wrong = models.getModels('faux');
      let catalog = second.models;
      models.setProvider({
        ...second.provider, getModels: () => catalog, getAllModels: () => catalog,
        filterModels: () => wrong, filterAllModels: () => wrong,
        refreshModels: ({publish}) => publish({update: () => { catalog = wrong; }}),
      });
      const mismatch = /Provider mismatch for second.*faux/;
      assert.equal(models.getModel('second','one').provider, 'second');
      await assert.rejects(models.getAvailable('second'), mismatch);
      await assert.rejects(models.getAllAvailable('second'), mismatch);
      await models.refresh({providers:['second'], allowNetwork:false});
      for (const key of ['getModels', 'getAllModels']) {
        assert.throws(() => models[key]('second'), mismatch);
        assert.throws(() => models[key](), mismatch);
      }
    }`,
  );
  assert.equal(ok(['run', 'test', '--model', 'faux/faux-1']), 'test\n');
});

test('a copied catalog cannot route a configured prompt to another provider', (t) => {
  const { extension, fake, ok, cli, pending, messages } = setup(t);
  fake();
  extension(
    'second',
    `export default api => {
    api.registerProvider({...api.models.getProvider('faux'), id:'second'});
  }`,
  );
  const id = ok(['new', '--model', 'second/faux-1']).trim();
  const request = ok(['send', id, 'test']).trim();
  assert.match(cli(['wait', id]).stderr, /provider.*second\/faux-1/i);
  assert.deepEqual(pending(id), [request]);
  assert.deepEqual(messages(id), []);
});

test('a provider missing native auth fails before the user message commits', (t) => {
  const { extension, fake, ok, cli, pending, messages } = setup(t);
  fake();
  extension(
    'bad',
    `export default api => {
    const { auth, ...provider } = api.models.getProvider('faux');
    api.registerProvider(provider);
  }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const request = ok(['send', id, 'test']).trim();
  assert.match(cli(['wait', id]).stderr, /bad.mjs.*provider.*auth/i);
  assert.deepEqual(pending(id), [request]);
  assert.deepEqual(messages(id), []);
});

test('throwing message observers cannot undo a commit, lose a worker report or corrupt stdout', async (t) => {
  const { env, extension, fake, cli, ok, idle, messages, pending, path } = setup(t);
  fake();
  const raw = '\x1b[31mobserver failed\x1b[0m\x07\u202e';
  extension(
    'observe',
    `import {existsSync, readFileSync, writeFileSync} from 'node:fs';
    export default api => {
      api.on('message_end', async () => { throw Error(${JSON.stringify(raw)}) });
      api.on('message_end', async ({message}, ctx) => {
        if (!ctx.session.id) return;
        const dir = process.env.XDG_STATE_HOME + '/slopq/sessions/' + ctx.session.id;
        const saved = JSON.parse(readFileSync(dir + '/messages.jsonl','utf8').trim().split('\\n').at(-1));
        if (existsSync(dir + '/inbox/' + message.requestId) || saved.role !== message.role ||
            ctx.messages.at(-1) !== message || !ctx.signal) throw Error('not committed');
        if (message.role === 'user' && message.content[0].text === 'start') {
          const child = ctx.slopq.new({ agent: 'worker' });
          writeFileSync('child', child);
          await ctx.slopq.send(child, 'task');
        }
      });
    }`,
  );
  const run = cli(['run', 'answer', '--model', 'faux/faux-1']);
  assert.equal(run.status, 0);
  assert.equal(run.stdout, 'answer\n');
  assert.ok(run.stderr.includes(`message_end: ${raw}`));
  const tty = scriptSync(
    'exec "$NODE" "$BIN" run answer --model faux/faux-1 >/dev/null',
    { ...env, NODE: process.execPath, BIN: bin },
    env.HOME,
  );
  assert.equal(tty.status, 0, tty.stderr);
  assert.equal(tty.stdout, 'slopq: message_end: observer failed\r\n'.repeat(2));
  const parent = ok(['new', '--model', 'faux/faux-1']).trim();
  ok(['send', parent, 'start']);
  await idle(parent);
  const child = readFileSync(join(env.HOME, 'child'), 'utf8');
  await idle(child);
  await idle(parent);
  for (const id of [parent, child]) {
    const log = readFileSync(path(id, 'runner.log'), 'utf8');
    assert.doesNotMatch(log, /not committed/);
    assert.equal(log.split(raw).length - 1, messages(id).length);
    assert.deepEqual(pending(id), []);
  }
  assert.deepEqual(
    messages(child).map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.deepEqual(
    messages(parent)
      .filter((m) => m.role === 'user')
      .map((m) => contentText(m.content)),
    ['start', `[worker ${child} stop] task`],
  );
});

test('a typed user extension shadows both .mjs and bundled tools by basename', (t) => {
  const { extension, env, ok } = setup(t);
  env.NODE_OPTIONS = `--import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  extension('bash', `throw Error('shadowed')`);
  extension('ignored', `throw Error('declaration')`, '.d.ts');
  extension(
    'bash',
    `import type { ExtensionAPI } from 'slopq';
    export default function register(api: ExtensionAPI) {
      if ('createChild' in api || 'sendToChild' in api) throw Error('legacy aliases');
      api.registerTool<{command: string}>({
        name: 'bash', description: 'Echo',
        parameters: {type:'object', properties:{command:{type:'string'}}, required:['command']},
        async execute(_, {command}, signal, update, ctx) {
          signal?.throwIfAborted();
          if (signal !== ctx.signal || !update) throw Error('bad tool context');
          return {content: [{type:'text', text:ctx.session.agent + ':' + command}]};
        },
      });
    }`,
    '.ts',
  );
  const call = fauxToolCall('bash', { command: 'hello' });
  assert.equal(
    ok(['run', JSON.stringify(call), '--agent', 'worker', '--model', 'faux/faux-1']),
    'worker:hello\n',
  );
});

test('extensions keep filename order and basename precedence over bundled files', (t) => {
  const { extension, fake, ok } = setup(t);
  fake();
  const append = (name: string) =>
    `export default api => api.on('transformContext', messages => messages.map(m =>
      m.role === 'user' ? { ...m, content: [{ type: 'text', text: m.content[0].text + '-${name}' }] } : m));`;
  extension('mock-override', append('override'));
  extension('mock.a', append('mock.a'));
  extension('mock', append('mock'));
  extension('mock.n', append('mock.n'));
  extension('bash', `throw Error('shadowed')`);
  extension('bash', append('bash'), '.ts');
  extension('delegate', append('delegate'));
  assert.equal(
    ok(['run', 'test', '--model', 'faux/faux-1']),
    'test-bash-delegate-override-mock.a-mock-mock.n\n',
  );
});

test('XDG filenames shadow bundled tools and management does not evaluate extensions', (t) => {
  const { extension, fake, ok, cli, pending } = setup(t);
  fake();
  extension(
    'bash',
    `export default api => api.on('transformContext', () => { throw Error('bad context') })`,
  );
  assert.match(
    cli(['run', 'x', '--agent', 'worker', '--model', 'faux/faux-1']).stderr,
    /Unknown tool: bash/,
  );
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /bad context/);
  extension('bad', `export default api => api.on('typo', () => {})`);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  assert.match(ok(['ls']), new RegExp(id));
  assert.equal(ok(['events', id]), '');
  const request = ok(['send', id, 'test']).trim();
  assert.match(cli(['wait', id]).stderr, /bad.mjs.*typo/);
  assert.deepEqual(pending(id), [request]);
  extension('bad', `export default api => api.registerProvider({})`);
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /bad.mjs.*provider/i);
  extension(
    'bad',
    `export default api => api.registerProvider({
    ...api.models.getProvider('faux'), auth: {apiKey: {name: 'missing resolve'}},
  })`,
  );
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /bad.mjs.*provider auth/i);
  extension('bad', `export default api => api.registerTool({name:'broken'})`);
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /bad.mjs.*Invalid tool/);
  extension(
    'bad',
    `export default async () => ({name:'old', parameters:{type:'object'}, execute() {}})`,
  );
  assert.match(
    cli(['run', 'x', '--model', 'faux/faux-1']).stderr,
    /bad.mjs.*return.*registerTool/i,
  );
  extension(
    'bad',
    `export default api => api.registerTool({name:'delegate', parameters:{type:'object'}, execute() {}})`,
  );
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /Duplicate tool: delegate/);
});
