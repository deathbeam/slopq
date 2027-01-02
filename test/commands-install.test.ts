import assert from 'node:assert/strict';
import test from 'node:test';

import { createSession } from '../packages/cli/src/session.ts';
import { localHome } from './support/home.ts';

test('an extension command captures the output of a command run through createCommands', (t) => {
  const h = localHome(t);
  h.fake();
  h.extension(
    'capture-new.mjs',
    `import { createCommands } from '@slopq/cli';
     export default api => api.registerCommand('capture-new', (command, ctx) => {
       command.action(async () => {
         const commands = createCommands(ctx, api.registry, { helpWidth: () => 100 });
         const result = await commands.run('/new --model faux/faux-1');
         if (!result || result.error) throw new Error(result?.error ?? 'no result');
         ctx.print(JSON.stringify(result.output.trimEnd().split('\\n')));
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
  for (const session of [parent, worker, other]) await h.markUsed(session.id);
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
    `import { createCommands } from '@slopq/cli';
     async function run(api, ctx, name, args, session) {
       let rows = null;
       const slopq = name === 'ls'
         ? {
             ...ctx.slopq,
             ls: async function* (options) {
               rows = [];
               for await (const row of ctx.slopq.ls(options)) {
                 rows.push(row);
                 yield row;
               }
             },
           }
         : ctx.slopq;
       const commands = createCommands({ ...ctx, session, slopq }, api.registry, {
         helpWidth: () => 100,
       });
       const completion = await commands.complete('/' + name + ' ');
       const result = await commands.run('/' + [name, ...args].join(' '));
       return {
         lines: result?.output.trimEnd().split('\\n').filter(Boolean) ?? [],
         rows: rows?.map(row => row.id) ?? null,
         output: result?.output ?? '',
         error: result?.error ?? null,
         completion:
           completion && completion !== 'fallback' && completion !== null
             ? completion.items
             : null,
       };
     }
     export default api => {
       api.registerCommand('capture', (command, ctx) => {
         command.argument('<id>', 'session ID').action(async id => {
           const session = await ctx.slopq.get(id);
           ctx.print(JSON.stringify({
             names: ctx.commands.map(item => item.name),
             ls: await run(api, ctx, 'ls', [], session),
             where: await run(api, ctx, 'where', ['hi'], session),
             choose: await run(api, ctx, 'choose', ['alpha'], session),
             usage: await run(api, ctx, 'ls', ['--bad'], session),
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
  assert.ok(payload.names.includes('logs'));
  assert.ok(payload.names.includes('choose'));
  assert.ok(!payload.names.includes('broken'));
  for (const name of ['run', 'send', 'wait']) assert.ok(!payload.names.includes(name), name);
  assert.deepEqual([...payload.ls.rows].sort(), [parent.id, worker.id].sort());
  assert.equal(payload.ls.lines.length, payload.ls.rows.length);
  assert.deepEqual(payload.where.lines, [`inner hi ${parent.id}`]);
  assert.deepEqual(payload.choose.lines, ['chose alpha']);
  assert.deepEqual(payload.choose.completion, [
    { value: 'alpha', label: 'alpha', description: 'Alpha' },
  ]);
  assert.equal(payload.usage.rows, null);
  assert.equal(payload.usage.error, null);
  assert.match(payload.usage.output, /unknown option '--bad'/);
});
