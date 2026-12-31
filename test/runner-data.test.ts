import assert from 'node:assert/strict';
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { fauxAssistantMessage } from '@earendil-works/pi-ai';

import { clear } from '../packages/cli/src/api.ts';
import {
  createSession,
  loadSession,
  sessionData,
  sessionConfig,
  sessionDir,
} from '../packages/cli/src/session.ts';
import { freshAgent } from './support/agent.ts';
import { home, runChild, withEnv } from './support/home.ts';

test('saved session data persists per key across processes and preserves meta fields', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  const created = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const dir = sessionDir(created.id);
  const metaPath = join(dir, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  meta.providerData = { mistral: 'legacy-affinity' };
  writeFileSync(metaPath, JSON.stringify(meta));
  const initialMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
  const data = sessionData(created.id);
  assert.equal(data.get('mistral'), undefined);
  data.set('mistral', 'mistral-affinity');
  assert.equal(data.get('mistral'), 'mistral-affinity');
  data.set('opencode', 'opencode-affinity');
  const structured = { token: 'abc', flags: [1, true] };
  data.set('structured', structured);
  assert.deepEqual(sessionData(created.id).get('structured'), structured);
  assert.equal(sessionData(created.id).get('opencode'), 'opencode-affinity');
  const dataDir = join(dir, 'extension-data');
  assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(join(dataDir, 'mistral.json')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), [
    'mistral.json',
    'opencode.json',
    'structured.json',
  ]);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.startsWith('.')),
    [],
  );
  assert.deepEqual(JSON.parse(readFileSync(metaPath, 'utf8')), initialMeta);
  const source = new URL('../packages/cli/src/session.ts', import.meta.url).href;
  const output = await runChild(
    h.env,
    `import { sessionData } from ${JSON.stringify(source)};
     const data = sessionData(${JSON.stringify(created.id)});
     console.log(data.get('mistral'), JSON.stringify(data.get('structured')));`,
  );
  assert.equal(output.trim(), `mistral-affinity ${JSON.stringify(structured)}`);
});

test('one-off session data is process-local and never persisted', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  sessionData(undefined).set('mistral', 'local-one');
  assert.equal(sessionData(undefined).get('mistral'), 'local-one');
  sessionData(undefined).set('opencode', 'local-two');
  assert.equal(sessionData(undefined).get('opencode'), 'local-two');
  assert.equal(sessionData('external-session').get('mistral'), undefined);
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
  const source = new URL('../packages/cli/src/session.ts', import.meta.url).href;
  const output = await runChild(
    h.env,
    `import { sessionData } from ${JSON.stringify(source)};
     console.log(sessionData(undefined).get('mistral') ?? 'fresh-process');`,
  );
  assert.equal(output.trim(), 'fresh-process');
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
});

test('session IDs without a saved directory stay process-local without touching state', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  const missing = '00000000-0000-0000-0000-000000000000';
  const other = '11111111-1111-4111-8111-111111111111';
  const opened = [sessionData('external-session'), sessionData('external-session')];
  assert.equal(opened[0].get('opened'), undefined);
  opened[0].set('opened', 'shared');
  assert.equal(opened[1].get('opened'), 'shared');
  for (const id of ['external-session', missing]) {
    sessionData(id).set('mistral', `${id}-affinity`);
    assert.equal(sessionData(id).get('mistral'), `${id}-affinity`);
  }
  assert.equal(sessionData(other).get('mistral'), undefined);
  assert.equal(sessionData('other-external').get('mistral'), undefined);
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
  const source = new URL('../packages/cli/src/session.ts', import.meta.url).href;
  for (const id of ['external-session', missing]) {
    const output = await runChild(
      h.env,
      `import { sessionData } from ${JSON.stringify(source)};
       console.log(sessionData(${JSON.stringify(id)}).get('mistral') ?? 'fresh');`,
    );
    assert.equal(output.trim(), 'fresh');
  }
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
});

test('ctx.data and providers share one store while one-off runs stay separate', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  const pi = import.meta.resolve('@earendil-works/pi-ai');
  h.extension(
    'affinity.mjs',
    `import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(pi)};
     import { sessionData } from '@slopq/cli';
     export default (api) => {
       const faux = fauxProvider({ provider: 'local', models: [{ id: 'one' }] });
       faux.setResponses([fauxAssistantMessage('ok')]);
       const wrap = (stream) => (model, context, options) => {
         const data = sessionData(options?.sessionId);
         if (data.get('seen') !== 'hook') throw Error('ctx.data and provider data differ');
         data.set('local', 'generated-affinity');
         return stream(model, context, options);
       };
       api.on('beforeModelCall', ({ context }, ctx) => {
         ctx.data.set('seen', 'hook');
         const runs = (ctx.data.get('runs') ?? 0) + 1;
         if (runs !== 1) throw Error('one-off runs shared session data');
         ctx.data.set('runs', runs);
         return context;
       });
       api.registerProvider({
         ...faux.provider,
         stream: wrap(faux.provider.stream),
         streamSimple: wrap(faux.provider.streamSimple),
       });
     };`,
  );
  await (
    await freshAgent(await sessionConfig({ model: 'local/one', cwd: h.env.HOME }))
  ).prompt('hello');
  await (
    await freshAgent(await sessionConfig({ model: 'local/one', cwd: h.env.HOME }))
  ).prompt('hello');
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);

  const created = await createSession({ model: 'local/one', cwd: h.env.HOME });
  await (await freshAgent(loadSession(created.id))).prompt('hello');
  const dir = sessionDir(created.id);
  const dataDir = join(dir, 'extension-data');
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'local.json'), 'utf8')), 'generated-affinity');
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'seen.json'), 'utf8')), 'hook');
  assert.deepEqual(
    JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')).providerData,
    undefined,
  );
  assert.equal(existsSync(join(dir, 'provider-data.json')), false);
});

test('clear removes session data before replacing history and keeps meta unchanged', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  const created = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const dir = sessionDir(created.id);
  const metaPath = join(dir, 'meta.json');
  const messagesPath = join(dir, 'messages.jsonl');
  const dataDir = join(dir, 'extension-data');
  const initialMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
  writeFileSync(messagesPath, `${JSON.stringify(fauxAssistantMessage('old'))}\n`);
  const data = sessionData(created.id);
  data.set('mistral', 'old-affinity');
  const rename = fs.renameSync;
  let dataAtReplace: boolean | undefined;
  t.mock.method(fs, 'renameSync', ((...args: unknown[]) => {
    if (args[1] === messagesPath) dataAtReplace = existsSync(dataDir);
    return (rename as (...value: unknown[]) => void)(...args);
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  try {
    await clear(created.id);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(dataAtReplace, false);
  assert.equal(readFileSync(messagesPath, 'utf8'), '');
  assert.deepEqual(JSON.parse(readFileSync(metaPath, 'utf8')), initialMeta);
  assert.equal(data.get('mistral'), undefined);
  assert.equal(sessionData(created.id).get('mistral'), undefined);
  data.set('mistral', 'new-affinity');
  assert.equal(sessionData(created.id).get('mistral'), 'new-affinity');
  const source = new URL('../packages/cli/src/session.ts', import.meta.url).href;
  await runChild(
    h.env,
    `import { clearSessionData } from ${JSON.stringify(source)};
     clearSessionData(${JSON.stringify(created.id)});`,
  );
  assert.equal(data.get('mistral'), undefined);
  assert.equal(sessionData(created.id).get('mistral'), undefined);
});
