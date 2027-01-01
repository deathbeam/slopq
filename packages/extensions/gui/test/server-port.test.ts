import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { request, startGui } from '../../../../test/support/gui.ts';
import { localHome, until } from '../../../../test/support/home.ts';

test('uses another port when 1337 is busy', async (t) => {
  const blocker = createServer();
  let held = false;
  let busy = false;
  let stopped = false;
  async function hold() {
    while (!held && !stopped) {
      const listening = await new Promise<boolean>((resolve, reject) => {
        function fail(error: NodeJS.ErrnoException) {
          blocker.off('listening', ready);
          if (error.code === 'EADDRINUSE') {
            busy = true;
            resolve(false);
          } else reject(error);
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
  // Another process or GUI test can hold 1337 and release it before the child binds, so retry
  // until the GUI picks another port.
  await until(() => failure !== undefined || held || busy);

  const h = localHome(t);
  for (;;) {
    if (failure) throw failure;
    const gui = await startGui(t, h.env);
    if (gui.port !== 1337) {
      assert.equal((await request(gui.port, '/')).status, 200);
      break;
    }
    await gui.stop();
  }
});
