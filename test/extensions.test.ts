import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai';

import { run } from '../src/agent.ts';
import type { Runtime } from '../src/extensions.ts';
import { builtins } from '../src/models.ts';
import { createSession, type SessionOptions, sessionConfig, sessionsDir } from '../src/session.ts';
import {
  bin,
  freshRuntime,
  home,
  localHome,
  noFetch,
  scriptSync,
  writeAgent,
} from './support/home.ts';
import { call, directTools, runTool, toolHome } from './support/tool-helpers.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

async function execute(runtime: Runtime, text: string, options: SessionOptions) {
  return run(await sessionConfig(options, undefined, undefined, runtime), text, runtime);
}

test('async global providers and hook-only files compose in extension name order for each agent', async (t) => {
  const { extension, ok, idle, messages } = home(t);
  extension(
    'b.mjs',
    `export default api => {
    api.on('prepareRequest', ({ model, thinkingLevel, context }) => {
      if (model.id !== 'two' || thinkingLevel !== 'high' || context.tools.length) throw Error('wrong request');
      return { context: { ...context, messages: [...context.messages, {role:'user', content:'b'}] } };
    });
    api.on('transformContext', messages => [...messages, { role:'user', content:'d' }]);
  }`,
  );
  extension(
    'a.mjs',
    `import { fauxProvider, fauxAssistantMessage, contentText } from '${pi}';
    export default async api => {
      await new Promise(setImmediate);
      const faux = fauxProvider({provider:'local', models:[{id:'one'}, {id:'two', reasoning:true}]});
      faux.setResponses([({messages}, options, _, model) => fauxAssistantMessage(
        [model.id, options.reasoning, ...messages.filter(m => m.role === 'user').map(m => contentText(m.content))].join(':')
      )]);
      api.registerProvider(faux.provider);
      api.on('prepareRequest', ({context}, ctx) => ({
        model: ctx.registry.getModel('local','two'), thinkingLevel:'high',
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

test('buildSystemPrompt handlers see the agent and collected sections, replace in place and remove with null', async (t) => {
  const h = localHome(t);
  writeAgent(
    h.env.HOME,
    'custom',
    '---\nname: custom\ndescription: Custom agent\ntools: [bash]\n---\nCustom prompt',
  );
  const check =
    "if (agent.id !== 'custom' || agent.description !== 'Custom agent' || !agent.path.endsWith('/custom.md') || agent.tools.join(',') !== 'bash') throw Error('wrong agent');";
  h.extension(
    'a.mjs',
    `export default api => api.on('buildSystemPrompt', ({ agent, sections }) => {
      ${check}
      if (Object.keys(sections).length) throw Error('expected no sections');
      return { one: 'first', keep: 'keep' };
    });`,
  );
  h.extension(
    'b.mjs',
    `export default api => api.on('buildSystemPrompt', async ({ sections }) => {
      if (Object.keys(sections).join(',') !== 'one,keep') throw Error('wrong order before replace');
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { one: 'replaced', two: 'second' };
    });`,
  );
  h.extension(
    'c.mjs',
    `export default api => api.on('buildSystemPrompt', ({ sections }) => {
      if (Object.keys(sections).join(',') !== 'one,keep,two') throw Error('replace moved a section');
      if (sections.one !== 'replaced') throw Error('missing replacement');
      return { keep: null, three: 'third' };
    });`,
  );
  const prompt = h.ok(['prompt', '--agent', 'custom', '--cwd', h.env.HOME]);
  assert.ok(prompt.startsWith('Custom prompt\n\n'));
  assert.ok(prompt.includes('replaced'));
  assert.ok(prompt.includes('second'));
  assert.ok(prompt.includes('third'));
  assert.ok(!prompt.includes('first'));
  assert.ok(!prompt.includes('keep'));
  assert.ok(prompt.indexOf('replaced') < prompt.indexOf('second'));
  assert.ok(prompt.indexOf('second') < prompt.indexOf('third'));
});

for (const [field, value, pattern] of [
  ['1', "'integer-like name'", /Invalid system prompt section name: 1/],
  ['ok', '42', /Invalid system prompt section value for ok/],
] as const) {
  test(`buildSystemPrompt rejects ${field === '1' ? 'integer-like names' : 'non-string values'}`, async (t) => {
    const h = localHome(t);
    h.extension(
      'bad.mjs',
      `export default api => api.on('buildSystemPrompt', () => ({ ${field}: ${value} }));`,
    );
    await assert.rejects(
      createSession({ model: 'faux/faux-1', cwd: h.env.HOME }, undefined, await freshRuntime()),
      pattern,
    );
    assert.equal(existsSync(sessionsDir()), false);
  });
}

test('a thrown buildSystemPrompt handler fails creation without writes', async (t) => {
  const h = localHome(t);
  h.extension(
    'boom.mjs',
    `export default api => api.on('buildSystemPrompt', () => { throw new Error('prompt boom'); });`,
  );
  await assert.rejects(
    createSession({ model: 'faux/faux-1', cwd: h.env.HOME }, undefined, await freshRuntime()),
    /prompt boom/,
  );
  const prompted = h.cli(['prompt', '--cwd', h.env.HOME]);
  assert.equal(prompted.status, 1);
  assert.equal(prompted.stdout, '');
  assert.match(prompted.stderr, /prompt boom/);
  assert.equal(existsSync(sessionsDir()), false);
});

test('a broken extension blocks creation and writes nothing', async (t) => {
  const h = localHome(t);
  h.extension('broken.mjs', `export default () => { throw new Error('cannot load'); };`);
  await assert.rejects(
    createSession({ model: 'faux/faux-1', cwd: h.env.HOME }, undefined, await freshRuntime()),
    /broken\.mjs: cannot load/,
  );
  assert.equal(existsSync(sessionsDir()), false);
  const created = h.cli(['new', '--model', 'faux/faux-1']);
  assert.equal(created.status, 1);
  assert.equal(created.stdout, '');
  assert.match(created.stderr, /broken\.mjs: cannot load/);
  const prompted = h.cli(['prompt', '--cwd', h.env.HOME]);
  assert.equal(prompted.status, 1);
  assert.equal(prompted.stdout, '');
  assert.match(prompted.stderr, /broken\.mjs: cannot load/);
  assert.equal(existsSync(sessionsDir()), false);
});

test('two agents share one registration and provider but receive their own request context', async (t) => {
  const { env, extension } = localHome(t);
  const log = join(env.HOME, 'registrations');
  env.REGISTRATION_LOG = log;
  extension(
    'provider.mjs',
    `import { appendFileSync } from 'node:fs';
    import { fauxProvider, fauxAssistantMessage } from '${pi}';
    const faux = fauxProvider({provider:'local', models:[{id:'one', maxTokens:200}]});
    export default api => {
      appendFileSync(process.env.REGISTRATION_LOG, 'register\\n');
      api.registerProvider(faux.provider);
      const builtin = api.registry.getProvider('openai');
      api.on('prepareRequest', ({ model }, ctx) => {
        if (ctx.session.agent === 'worker') {
          model.maxTokens = 42;
          ctx.registry.getModel('local','one').cost.input = 999;
          builtin.auth.apiKey.name = 'changed';
        }
        faux.setResponses([(_, options, state, actual) => fauxAssistantMessage(
          [actual.maxTokens, actual.cost.input, builtin.getModels()[0].cost.input, builtin.auth.apiKey.name].join(':')
        )]);
      });
    }`,
  );
  const runtime = await freshRuntime();
  assert.equal(await execute(runtime, 'initial', { model: 'local/one' }), '200:0:5:OpenAI API key');
  assert.equal(
    await execute(runtime, 'edit', { agent: 'worker', model: 'local/one' }),
    '42:0:5:changed',
  );
  assert.equal(await execute(runtime, 'again', { model: 'local/one' }), '200:0:5:changed');
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register']);
});

test('a replacement provider is shared by two agents after one registration', async (t) => {
  const { env, extension } = localHome(t);
  const log = join(env.HOME, 'registrations');
  env.REGISTRATION_LOG = log;
  const original = fauxProvider({ models: [{ id: 'faux-1' }] });
  original.setResponses([fauxAssistantMessage('original')]);
  t.mock.method(builtins, 'providers', () => [original.provider]);
  extension(
    'provider.mjs',
    `import { appendFileSync } from 'node:fs';
    import { fauxProvider, fauxAssistantMessage } from '${pi}';
    export default api => {
      appendFileSync(process.env.REGISTRATION_LOG, 'register\\n');
      const faux = fauxProvider({ models: [{id:'faux-1'}] });
      faux.setResponses([
        fauxAssistantMessage('replacement'),
        fauxAssistantMessage('replacement'),
        fauxAssistantMessage('replacement'),
      ]);
      api.registerProvider(faux.provider);
    }`,
  );
  const runtime = await freshRuntime();
  assert.equal(
    await execute(runtime, 'original', { agent: 'worker', model: 'faux/faux-1' }),
    'replacement',
  );
  assert.equal(await execute(runtime, 'original', { model: 'faux/faux-1' }), 'replacement');
  assert.equal(
    await execute(runtime, 'again', { agent: 'worker', model: 'faux/faux-1' }),
    'replacement',
  );
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register']);
});

test('multi-tool registration enforces the saved selection and composes native call hooks', async (t) => {
  const { agentDir, extension, ok, idle, messages } = toolHome(t);
  const agentFile = join(agentDir, 'tester.md');
  writeFileSync(agentFile, '---\ntools: [echo]\n---\nTest');
  extension(
    'bundle.mjs',
    `export default api => {
    const echo = {
      name:'echo', description:'Echo', parameters:{type:'object', properties:{text:{type:'string'}}, required:['text']},
      async execute(toolCallId, args, signal, onUpdate, ctx) {
        if (toolCallId !== ctx.messages.at(-1).content[0].id || ctx.signal !== signal || typeof onUpdate !== 'function' ||
            ctx.cwd !== ctx.session.cwd || ctx.session.agent !== 'tester' || ctx.registry !== api.registry)
          throw Error('bad tool context');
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
  function call(name: string, text: string) {
    return JSON.stringify(fauxToolCall(name, { text }));
  }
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

test('core drops null optionals before validation using the tool schema and keeps nullable values', async (t) => {
  const h = localHome(t);
  h.extension(
    'nulls.mjs',
    `export default api => api.registerTool({
      name: 'nulls', label: 'Nulls', description: 'Nulls',
      parameters: {
        type: 'object',
        properties: {
          required: { type: 'string' },
          optional: { type: 'string' },
          nullable: { type: ['string', 'null'] },
          anyNullable: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          untyped: {},
        },
        required: ['required'],
        additionalProperties: false,
      },
      async execute(_id, args) {
        return { content: [{ type: 'text', text: JSON.stringify(args) }] };
      },
    });`,
  );
  const tools = await directTools(
    await sessionConfig(
      { model: 'faux/faux-1', cwd: h.env.HOME },
      undefined,
      undefined,
      await freshRuntime(),
    ),
  );
  for (const value of [null, 'null', ['null']]) {
    const args = {
      required: 'null',
      optional: value,
      nullable: 'null',
      anyNullable: 'null',
      untyped: 'null',
    };
    const before = structuredClone(args);
    assert.deepEqual(JSON.parse(await runTool(tools, 'nulls', args)), {
      required: 'null',
      nullable: 'null',
      anyNullable: 'null',
      untyped: 'null',
    });
    assert.deepEqual(args, before);
    assert.deepEqual(
      JSON.parse(
        await runTool(tools, 'nulls', {
          required: 'kept',
          optional: value,
          nullable: null,
          anyNullable: null,
          untyped: 'null',
        }),
      ),
      { required: 'kept', nullable: null, anyNullable: null, untyped: 'null' },
    );
  }
});

test('tool results preserve object and getter-based content and isError', async (t) => {
  const { agentDir, extension, ok, idle, messages } = toolHome(t);
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [result]\n---');
  extension(
    'bundle.mjs',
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

for (const field of ['auth', 'streamSimple']) {
  test(`a provider missing ${field} fails before the user message commits`, async (t) => {
    const { extension, fake, cli, pending, messages } = home(t);
    fake();
    const initial = cli(['new', '--model', 'faux/faux-1']);
    assert.equal(initial.status, 0, initial.stderr);
    const id = initial.stdout.trim();
    extension(
      'bad.mjs',
      `export default api => {
       const { ${field}, ...provider } = api.registry.getProvider('faux');
       api.registerProvider(provider);
     }`,
    );
    const failure = new RegExp(`bad.mjs.*provider.*${field}`, 'i');
    const created = cli(['new', '--model', 'faux/faux-1']);
    assert.equal(created.status, 1);
    assert.equal(created.stdout, '');
    assert.match(created.stderr, failure);
    const sent = cli(['send', id, 'test']);
    assert.equal(sent.status, 0, sent.stderr);
    assert.match(sent.stderr, failure);
    const request = sent.stdout.trim();
    assert.match(cli(['wait', id]).stderr, failure);
    assert.deepEqual(pending(id), [request]);
    assert.deepEqual(messages(id), []);
  });
}

test('throwing message observers cannot undo a commit, lose a worker report or corrupt stdout', async (t) => {
  const { env, extension, fake, cli, ok, idle, messages, pending, path } = home(t);
  fake();
  const raw = '\x1b[31mobserver failed\x1b[0m\x07\u202e';
  extension(
    'observe.mjs',
    `import {existsSync, readFileSync, writeFileSync} from 'node:fs';
    export default api => {
      api.on('messageEnd', async () => { throw Error(${JSON.stringify(raw)}) });
      api.on('messageEnd', async ({message}, ctx) => {
        if (!ctx.session.id) return;
        const dir = process.env.XDG_STATE_HOME + '/slopq/sessions/' + ctx.session.id;
        const saved = JSON.parse(readFileSync(dir + '/messages.jsonl','utf8').trim().split('\\n').at(-1));
        if (existsSync(dir + '/inbox/' + message.requestId) || saved.role !== message.role ||
            ctx.messages.at(-1) !== message || !ctx.signal) throw Error('not committed');
        if (message.role === 'user' && message.content[0].text === 'start') {
          const child = await ctx.slopq.new({ agent: 'worker', model: 'faux/faux-1' });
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

test('a typed user extension shadows bundled tools by basename', async (t) => {
  const { extension, ok } = toolHome(t);
  extension('ignored.d.ts', `throw Error('declaration')`);
  extension(
    'bash.ts',
    `import type { ExtensionAPI } from 'slopq';
    export default function register(api: ExtensionAPI) {
      if ('createChild' in api || 'sendToChild' in api) throw Error('legacy aliases');
      api.registerTool<{command: string}>({
        name: 'bash', description: 'Echo',
        parameters: {type:'object', properties:{command:{type:'string'}}, required:['command']},
        async execute(_toolCallId, {command}, signal, onUpdate, ctx) {
          signal?.throwIfAborted();
          if (signal !== ctx.signal || !onUpdate) throw Error('bad tool context');
          return {content: [{type:'text', text:ctx.session.agent + ':' + command}]};
        },
      });
    }`,
  );
  const call = fauxToolCall('bash', { command: 'hello' });
  assert.equal(
    ok(['run', JSON.stringify(call), '--agent', 'worker', '--model', 'faux/faux-1']),
    'worker:hello\n',
  );
});

test('extensions load in basename order and override bundled files', async (t) => {
  const { extension, fake, ok } = home(t);
  fake();
  function append(name: string) {
    return `export default api => api.on('transformContext', messages => messages.map(m =>
      m.role === 'user' ? { ...m, content: [{ type: 'text', text: m.content[0].text + '-${name}' }] } : m));`;
  }
  extension('mock-override.mjs', append('override'));
  extension('mock.a.mjs', append('mock.a'));
  extension('mock.mjs', append('mock'));
  extension('mock.n.mjs', append('mock.n'));
  extension('bash.ts', append('bash'));
  extension('worker.mjs', append('worker'));
  assert.equal(
    ok(['run', 'test', '--model', 'faux/faux-1']),
    'test-bash-mock-override-mock.a-mock.n-worker\n',
  );
});

test('a user file replaces the bundled compaction extension by basename', async (t) => {
  const h = home(t);
  h.extension(
    'compaction.mjs',
    `export default api => api.registerCommand('compact', (command, ctx) => {
       command.description('Replacement command').action(() => ctx.print('replacement'));
     });`,
  );
  assert.equal(h.ok(['compact']), 'replacement\n');
  assert.match(h.ok(['compact', '--help']), /Replacement command/);
});

test('XDG filenames shadow bundled tools and management warns while agents fail', async (t) => {
  const { extension, fake, cli, pending, path } = home(t);
  fake();
  extension(
    'bash.mjs',
    `export default api => api.on('transformContext', () => { throw Error('bad context') })`,
  );
  assert.match(
    cli(['run', 'x', '--agent', 'worker', '--model', 'faux/faux-1']).stderr,
    /Unknown tool: bash/,
  );
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /bad context/);
  const id = cli(['new', '--model', 'faux/faux-1']).stdout.trim();
  extension('bad.mjs', `export default api => api.on('typo', () => {})`);
  function managed(args: readonly string[]) {
    const result = cli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /bad.mjs.*typo/);
    return result.stdout;
  }
  const blocked = cli(['new', '--model', 'faux/faux-1']);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /bad.mjs.*typo/);
  const queued = path(id, 'inbox/queued');
  writeFileSync(queued, JSON.stringify({ text: 'queued' }));
  assert.match(managed(['ls']), new RegExp(id));
  assert.equal(managed(['events', id]), '');
  rmSync(queued);
  const request = managed(['send', id, 'test']).trim();
  assert.match(cli(['wait', id]).stderr, /bad.mjs.*typo/);
  assert.deepEqual(pending(id), [request]);
  extension('bad.mjs', `export default api => api.registerProvider({})`);
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /bad.mjs.*provider/i);
  extension(
    'bad.mjs',
    `export default api => api.registerProvider({
    ...api.registry.getProvider('faux'), auth: {apiKey: {name: 'missing resolve'}},
  })`,
  );
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /bad.mjs.*provider auth/i);
  extension('bad.mjs', `export default api => api.registerTool({name:'broken'})`);
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /bad.mjs.*Invalid tool/);
  extension(
    'bad.mjs',
    `export default async () => ({name:'old', parameters:{type:'object'}, execute() {}})`,
  );
  assert.match(
    cli(['run', 'x', '--model', 'faux/faux-1']).stderr,
    /bad.mjs.*return.*registerTool/i,
  );
  extension(
    'bad.mjs',
    `export default api => api.registerTool({name:'worker', parameters:{type:'object'}, execute() {}})`,
  );
  assert.match(cli(['run', 'x', '--model', 'faux/faux-1']).stderr, /Duplicate tool: worker/);
});

test('copied user extensions resolve slopq and pi-ai from the source package', async (t) => {
  const h = home(t);
  const directory = join(h.env.XDG_CONFIG_HOME, 'slopq', 'extensions');
  mkdirSync(directory, { recursive: true });
  for (const name of ['anthropic', 'combo', 'inferhub', 'mistral', 'opencode']) {
    copyFileSync(
      new URL(`../extensions/providers/${name}.ts`, import.meta.url),
      join(directory, `${name}.ts`),
    );
  }
  copyFileSync(new URL('../extensions/plan.ts', import.meta.url), join(directory, 'plan.ts'));
  h.preload(noFetch);
  const result = h.cli(['models', 'mistral']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^mistral\/mistral-large-latest$/m);
  const opencode = h.cli(['models', 'opencode']);
  assert.equal(opencode.status, 0, opencode.stderr);
  assert.equal(opencode.stderr, '');
  assert.match(opencode.stdout, /^opencode\/big-pickle$/m);
});

test('user config providers subdirectory loads and overrides bundled files by basename', async (t) => {
  const h = home(t);
  h.fake();
  const directory = join(h.env.XDG_CONFIG_HOME, 'slopq', 'extensions', 'providers');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'plan.mjs'),
    `export default api => api.on('transformContext', messages => messages.map(m =>
      m.role === 'user' ? { ...m, content: [{ type: 'text', text: m.content[0].text + '-providers' }] } : m));`,
  );
  assert.equal(h.ok(['run', 'test', '--model', 'faux/faux-1']), 'test-providers\n');
  const plan = h.cli(['plans']);
  assert.equal(plan.status, 1);
  assert.match(plan.stderr, /unknown command 'plans'/);
});

test('a user extension cannot borrow other packages from slopq', async (t) => {
  const h = home(t);
  h.extension('bad.mjs', `import 'commander'; export default () => {};`);
  const result = h.cli(['models', 'mistral']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^mistral\//m);
  assert.match(result.stderr, /bad.mjs.*Cannot find package 'commander'/);
});

function worker(task: string, agent?: string) {
  return call('worker', agent === undefined ? { task } : { task, agent });
}

test('XDG tools register, but project extensions and unlisted tools stay unavailable', async (t) => {
  const { env, agentDir, cli, ok, extension } = toolHome(t);
  extension(
    'where.mjs',
    `export default api => api.registerTool({
    name: 'where', label: 'Where', description: 'Show agent and cwd', parameters: { type: 'object', properties: {} },
    async execute(_id, _args, _signal, _update, ctx) { return { content: [{ type: 'text', text: ctx.session.agent + ':' + ctx.cwd }] }; }
  })`,
  );
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [where]\n---\nTest');
  assert.equal(
    ok(['run', call('where', {}), '--agent', 'tester', '--model', 'faux/faux-1']),
    `tester:${env.HOME}\n`,
  );
  assert.match(
    ok(['run', call('where', {}), '--agent', 'default', '--model', 'faux/faux-1']),
    /Tool where not found/,
  );
  assert.match(
    ok([
      'run',
      call('web_search', { query: 'x' }),
      '--agent',
      'orchestrator',
      '--model',
      'faux/faux-1',
    ]),
    /Tool web_search not found/,
  );
  assert.match(
    ok(['run', worker('work'), '--agent', 'worker', '--model', 'faux/faux-1']),
    /Tool worker not found/,
  );
  assert.match(
    ok(['run', worker('work'), '--agent', 'orchestrator', '--model', 'faux/faux-1']),
    /requires a persistent session/,
  );
  assert.equal(ok(['ls']), '');
  mkdirSync(join(env.HOME, 'extensions'));
  writeFileSync(join(env.HOME, 'extensions/local.mjs'), 'throw new Error("project code ran")');
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [local]\n---');
  assert.match(
    cli(['run', 'x', '--agent', 'tester', '--model', 'faux/faux-1']).stderr,
    /Unknown tool: local/,
  );
  writeFileSync(join(agentDir, 'tester.md'), '---\ntools: [../local]\n---');
  assert.match(cli(['new', '--agent', 'tester', '--model', 'faux/faux-1']).stderr, /Agent tools/);
});
