import assert from 'node:assert/strict';
import test from 'node:test';

import { openStream, postGui, request, startGui } from '../../../../test/support/gui.ts';
import { localHome, until } from '../../../../test/support/home.ts';

test('POST /api/settle settles stopped chats, rejects workers and guards the origin', async (t) => {
  const h = localHome(t);
  h.fake();
  const parent = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const unsettled = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const worker = h.ok(['new', '--model', 'faux/faux-1', '--parent', parent]).trim();
  h.markUsed(parent);
  h.markUsed(unsettled);
  const gui = await startGui(t, h.env);
  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await until(() => stream.messages.length >= 1);
    const body = JSON.stringify({ id: unsettled });
    const headers = {
      'x-slopq-token': gui.token,
      'content-type': 'application/json',
    };
    assert.equal(
      (
        await request(gui.port, '/api/settle', {
          method: 'POST',
          headers: { ...headers, origin: gui.origin, 'x-slopq-token': 'wrong' },
          body,
        })
      ).status,
      401,
    );
    for (const origin of [undefined, 'http://127.0.0.1:1', 'http://evil.example']) {
      const response = await request(gui.port, '/api/settle', {
        method: 'POST',
        headers: {
          ...headers,
          ...(origin === undefined ? {} : { origin }),
        },
        body,
      });
      assert.equal(response.status, 403, String(origin));
    }
    const rejectedWorker = await postGui(gui, '/api/settle', { id: worker });
    assert.equal(rejectedWorker.status, 400);
    assert.match(JSON.parse(rejectedWorker.body).error, /worker/);
    const missing = await postGui(gui, '/api/settle', { id: '  ' });
    assert.equal(missing.status, 400);

    const response = await postGui(gui, '/api/settle', { id: unsettled });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), {});
    assert.equal(typeof h.json(unsettled, 'meta').settled, 'number');
    assert.equal(h.json(parent, 'meta').settled, undefined);
    await until(
      () =>
        stream.messages.some((message) => {
          const update = message as { type?: string; upsert?: { id: string; active: boolean }[] };
          return (
            update.type === 'sessions' &&
            update.upsert?.some((row) => row.id === unsettled && row.active === false) === true
          );
        }),
      5000,
    );
  } finally {
    stream.close();
  }
});
