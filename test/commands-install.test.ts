import assert from 'node:assert/strict';
import test from 'node:test';

import { createSession } from '../packages/cli/src/session.ts';
import { localHome } from './support/home.ts';

test('open prints through the context print so a wrapped command captures it', (t) => {
  const h = localHome(t);
  h.fake();
  h.extension(
    'capture-new.mjs',
    `import { installCommand } from '@slopq/cli';
     export default api => api.registerCommand('capture-new', (command, ctx) => {
       command.action(async () => {
         const registered = ctx.commands.find(item => item.name === 'new');
         const parser = command.createCommand('slopq').exitOverride();
         const lines = [];
         installCommand(parser, registered, { ...ctx, print: text => lines.push(text) });
         await parser.parseAsync(['new', '--model', 'faux/faux-1'], { from: 'user' });
         ctx.print(JSON.stringify(lines));
       });
     });`,
  );
  const result = h.cli(['capture-new']);
  assert.equal(result.status, 0, result.stderr);
  const lines = JSON.parse(result.stdout) as string[];
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
});

test('an extension command lists and runs built-in and extension commands with its own context', async (t) => {
  const h = localHome(t);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' }, parent);
  const other = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  for (const session of [parent, worker, other]) h.markUsed(session.id);
  h.extension(
    'inner.mjs',
    `import { withCompletion } from '@slopq/cli';
     export default api => {
       api.registerCommand('where', (command, ctx) => {
         command.argument('[text]').action(text => {
           ctx.print('inner ' + text + ' ' + (ctx.session?.id ?? 'none'));
         });
       });
       api.registerCommand('choose', (command, ctx) => {
         const argument = command.createArgument('[mode]', 'mode');
         command
           .addArgument(withCompletion(argument, () => [{ value: 'alpha', description: 'Alpha' }]))
           .action(mode => ctx.print('chose ' + mode));
       });
     };`,
  );
  h.extension(
    'outer.mjs',
    `import { getCompletion, installCommand } from '@slopq/cli';
     async function run(ctx, parent, name, args, session) {
       const registered = ctx.commands.find(item => item.name === name);
       if (!registered) throw new Error('missing command ' + name);
       const lines = [];
       let rows = null;
       let output = '';
       const parser = parent
         .createCommand('slopq')
         .enablePositionalOptions()
         .configureOutput({
           writeOut: text => {
             output += text;
           },
           writeErr: text => {
             output += text;
           },
           outputError: (text, write) => write(text),
         })
         .exitOverride();
       const slopq = name === 'ls'
         ? {
             ...ctx.slopq,
             ls: async options => {
               rows = await ctx.slopq.ls(options);
               return rows;
             },
           }
         : ctx.slopq;
       const command = installCommand(parser, registered, {
         ...ctx,
         session,
         slopq,
         print: text => lines.push(text),
       });
       const completion = getCompletion(command.registeredArguments[0]);
       let failure = null;
       try {
         await parser.parseAsync([name, ...args], { from: 'user' });
       } catch (error) {
         if (
           error &&
           typeof error === 'object' &&
           typeof error.code === 'string' &&
           error.code.startsWith('commander.')
         ) {
           failure = { code: error.code, exitCode: error.exitCode, message: error.message };
         } else throw error;
       }
       return {
         lines,
         rows: rows?.map(row => row.id) ?? null,
         output,
         failure,
         completion: typeof completion === 'function' ? await completion([]) : null,
       };
     }
     export default api => {
       api.registerCommand('capture', (command, ctx) => {
         command.argument('<id>', 'session ID').action(async id => {
           const session = ctx.slopq.session(id);
           ctx.print(JSON.stringify({
             names: ctx.commands.map(item => item.name),
             ls: await run(ctx, command, 'ls', [], session),
             where: await run(ctx, command, 'where', ['hi'], session),
             choose: await run(ctx, command, 'choose', ['alpha'], session),
             usage: await run(ctx, command, 'ls', ['--bad'], session),
           }));
         });
       });
     };`,
  );
  h.extension(
    'broken.mjs',
    `export default api => api.registerCommand('broken', () => {
       throw new Error('install failed');
     });`,
  );

  const result = h.cli(['capture', parent.id]);
  assert.equal(result.status, 0, result.stderr);
  const warnings = result.stderr.trim().split('\n');
  assert.equal(warnings.length, 1, result.stderr);
  assert.match(warnings[0], /^slopq: warning: .*broken\.mjs: install failed$/);
  const payload = JSON.parse(result.stdout);
  assert.ok(payload.names.includes('ls'));
  assert.ok(payload.names.includes('capture'));
  assert.ok(payload.names.includes('where'));
  assert.ok(payload.names.includes('choose'));
  assert.ok(!payload.names.includes('broken'));
  for (const name of ['run', 'send', 'wait', 'events', 'messages'])
    assert.ok(!payload.names.includes(name), name);
  assert.deepEqual([...payload.ls.rows].sort(), [parent.id, worker.id].sort());
  assert.equal(payload.ls.lines.length, payload.ls.rows.length);
  assert.deepEqual(payload.where.lines, [`inner hi ${parent.id}`]);
  assert.deepEqual(payload.choose.lines, ['chose alpha']);
  assert.deepEqual(payload.choose.completion, [{ value: 'alpha', description: 'Alpha' }]);
  assert.deepEqual(payload.usage.lines, []);
  assert.equal(payload.usage.failure.code, 'commander.unknownOption');
  assert.equal(payload.usage.failure.exitCode, 1);
  assert.match(payload.usage.failure.message, /unknown option '--bad'/);
  assert.match(payload.usage.output, /unknown option '--bad'/);
});
