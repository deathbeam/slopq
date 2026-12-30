import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { openStream, startGui } from '../../../../test/support/gui.ts';
import { localHome, until } from '../../../../test/support/home.ts';

test('deleting the open session ends its watch', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const gui = await startGui(t, h.env, [id]);
  const stream = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
  try {
    assert.equal(stream.status, 200);
    await until(() => stream.messages.some((raw) => (raw as { type: string }).type === 'state'));
    rmSync(h.path(id), { recursive: true, force: true });
    await until(() => stream.events.some((event) => event.event === 'end'), 5000);
    const end = stream.events.find((event) => event.event === 'end');
    assert.ok(end);
    const data = JSON.parse(end.data) as { missing?: boolean; error?: string };
    assert.equal(data.missing, true);
    assert.match(data.error ?? '', /deleted|not found/i);
    await stream.closed;
  } finally {
    stream.close();
  }
});

test('opening a stream for a missing session ends instead of leaving the page silent', async (t) => {
  const h = localHome(t);
  h.fake();
  const gui = await startGui(t, h.env);
  const stream = await openStream(gui.port, `/api/stream?id=missing&token=${gui.token}`);
  try {
    assert.equal(stream.status, 200);
    await until(() => stream.events.some((event) => event.event === 'end'), 5000);
    const end = stream.events.find((event) => event.event === 'end');
    assert.ok(end);
    const data = JSON.parse(end.data) as { missing?: boolean; error?: string };
    assert.equal(data.missing, true);
    assert.match(data.error ?? '', /deleted|not found/i);
    await stream.closed;
  } finally {
    stream.close();
  }
});
