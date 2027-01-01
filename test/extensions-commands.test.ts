import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { slopq } from '@slopq/cli';

import { login as authLogin } from '../packages/cli/src/auth.ts';
import { createRuntime } from '../packages/cli/src/extensions.ts';
import { readAuth, scriptedInteraction, writeAuth } from './support/auth-fixture.ts';
import { bin, home, localHome, runChild, scriptSync, until } from './support/home.ts';
import { emptyPlan, writePlan } from './support/plan-fixture.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

function trackRegistrations(t: TestContext) {
  const h = home(t);
  h.fake();
  const log = join(h.env.HOME, 'registrations');
  h.env.REGISTRATION_LOG = log;
  h.extension(
    'count.mjs',
    `import { appendFileSync } from 'node:fs';
     export default api => {
       appendFileSync(process.env.REGISTRATION_LOG, 'register\\n');
       api.registerCommand('count', () => {
         appendFileSync(process.env.REGISTRATION_LOG, 'command\\n');
       });
     };`,
  );
  return { h, log };
}

function localProvider(t: TestContext) {
  const h = localHome(t);
  const log = join(h.env.HOME, 'registrations');
  h.env.REGISTRATION_LOG = log;
  h.extension(
    'local.mjs',
    `import { appendFileSync } from 'node:fs';
     import { fauxProvider, fauxAssistantMessage } from '${pi}';
     const faux = fauxProvider({provider:'local', models:[{id:'one'}]});
     faux.setResponses([fauxAssistantMessage('shared')]);
     export default api => {
       appendFileSync(process.env.REGISTRATION_LOG, 'register\\n');
       api.registerProvider({...faux.provider, auth:{apiKey:{
         name:'Local key',
         login:async interaction => ({type:'api_key', key:await interaction.prompt({type:'secret', message:'Key'})}),
         resolve:async () => ({auth:{}}),
       }}});
     }`,
  );
  return { h, log, interaction: scriptedInteraction(['fake-key']).interaction };
}

test('plans command renders every form and Commander handles help and bad arguments', async (t) => {
  const h = home(t);
  writePlan(h.env.HOME, {
    ...emptyPlan,
    goal: 'Goal text',
    detail: 'Detail text',
    notes: ['Plan note'],
    tasks: [
      {
        id: 't1',
        title: 'First task',
        goal: 'Do first',
        detail: 'Where: one:1',
        dependsOn: [],
        status: 'pending',
        notes: [],
      },
      {
        id: 't2',
        title: 'Second task',
        goal: 'Do second',
        detail: 'Where: two:2',
        dependsOn: ['t1'],
        status: 'pending',
        notes: ['Second note'],
      },
    ],
  });
  assert.equal(h.ok(['plans']), 'demo\tDemo plan\t0/2\n');
  const header = '# Plan demo: Demo plan (0/2 closed)';
  assert.equal(
    h.ok(['plans', 'demo']),
    [
      header,
      '## Goal\nGoal text',
      '## Detail\nDetail text',
      '## Notes\n- Plan note',
      '## Tasks\nt1 [pending] First task\nt2 [pending] Second task — dependsOn t1',
      '## Task t1 [pending]: First task',
      '### Goal\nDo first',
      '### Detail\nWhere: one:1',
      '## Task t2 [pending]: Second task\nDepends on: t1',
      '### Goal\nDo second',
      '### Detail\nWhere: two:2',
      '### Notes\n- Second note\n',
    ].join('\n\n'),
  );
  const terminal = scriptSync(
    'exec "$NODE" "$BIN" plans',
    { ...h.env, NODE: process.execPath, BIN: bin },
    h.env.HOME,
  );
  assert.equal(terminal.status, 0, terminal.stderr || terminal.stdout);
  assert.deepEqual(terminal.stdout.replace(/\r\n/g, '\n').trimEnd().split('\n'), [
    'plan  title      progress',
    'demo  Demo plan  0/2',
  ]);
  assert.equal(
    h.ok(['plans', 'demo', 't1']),
    [
      header,
      '## Task t1 [pending]: First task',
      '### Goal\nDo first',
      '### Detail\nWhere: one:1\n',
    ].join('\n\n'),
  );

  writePlan(h.env.HOME, {
    ...emptyPlan,
    id: 'empty',
    title: 'Empty plan',
    goal: 'Empty goal',
    detail: 'Empty detail',
  });
  assert.equal(
    h.ok(['plans', 'empty']),
    '# Plan empty: Empty plan (0/0 closed)\n\n## Goal\nEmpty goal\n\n## Detail\nEmpty detail\n',
  );

  for (const [args, message] of [
    [['plans', 'missing'], /^slopq: No plan missing /],
    [['plans', 'demo', 'missing'], /Plan demo has no task missing\./],
    [['plans', 'demo', 't1', 'extra'], /too many arguments/],
    [['plans', '--bad'], /unknown option '--bad'/],
  ] as const) {
    assert.match(h.fail(args), message, args.join(' '));
  }
  const help = h.ok(['plans', '--help']);
  assert.match(help, /Usage: slopq plans/);
  assert.match(help, /\[id\] \[task\]/);
  assert.doesNotMatch(help, /^\s+(ls|get)\s/m);
  assert.match(h.ok(['--help']), /^\s+plans \[id\] \[task\]\s+/m);
  const old = h.cli(['plan', 'get', 'demo', 't1']);
  assert.equal(old.status, 1);
  assert.match(old.stderr, /unknown command 'plan'/);
  const unknown = h.cli(['missing']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown command 'missing'/);
});

test('eager CLI warns once per broken file and keeps built-ins and other commands', async (t) => {
  const h = home(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  h.extension('a-broken.mjs', `throw new Error('broken extension');`);
  h.extension(
    'b-good.mjs',
    `import { withExamples } from '@slopq/cli';
     export default api => {
      api.registerCommand('hello', (command, ctx) => {
        withExamples(command, [
          ['slopq hello Ada', 'Greet Ada'],
          ['slopq hello Ada --repeat --long-option-name', 'Greet Ada repeatedly'],
        ]).description('Print a greeting').argument('<name>').action(name => {
          ctx.print('hello ' + name + ' ' + ctx.cwd);
        });
      });
      api.registerCommand('bye', command => {
        command.helpGroup('Custom:').description('Say goodbye');
      });
    };`,
  );
  h.extension(
    'c-clash.mjs',
    `import { withExamples } from '@slopq/cli';
     export default api => api.registerCommand('ls', command =>
       withExamples(command, [['slopq ls --clash-example', 'Must not appear']])
     );`,
  );
  h.extension('d-duplicate.mjs', `export default api => api.registerCommand('hello', () => {});`);
  function warnings(result: ReturnType<typeof h.cli>) {
    const lines = result.stderr.trim().split('\n');
    assert.equal(lines.length, 3, result.stderr);
    for (const file of ['a-broken.mjs', 'c-clash.mjs', 'd-duplicate.mjs'])
      assert.equal(lines.filter((line) => line.includes(file)).length, 1, result.stderr);
    assert.ok(
      lines.every((line) => line.startsWith('slopq: warning: ')),
      result.stderr,
    );
    assert.doesNotMatch(result.stdout, /slopq: warning/);
  }
  const created = h.cli(['new', '--model', 'faux/faux-1']);
  assert.equal(created.status, 1);
  assert.equal(created.stdout, '');
  const failure = created.stderr.trim().split('\n');
  assert.equal(failure.length, 4, created.stderr);
  assert.match(failure[3], /^slopq: .*a-broken\.mjs: broken extension$/);
  for (const file of ['a-broken.mjs', 'c-clash.mjs', 'd-duplicate.mjs'])
    assert.equal(
      failure.filter((line) => line.includes(file)).length,
      file === 'a-broken.mjs' ? 2 : 1,
    );
  const listed = h.cli(['ls']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(id));
  warnings(listed);
  const help = h.cli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /hello <name>\s+Print a greeting/);
  assert.match(help.stdout, /^\s+ls \[options\]\s+/m);
  const extensionsAt = help.stdout.indexOf('\nExtensions:\n');
  const customAt = help.stdout.indexOf('\nCustom:\n');
  assert.ok(extensionsAt > help.stdout.indexOf('\nAgents and models:\n'));
  assert.ok(customAt > extensionsAt, help.stdout);
  const builtins = help.stdout.slice(0, extensionsAt);
  assert.match(builtins, /^\s+ls \[options\]\s+/m);
  assert.doesNotMatch(builtins, /^\s+(hello|bye)\b/m);
  const extensions = help.stdout.slice(extensionsAt, customAt);
  assert.match(extensions, /^\s+hello <name>\s+Print a greeting$/m);
  assert.doesNotMatch(extensions, /^\s+bye\b/m);
  assert.match(help.stdout.slice(customAt), /^\s+bye\s+Say goodbye$/m);
  const commandsAt = help.stdout.indexOf('\nCommands:\n');
  assert.ok(commandsAt > customAt, help.stdout);
  const examplesAt = help.stdout.indexOf('\n\nExamples:\n');
  assert.ok(examplesAt > commandsAt, help.stdout);
  assert.match(
    help.stdout.slice(commandsAt, examplesAt),
    /^\s+help \[command\]\s+display help for command$/m,
  );
  const exampleLines = help.stdout
    .slice(examplesAt + '\n\nExamples:\n'.length)
    .trimEnd()
    .split('\n');
  const parsedExamples = exampleLines.map((line) => {
    const match = line.match(/^  (.+?)  +(\S.*)$/);
    assert.ok(match, line);
    return {
      command: match[1],
      description: match[2],
      descriptionAt: line.length - match[2].length,
    };
  });
  assert.ok(
    parsedExamples.some(
      ({ command, description }) => command === 'slopq hello Ada' && description === 'Greet Ada',
    ),
    help.stdout,
  );
  assert.doesNotMatch(help.stdout, /Must not appear/);
  const exampleWidth = Math.max(...parsedExamples.map(({ command }) => command.length));
  for (const { command, description, descriptionAt } of parsedExamples)
    assert.equal(descriptionAt, 2 + exampleWidth + 2, `${command} / ${description}`);
  warnings(help);
  const hello = h.cli(['hello', 'Ada']);
  assert.equal(hello.status, 0, hello.stderr);
  assert.equal(hello.stdout, `hello Ada ${h.env.HOME}\n`);
  warnings(hello);
  assert.match(hello.stderr, /d-duplicate.mjs: cannot add command 'hello'/);
  assert.match(listed.stderr, /c-clash.mjs: cannot add command 'ls'/);
});

test('CLI help omits the Extensions heading when no extension command registers', async (t) => {
  const h = home(t, { packages: false });
  const help = h.ok(['--help']);
  assert.match(help, /^Sessions:$/m);
  assert.match(help, /^Agents and models:$/m);
  assert.doesNotMatch(help, /^Extensions:$/m);
  assert.match(help, /^Commands:$/m);
  assert.match(help, /^\s+help \[command\]\s+display help for command$/m);
  const examplesAt = help.indexOf('\n\nExamples:\n');
  assert.ok(examplesAt > help.indexOf('\nCommands:\n'), help);
  assert.equal(
    help.slice(examplesAt),
    '\n\nExamples:\n  slopq run "Explain this project"           Ask once\n  git diff | slopq run "Review this change"  Ask about piped input\n  slopq send <id> "Fix the failing tests"    Send work to a session\n  slopq wait <id> && slopq result <id>       Wait and print the answer\n  slopq ls --active                          See active sessions\n  slopq logs "$id" --type message            Print only messages as NDJSON\n',
  );
  assert.doesNotMatch(help, /slopq attach/);
});

test('registration reads settings but no credentials, model catalogs and uses no network', async (t) => {
  const h = home(t);
  h.fake();
  const path = join(h.env.XDG_CONFIG_HOME, 'slopq/settings.json');
  const secret = 'MALFORMED_SECRET_SETTING';
  h.settings({
    combo: {
      models: { cheap: ['faux/faux-1'] },
      providers: { 'faux-work': 'faux' },
    },
  });

  writeAuth(h.env, '{"secret":');
  const log = join(h.env.HOME, 'eager-reads');
  h.preload(
    `import fs from 'node:fs';
     import { syncBuiltinESMExports } from 'node:module';
     globalThis.fetch = async () => { throw new Error('unexpected network'); };
     const read = fs.readFileSync;
     fs.readFileSync = function (file, ...args) {
       const path = String(file);
       if (path.endsWith('/auth.json') || path.includes('/models/')) {
         fs.appendFileSync(${JSON.stringify(log)}, path + '\\n');
       }
       return read.call(this, file, ...args);
     };
     syncBuiltinESMExports();`,
  );
  h.ok(['--help']);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  assert.match(h.ok(['ls']), new RegExp(id));
  assert.equal(existsSync(log), false);

  writeFileSync(path, `{"secret":"${secret}"`);
  const listed = h.cli(['models']);
  assert.equal(listed.status, 1);
  assert.equal(listed.stdout, '');
  assert.equal(listed.stderr.match(/slopq: warning:/g)?.length, 1, listed.stderr);
  assert.match(listed.stderr, /Invalid JSON in settings/);
  assert.match(listed.stderr, new RegExp(path));
  assert.doesNotMatch(listed.stderr, new RegExp(secret));
  assert.equal(existsSync(log), false);

  h.settings({
    combo: {
      models: { cheap: ['faux/faux-1'] },
      providers: { 'faux-work': 'faux' },
    },
  });
  h.extension('zz-boom.mjs', `throw new Error('extension loaded')`);
  function warning(result: ReturnType<typeof h.cli>) {
    assert.equal(result.stderr.match(/slopq: warning:/g)?.length, 1, result.stderr);
    assert.match(result.stderr, /zz-boom\.mjs: extension loaded/);
    assert.doesNotMatch(result.stdout, /slopq: warning/);
  }
  const created = h.cli(['new', '--model', 'faux/faux-1']);
  assert.equal(created.status, 1);
  assert.equal(created.stdout, '');
  warning(created);
  const sessions = h.cli(['ls']);
  assert.equal(sessions.status, 0, sessions.stderr);
  assert.match(sessions.stdout, new RegExp(id));
  warning(sessions);
  for (const args of [['--help'], ['run', '--help'], ['help', 'new']]) {
    const result = h.cli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: slopq/);
    warning(result);
  }
  assert.equal(existsSync(log), false);
});

test('malformed settings warn on ls and --help, fail new, and never echo contents', async (t) => {
  const h = home(t);
  h.fake();
  const path = join(h.env.XDG_CONFIG_HOME, 'slopq/settings.json');
  const secret = 'MALFORMED_SECRET_SETTING';
  writeFileSync(path, `{"secret":"${secret}"`);
  for (const args of [['ls'], ['--help']]) {
    const result = h.cli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.match(/slopq: warning:/g)?.length, 1, result.stderr);
    assert.match(result.stderr, /Invalid JSON in settings/);
    assert.doesNotMatch(result.stdout, new RegExp(secret));
    assert.doesNotMatch(result.stderr, new RegExp(secret));
  }
  const created = h.cli(['new', '--model', 'faux/faux-1']);
  assert.equal(created.status, 1);
  assert.equal(created.stdout, '');
  assert.equal(created.stderr.match(/slopq: warning:/g)?.length, 1, created.stderr);
  assert.match(created.stderr, /Invalid JSON in settings/);
  assert.match(created.stderr, new RegExp(path));
  assert.doesNotMatch(created.stderr, new RegExp(secret));
});

test('CLI help and ls load extensions but importing slopq waits for the first operation', async (t) => {
  const h = home(t);
  const log = join(h.env.HOME, 'loads');
  h.extension(
    'track.mjs',
    `import {appendFileSync} from 'node:fs';
    export default () => appendFileSync('loads','x');`,
  );
  const load = `import { slopq } from '${import.meta.resolve('@slopq/cli')}';`;
  await runChild(h.env, load);
  assert.equal(existsSync(log), false);
  await runChild(h.env, `${load} await slopq.models();`);
  assert.equal(readFileSync(log, 'utf8'), 'x');
  writeFileSync(log, '');
  h.ok(['--help']);
  assert.equal(readFileSync(log, 'utf8'), 'x');
  h.ok(['ls']);
  assert.equal(readFileSync(log, 'utf8'), 'xx');
});

test('the detached runner registers extensions without configuring CLI commands', async (t) => {
  const { h, log } = trackRegistrations(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register', 'command']);
  writeFileSync(log, '');
  h.ok(['send', id, 'hello']);
  await h.idle(id);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    'register',
    'command',
    'register',
  ]);
});

test('models reuses the eager registry and extension registration', async (t) => {
  const { h, log } = trackRegistrations(t);
  assert.match(h.ok(['models', 'faux']), /^faux\/faux-1$/m);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register', 'command']);
});

test('run keeps broken extensions fatal without registering again', async (t) => {
  const h = home(t);
  h.fake();
  const log = join(h.env.HOME, 'run-registrations');
  h.env.REGISTRATION_LOG = log;
  h.extension(
    'broken.mjs',
    `import { appendFileSync } from 'node:fs';
     export default () => {
       appendFileSync(process.env.REGISTRATION_LOG, 'register\\n');
       throw new Error('broken extension');
     };`,
  );
  const result = h.cli(['run', 'hello', '--model', 'faux/faux-1']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.match(/slopq: warning:/g)?.length, 1, result.stderr);
  assert.match(result.stderr, /\nslopq: .*broken\.mjs: broken extension\n/);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register']);
});

test('duplicate tools fail registration without blocking later extensions', async (t) => {
  const h = localHome(t);
  h.extension(
    'clash.mjs',
    `export default api => {
       const tool = {name:'clash', parameters:{type:'object'}, async execute(){ return {content:[]}; }};
       api.registerTool(tool);
       api.registerTool(tool);
     }`,
  );
  h.extension('good.mjs', `export default api => api.registerCommand('good-command', () => {});`);
  const errors: Error[] = [];
  const result = await createRuntime((error) => errors.push(error));
  assert.deepEqual(result.errors, errors);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Duplicate tool: clash/);
  assert.ok(result.commands.some((command) => command.name === 'good-command'));
});

test('an unsettled top-level await is reported and exits non-zero', async (t) => {
  const h = home(t);
  h.extension('never.mjs', `await new Promise(() => {}); export default () => {};`);
  const result = h.cli(['ls']);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /top-level await/i);
});

test('a command callback failure drops only that command', async (t) => {
  const h = home(t);
  h.fake();
  writeFileSync(join(h.agentDir, 'kept.md'), '---\ntools: [kept-tool]\n---\nTest');
  h.extension(
    'kept.mjs',
    `import { fauxProvider, fauxAssistantMessage } from '${pi}';
     const faux = fauxProvider({provider:'kept', models:[{id:'one'}]});
     faux.setResponses([fauxAssistantMessage('provider-ok')]);
     export default api => {
       api.registerTool({name:'kept-tool', description:'Kept', parameters:{type:'object'}, async execute() {
         return {content:[{type:'text', text:'kept'}]};
       }});
       api.registerProvider(faux.provider);
       api.registerCommand('bad', () => { throw new Error('command boom'); });
     }`,
  );
  const result = h.cli(['run', 'hello', '--agent', 'kept', '--model', 'kept/one']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'provider-ok\n');
  assert.equal(result.stderr.match(/slopq: warning:/g)?.length, 1, result.stderr);
  assert.match(result.stderr, /kept\.mjs.*command boom/);
});

test('ls, attach and logout register once per process', async (t) => {
  const { h, log } = trackRegistrations(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register', 'command']);

  writeFileSync(log, '');
  h.ok(['ls']);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register', 'command']);

  writeFileSync(log, '');
  assert.match(h.fail(['attach', id], ''), /attach requires an interactive terminal/);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register', 'command']);

  writeFileSync(log, '');
  assert.equal(h.ok(['logout', 'mistral']), 'Logged out of mistral\n');
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register', 'command']);
});

test('attach from an extension command rejects a non-terminal like the CLI command', async (t) => {
  const h = home(t);
  h.fake();
  h.extension(
    'jump.mjs',
    `export default api => api.registerCommand('jump', (command, ctx) => {
       command.argument('<id>').action(async id => {
         const attach = ctx.commands.find(command => command.name === 'attach');
         if (!attach) throw new Error('missing attach command');
         const parser = command.createCommand('slopq').exitOverride();
         const installed = parser.createCommand('attach').copyInheritedSettings(parser);
         attach.registrar(installed, ctx);
         parser.addCommand(installed);
         await parser.parseAsync(['attach', id], { from: 'user' });
       });
     });`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  assert.match(h.fail(['jump', id]), /attach requires an interactive terminal; use slopq logs/);
});

test('logout beside a broken extension removes the credential and only warns', async (t) => {
  const h = home(t);
  h.extension('broken.mjs', `throw new Error('broken extension');`);
  writeAuth(h.env, '{"mistral":{"type":"api_key","key":"fake-key"}}');
  const result = h.cli(['logout', 'mistral']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Logged out of mistral\n');
  assert.match(result.stderr, /^slopq: warning: .*broken\.mjs: broken extension\n$/);
  assert.deepEqual(readAuth(h.env), {});
});

test('models, extension login and run share one registration in a JS process', async (t) => {
  const { h, log, interaction } = localProvider(t);
  assert.deepEqual(await slopq.models('local'), ['local/one']);
  await slopq.login('local', interaction, { apiKey: true });
  assert.equal((await slopq.run('hello', { model: 'local/one' })).text, 'shared');
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register']);
  const auth = readAuth(h.env);
  assert.deepEqual(auth.local, { type: 'api_key', key: 'fake-key' });
});

test('extension login survives an unrelated broken file without reloading', async (t) => {
  const { h, log, interaction } = localProvider(t);
  h.extension('broken.mjs', `throw new Error('unrelated');`);
  const errors: Error[] = [];
  const runtime = await createRuntime((error) => errors.push(error));
  await authLogin(runtime.registry, 'local', interaction, { apiKey: true });
  await assert.rejects(
    authLogin(runtime.registry, 'missing', interaction),
    /Unknown provider: missing/,
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /broken\.mjs.*unrelated/);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['register']);
});

test('extensions see their providers immediately', async (t) => {
  const h = localHome(t);
  h.extension(
    'own.mjs',
    `import { fauxProvider } from '${pi}';
     export default api => {
       api.registerProvider(fauxProvider({provider:'own', models:[{id:'one'}]}).provider);
       if (!api.registry.getModel('own', 'one')) throw new Error('missing provider');
     }`,
  );
  const runtime = await createRuntime();
  assert.deepEqual(runtime.errors, []);
  assert.ok(runtime.registry.getProvider('own'));
});

test('using slopq while registering fails with the extension name', async (t) => {
  const h = home(t);
  const id = h.cli(['new', '--model', 'faux/faux-1']).stdout.trim();
  h.extension(
    'early.mjs',
    `import { slopq } from '@slopq/cli'; export default async () => { await slopq.models(); };`,
  );
  const expected = /early\.mjs: Cannot use slopq while extensions are registering/;
  const listed = h.cli(['ls']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stderr, expected);
  const created = h.cli(['new', '--model', 'faux/faux-1']);
  assert.equal(created.status, 1);
  assert.equal(created.stdout, '');
  assert.match(created.stderr, expected);
  assert.equal(h.cli(['send', id, 'hello']).status, 0);
  await until(() => h.events(id).some(({ type }) => type === 'error') && h.unlocked(id));
  assert.match(JSON.stringify(h.events(id)), expected);

  h.extension(
    'early.mjs',
    `import { slopq } from '@slopq/cli';
     export default () => {
       setTimeout(async () => console.log('later ' + Array.isArray(await slopq.models())), 1500);
     };`,
  );
  const later = h.cli(['ls']);
  assert.equal(later.status, 0, later.stderr);
  assert.match(later.stdout, /later true/);
});

test('an extension named help does not break CLI commands', async (t) => {
  const h = home(t);
  h.fake();
  h.extension(
    'help.mjs',
    `export default api => api.registerCommand('help', (command, ctx) => {
       command.description('Extension help').action(() => ctx.print('extension help'));
     });`,
  );
  assert.equal(h.ok(['new', '--model', 'faux/faux-1']).trim().length, 36);
  assert.equal(h.ok(['ls']), '');
  assert.equal(h.ok(['help']), 'extension help\n');
  const help = h.ok(['--help']);
  assert.match(help, /^\s+help\s+Extension help$/m);
  assert.equal(help.match(/^\s+help\b/gm)?.length, 1);
  assert.doesNotMatch(help, /^\s+help \[command\]/m);
  assert.match(h.ok(['ls', '--help']), /Usage: slopq ls/);
});
