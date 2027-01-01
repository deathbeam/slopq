import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { request, startGui } from '../../../../test/support/gui.ts';
import { localHome } from '../../../../test/support/home.ts';

test('uses another port when 1337 is busy', async (t) => {
  const blocker = createServer();
  let held = false;
  await new Promise<void>((resolve, reject) => {
    function fail(error: NodeJS.ErrnoException) {
      blocker.off('listening', ready);
      if (error.code === 'EADDRINUSE') resolve();
      else reject(error);
    }
    function ready() {
      blocker.off('error', fail);
      held = true;
      resolve();
    }
    blocker.once('error', fail);
    blocker.once('listening', ready);
    blocker.listen(1337, '127.0.0.1');
  });
  if (held)
    t.after(
      () =>
        new Promise<void>((resolve) => {
          blocker.close(() => resolve());
        }),
    );

  const h = localHome(t);
  const gui = await startGui(t, h.env);
  assert.notEqual(gui.port, 1337);
  assert.equal((await request(gui.port, '/')).status, 200);
});
