import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { openStream, request, startGui } from '../../../../test/support/gui.ts';
import { localHome, until } from '../../../../test/support/home.ts';

function writePrompt(h: ReturnType<typeof localHome>, id: string, text: string) {
  writeFileSync(
    h.path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() })}\n`,
  );
}

test('session list is trimmed, shared and silent when unchanged', async (t) => {
  const h = localHome(t);
  h.fake();
  const pending = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const other = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(pending);
  const longPrompt = 'A very long prompt that must not be sent in full. '.repeat(20);
  writePrompt(h, pending, longPrompt);
  h.markUsed(other);
  writePrompt(h, other, 'other session');
  writeFileSync(h.path(pending, 'inbox/queued'), JSON.stringify({ text: 'queued' }));

  const gui = await startGui(t, h.env);
  const listed = await request(gui.port, '/api/sessions', {
    headers: { 'x-slopq-token': gui.token },
  });
  assert.equal(listed.status, 200);
  const rows = JSON.parse(listed.body) as Record<string, unknown>[];
  const row = rows.find((entry) => entry.id === pending);
  assert.ok(row);
  assert.equal(row.state, 'pending');
  assert.equal(row.agent, 'default');
  assert.equal(row.cwd, h.env.HOME);
  assert.equal(typeof row.activity, 'number');
  assert.equal(typeof row.prompt, 'string');
  assert.ok((row.prompt as string).length <= 200);
  assert.ok((row.prompt as string).startsWith('A very long prompt'));
  assert.deepEqual(Object.keys(row).sort(), [
    'activity',
    'agent',
    'cwd',
    'id',
    'model',
    'prompt',
    'state',
    'thinking',
  ]);
  assert.equal(row.model, 'faux/faux-1');
  assert.equal(row.thinking, 'off');

  // Two clients share the same session stream and snapshot.
  const one = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  const two = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    assert.equal(one.status, 200);
    assert.equal(two.status, 200);
    assert.ok((one.headers['content-type'] ?? '').startsWith('text/event-stream'));
    await until(() => one.messages.length >= 1 && two.messages.length >= 1);
    const first = one.messages[0] as { type: string; upsert: { id: string }[]; remove: string[] };
    assert.equal(first.type, 'sessions');
    assert.ok(first.upsert.some((entry) => entry.id === pending));
    assert.ok(first.upsert.some((entry) => entry.id === other));
    assert.deepEqual(first.remove, []);
    assert.equal(two.messages.length, 1);

    // Nothing changed, so the 2s active refresh sends no traffic.
    await sleep(2300);
    assert.equal(one.messages.length, 1);
    assert.equal(two.messages.length, 1);

    // Only the changed row is sent.
    writeFileSync(h.path(pending, 'inbox/second'), JSON.stringify({ text: 'second' }));
    await until(() => one.messages.length >= 2 && two.messages.length >= 2, 5000);
    const delta = one.messages[1] as {
      type: string;
      upsert: { id: string; activity: number }[];
      remove: string[];
    };
    assert.equal(delta.type, 'sessions');
    assert.deepEqual(
      delta.upsert.map((entry) => entry.id),
      [pending],
    );
    assert.deepEqual(delta.remove, []);
    assert.equal(two.messages.length, 2);
  } finally {
    one.close();
    two.close();
  }
});

test('session stream refreshes on reconnect after no clients are connected', async (t) => {
  const h = localHome(t);
  h.fake();
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(first);
  writePrompt(h, first, 'first session');
  const gui = await startGui(t, h.env);

  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  await until(() => stream.messages.length >= 1);
  stream.close();
  await sleep(100);

  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(second);
  writePrompt(h, second, 'second session');

  const replay = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await until(() => replay.messages.length >= 1);
    const snapshot = replay.messages[0] as { type: string; upsert: { id: string }[] };
    assert.ok(snapshot.upsert.some((entry) => entry.id === first));
    assert.ok(snapshot.upsert.some((entry) => entry.id === second));
    const config = await request(gui.port, '/api/config', {
      headers: { 'x-slopq-token': gui.token },
    });
    assert.equal(config.status, 200);
  } finally {
    replay.close();
  }
});
