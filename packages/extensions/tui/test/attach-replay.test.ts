import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { plain, tty } from '../../../../test/support/attach-helpers.ts';
import { home, until } from '../../../../test/support/home.ts';

type Render = { transcript: boolean; footer: boolean; home: boolean; draft: boolean };

test('PTY attach replays a session into one drawing after the first state', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const renderLog = join(env.HOME, 'renders.jsonl');
  const ready = join(env.HOME, 'replay-ready');
  const proceed = join(env.HOME, 'replay-proceed');
  env.RENDER_LOG = renderLog;
  h.preload(`import { appendFileSync } from 'node:fs';
    import { existsSync } from 'node:fs';
    import { stripVTControlCharacters as plain } from 'node:util';
    const { TuiMainScreen } = await import(${JSON.stringify(import.meta.resolve('@earendil-works/pi-tui'))});
    const log = process.env.RENDER_LOG;
    const doRender = TuiMainScreen.prototype.doRender;
    TuiMainScreen.prototype.doRender = function (...args) {
      const result = doRender.apply(this, args);
      if (log) {
        const text = plain(this.previousLines.join('\\n'));
        appendFileSync(log, JSON.stringify({
          transcript: text.includes('REPLAY-LINE'),
          footer: text.includes('idle · default · faux/faux-1'),
          home: text.includes('faux/faux-1 · ~'),
          draft: text.includes('draft during replay'),
        }) + '\\n');
      }
      return result;
    };`);
  h.extension(
    'replay.mjs',
    `import { existsSync, writeFileSync } from 'node:fs';
     import { setTimeout as sleep } from 'node:timers/promises';
     export default api => api.registerCommand('replay', (command, ctx) => {
       command.argument('<id>').action(async id => {
         const attach = ctx.commands.find(item => item.name === 'attach');
         if (!attach) throw new Error('missing attach command');
         const slopq = new Proxy(ctx.slopq, {
           get(target, property) {
             if (property === 'logs') return async function* (_id, options) {
               const signal = options?.signal;
               for (let i = 0; i < 5; i++) {
                 if (signal?.aborted) return;
                 yield { type: 'event', event: { type: 'user', requestId: 'r' + i } };
                 yield { type: 'message', message: { role: 'user', requestId: 'r' + i, content: [{ type: 'text', text: 'REPLAY-LINE ' + i }], timestamp: 0 } };
                 if (i === 1) writeFileSync(${JSON.stringify(ready)}, '');
                 if (i === 1) while (!existsSync(${JSON.stringify(proceed)})) await sleep(10);
               }
               if (signal?.aborted) return;
               yield { type: 'state', state: 'idle' };
               if (!signal || signal.aborted) return;
               await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
             };
             return Reflect.get(target, property);
           },
         });
         const parser = command.createCommand('slopq').exitOverride();
         const installed = parser.createCommand('attach').copyInheritedSettings(parser);
         attach.registrar(installed, { ...ctx, slopq });
         parser.addCommand(installed);
         await parser.parseAsync(['attach', id], { from: 'user' });
       });
     });`,
  );
  function renders(): Render[] {
    return existsSync(renderLog)
      ? readFileSync(renderLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Render)
      : [];
  }
  const screen = tty(t, env, id, 15, ['replay', id]);
  await until(() => existsSync(ready));
  screen.type('draft during replay');
  await until(() => renders().some((render) => render.draft));
  writeFileSync(proceed, '');
  await until(() => renders().some((render) => render.transcript && render.footer));
  const transcriptRenders = renders().filter((render) => render.transcript);
  assert.equal(transcriptRenders.length, 1, JSON.stringify(renders()));
  assert.deepEqual(transcriptRenders[0], {
    transcript: true,
    footer: true,
    home: true,
    draft: true,
  });
  await until(() => plain(screen.text()).includes('draft during replay'));
  screen.type('\x03');
  await screen.done();
});
