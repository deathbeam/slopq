import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { run } from '../packages/cli/src/agent.ts';
import { createRuntime, type Runtime } from '../packages/cli/src/extensions.ts';
import { sessionConfig, sessionData } from '../packages/cli/src/session.ts';
import { home, localHome } from './support/home.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

async function execute(runtime: Runtime, text: string) {
  return (await run(await sessionConfig({ model: 'local/one' }), text, runtime)).text;
}

test('beforeModelCall composes handlers after request preparation and conversion', async (t) => {
  const h = localHome(t);
  h.extension(
    'context.mjs',
    `import { contentText, fauxAssistantMessage, fauxProvider } from '${pi}';
     const faux = fauxProvider({ provider: 'local', models: [{ id: 'one' }] });
     faux.setResponses([({ messages }) => fauxAssistantMessage(messages
       .filter(message => message.role === 'user')
       .map(message => contentText(message.content)).join('|'))]);
     export default api => {
       api.registerProvider(faux.provider);
       api.on('prepareRequest', ({ context }) => ({ context: {
         ...context,
         messages: [...context.messages, { role: 'user', content: 'prepared' }],
       } }));
       api.on('beforeModelCall', ({ context }) => ({ ...context, messages: [...context.messages, { role: 'user', content: 'transformed' }] }));
       api.on('beforeModelCall', ({ context, overflow }) => {
         if (overflow) throw Error('unexpected overflow');
         return { ...context, messages: [...context.messages,
           { role: 'user', content: [{ type: 'text', text: 'first' }] }],
         };
       });
       api.on('beforeModelCall', ({ context }) => {
         const last = context.messages.at(-1);
         if (last?.role !== 'user' || last.content[0].text !== 'first') throw Error('wrong order');
         return { ...context, messages: [...context.messages,
           { role: 'user', content: [{ type: 'text', text: 'second' }] }],
         };
       });
     };`,
  );
  assert.equal(
    await execute(await createRuntime(), 'prompt'),
    'prompt|prepared|transformed|first|second',
  );
});

test('beforeModelCall receives the original context for one overflow retry', async (t) => {
  const h = localHome(t);
  const log = join(h.env.HOME, 'calls.jsonl');
  h.settings({ retry: { maxRetries: 0 } });
  h.extension(
    'overflow.mjs',
    `import { appendFileSync } from 'node:fs';
     import { contentText, fauxAssistantMessage, fauxProvider } from '${pi}';
     const faux = fauxProvider({ provider: 'local', models: [{ id: 'one', contextWindow: 10000 }] });
     let calls = 0;
     function respond({ messages }) {
       faux.appendResponses([respond]);
       calls++;
       const text = contentText(messages.at(-1).content);
       appendFileSync(process.env.HOOK_LOG, JSON.stringify({ calls, text }) + '\\n');
       return calls === 1
         ? fauxAssistantMessage([], { stopReason: 'error',
             errorMessage: 'prompt is too long: 999 tokens > 100 maximum' })
         : fauxAssistantMessage(text);
     }
     faux.setResponses([respond]);
     export default api => {
       api.registerProvider(faux.provider);
       api.on('beforeModelCall', ({ context, overflow }) => {
         const messages = context.messages.filter(message => message.role === 'user');
         appendFileSync(process.env.HOOK_LOG, JSON.stringify({ overflow,
           texts: messages.map(message => contentText(message.content)) }) + '\\n');
         return { ...context, messages: [...context.messages, {
           role: 'user', content: [{ type: 'text', text: overflow ? 'overflow' : 'normal' }],
         }] };
       });
     };`,
  );
  h.env.HOOK_LOG = log;
  assert.equal(await execute(await createRuntime(), 'prompt'), 'overflow');
  const rows = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(rows, [
    { overflow: false, texts: ['prompt'] },
    { calls: 1, text: 'normal' },
    { overflow: true, texts: ['prompt'] },
    { calls: 2, text: 'overflow' },
  ]);
});

test('beforeModelCall does not retry a deep-equal overflow replacement', async (t) => {
  const h = localHome(t);
  const log = join(h.env.HOME, 'provider-calls');
  h.env.CALL_LOG = log;
  h.settings({ retry: { maxRetries: 0 } });
  h.extension(
    'equal.mjs',
    `import { appendFileSync } from 'node:fs';
     import { fauxAssistantMessage, fauxProvider } from '${pi}';
     const faux = fauxProvider({ provider: 'local', models: [{ id: 'one', contextWindow: 10000 }] });
     function respond() {
       faux.appendResponses([respond]);
       appendFileSync(process.env.CALL_LOG, 'call\\n');
       return fauxAssistantMessage([], { stopReason: 'error',
         errorMessage: 'prompt is too long: 999 tokens > 100 maximum' });
     }
     faux.setResponses([respond]);
     export default api => {
       api.registerProvider(faux.provider);
       api.on('beforeModelCall', ({ context }) => ({ ...context }));
     };`,
  );
  await assert.rejects(execute(await createRuntime(), 'prompt'), /prompt is too long/);
  assert.equal(readFileSync(log, 'utf8'), 'call\n');
});

test('beforeModelCall errors end the turn before dispatch', async (t) => {
  const h = localHome(t);
  const log = join(h.env.HOME, 'provider-calls');
  h.env.CALL_LOG = log;
  h.extension(
    'failure.mjs',
    `import { appendFileSync } from 'node:fs';
     import { fauxAssistantMessage, fauxProvider } from '${pi}';
     const faux = fauxProvider({ provider: 'local', models: [{ id: 'one' }] });
     faux.setResponses([() => {
       appendFileSync(process.env.CALL_LOG, 'call\\n');
       return fauxAssistantMessage('unexpected');
     }]);
     export default api => {
       api.registerProvider(faux.provider);
       api.on('beforeModelCall', () => { throw Error('hook failed'); });
     };`,
  );
  await assert.rejects(execute(await createRuntime(), 'prompt'), /hook failed/);
  assert.equal(existsSync(log), false);
});

test('ctx.data persists JSON, treats corrupt data as missing and clears with the session', async (t) => {
  const h = home(t);
  h.fake();
  h.extension(
    'data.mjs',
    `export default api => api.on('beforeModelCall', ({ context }, ctx) => {
       const count = (ctx.data.get('count')?.value ?? 0) + 1;
       ctx.data.set('count', { value: count });
       return { ...context, messages: [...context.messages, {
         role: 'user', content: [{ type: 'text', text: 'count-' + count }],
       }] };
     });`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  async function send(text: string) {
    h.ok(['send', id, text]);
    await h.idle(id);
    return h.ok(['result', id]);
  }
  assert.equal(await send('first'), 'count-1\n');
  assert.equal(await send('second'), 'count-2\n');
  const file = h.path(id, 'extension-data/count.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { value: 2 });
  writeFileSync(file, '{broken');
  assert.equal(await send('corrupt'), 'count-1\n');
  h.ok(['clear', id]);
  assert.equal(existsSync(h.path(id, 'extension-data')), false);
  assert.equal(await send('after clear'), 'count-1\n');
});

test('ctx.data is memory-only for one-off runs', async (t) => {
  const h = localHome(t);
  h.extension(
    'memory.mjs',
    `import { contentText, fauxAssistantMessage, fauxProvider } from '${pi}';
     const faux = fauxProvider({ provider: 'local', models: [{ id: 'one' }] });
     faux.setResponses([({ messages }) => fauxAssistantMessage(contentText(messages.at(-1).content))]);
     export default api => {
       api.registerProvider(faux.provider);
       api.on('beforeModelCall', ({ context }, ctx) => {
         ctx.data.set('value', { text: 'remembered' });
         return context;
       });
       api.on('beforeModelCall', ({ context }, ctx) => ({
         ...context,
         messages: [...context.messages, { role: 'user',
           content: [{ type: 'text', text: ctx.data.get('value').text }] }],
       }));
     };`,
  );
  const runtime = await createRuntime();
  assert.equal(await execute(runtime, 'prompt'), 'remembered');
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
});

test('one-off run data is removed when the run ends, including failures', async (t) => {
  const h = localHome(t);
  h.settings({ retry: { maxRetries: 0 } });
  const ids = join(h.env.HOME, 'run-ids');
  h.env.RUN_IDS = ids;
  h.extension(
    'leak.mjs',
    `import { appendFileSync } from 'node:fs';
     import { fauxAssistantMessage, fauxProvider } from '${pi}';
     import { sessionData } from '@slopq/cli';
     const faux = fauxProvider({ provider: 'local', models: [{ id: 'one' }] });
     faux.setResponses([
       fauxAssistantMessage('ok'),
       fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'failed' }),
     ]);
     export default api => {
       const wrap = (stream) => (model, context, options) => {
         appendFileSync(process.env.RUN_IDS, options?.sessionId + '\\n');
         sessionData(options?.sessionId).set('leak', 'set-during-run');
         return stream(model, context, options);
       };
       api.registerProvider({
         ...faux.provider,
         stream: wrap(faux.provider.stream),
         streamSimple: wrap(faux.provider.streamSimple),
       });
     };`,
  );
  const runtime = await createRuntime();
  assert.equal(await execute(runtime, 'success'), 'ok');
  await assert.rejects(execute(runtime, 'failure'), /failed/);
  const idsSeen = readFileSync(ids, 'utf8').trim().split('\n');
  assert.equal(idsSeen.length, 2);
  for (const id of idsSeen) assert.equal(sessionData(id).get('leak'), undefined);
});

test('ctx.data rejects keys that could leave its directory', async (t) => {
  const h = localHome(t);
  h.extension(
    'unsafe.mjs',
    `import { fauxProvider } from '${pi}';
     export default api => {
       api.registerProvider(fauxProvider({ provider: 'local', models: [{ id: 'one' }] }).provider);
       api.on('beforeModelCall', (input, ctx) => {
         ctx.data.set('../escape', true);
         return input.context;
       });
     };`,
  );
  await assert.rejects(execute(await createRuntime(), 'prompt'), /Invalid extension data key/);
  assert.equal(existsSync(join(h.env.HOME, 'escape.json')), false);
});

test('withSession supplies the owned context and nextRequest without failing the session', async (t) => {
  const h = home(t);
  h.fake();
  h.extension(
    'owned.mjs',
    `import { contentText } from '${pi}';
     export default api => {
       api.registerCommand('inspect-session', (command, commandCtx) => {
         command.argument('<id>').action(async id => {
           const result = await commandCtx.slopq.withSession(id, async (ctx, nextRequest) => {
             ctx.data.set('visited', true);
             const request = await nextRequest();
             return [ctx.session.id, request.model.provider + '/' + request.model.id,
               request.context.messages.map(message => contentText(message.content)).join('|'),
               ctx.data.get('visited')].join(':');
           }, { signal: commandCtx.signal });
           commandCtx.print(result);
         });
       });
       api.registerCommand('fail-session', (command, commandCtx) => {
         command.argument('<id>').action(id => commandCtx.slopq.withSession(id, async () => {
           throw Error('operation failed');
         }));
       });
     };`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    h.path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'saved' }], timestamp: 1 })}\n`,
  );
  const inspected = h.ok(['inspect-session', id]);
  assert.ok(inspected.startsWith(`${id}:faux/faux-1:${h.json(id, 'meta').systemPrompt}`));
  assert.ok(inspected.endsWith('|saved:true\n'));
  assert.equal(h.json(id, 'status').state, 'idle');
  assert.match(h.fail(['fail-session', id]), /operation failed/);
  assert.equal(h.json(id, 'status').state, 'idle');
  assert.equal(
    h.events(id).some((event) => event.type === 'error'),
    false,
  );
  writeFileSync(h.path(id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  assert.match(h.fail(['inspect-session', id]), /Session is busy/);
});
