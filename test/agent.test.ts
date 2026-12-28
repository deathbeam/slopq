import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

import { run } from '../packages/slopq/src/agent.ts';
import { createRuntime } from '../packages/slopq/src/extensions.ts';
import { sessionConfig } from '../packages/slopq/src/session.ts';
import { localHome } from './support/home.ts';

test('run is stateless, accepts a signal and never installs process handlers', async (t) => {
  const { env, fake } = localHome(t);
  fake();
  const { faux } = await import('./support/faux.ts');
  const { fauxAssistantMessage } = await import('@earendil-works/pi-ai');
  const runtime = await createRuntime();
  assert.equal(await run(await sessionConfig({ model: 'faux/faux-1' }), 'hello', runtime), 'hello');
  const controller = new AbortController();
  const listeners = process.listeners('SIGINT');
  let active: AbortSignal | undefined;
  let handlers: typeof listeners | undefined;
  faux.setResponses([
    (_, options) => {
      active = options?.signal;
      handlers = process.listeners('SIGINT');
      controller.abort(new Error('cancel run'));
      return fauxAssistantMessage('discard');
    },
  ]);
  const options = { signal: controller.signal, model: 'faux/faux-1' };
  await assert.rejects(
    run(await sessionConfig(options), 'stop', runtime, options.signal),
    /cancel run/,
  );
  assert.ok(active?.aborted);
  assert.deepEqual(handlers, listeners);
  await assert.rejects(
    run(await sessionConfig(options), 'never start', runtime, options.signal),
    /cancel run/,
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});
