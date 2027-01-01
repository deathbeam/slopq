import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { request, startGui } from '../../../../test/support/gui.ts';
import { localHome } from '../../../../test/support/home.ts';

test('uses another port when 1337 is busy', async (t) => {
  const blocker = createServer();
  let held = false;
  let stopped = false;
  async function hold() {
    while (!held && !stopped) {
      const listening = await new Promise<boolean>((resolve, reject) => {
        function fail(error: NodeJS.ErrnoException) {
          blocker.off('listening', ready);
          if (error.code === 'EADDRINUSE') resolve(false);
          else reject(error);
        }
        function ready() {
          blocker.off('error', fail);
          resolve(true);
        }
        blocker.once('error', fail);
        blocker.once('listening', ready);
        blocker.listen(1337, '127.0.0.1');
      });
      if (listening) held = true;
      else await sleep(1);
    }
  }
  let failure: unknown;
  const holding = hold().catch((error: unknown) => {
    failure = error;
  });
  t.after(async () => {
    stopped = true;
    await holding;
    if (failure) throw failure;
    if (held)
      await new Promise<void>((resolve) => {
        blocker.close(() => resolve());
      });
  });
  // If another process already holds 1337, start the GUI while hold() keeps retrying to take it over.
  await Promise.race([holding, sleep(100)]);

  const h = localHome(t);
  const gui = await startGui(t, h.env);
  assert.notEqual(gui.port, 1337);
  assert.equal((await request(gui.port, '/')).status, 200);
});
