import assert from 'node:assert/strict';
import { utimesSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import { slopq } from 'slopq';

import { createSlopq } from '../../src/api.ts';
import { createSession, loadSession } from '../../src/session.ts';
import { bin, home, localHome, scriptSync } from '../support/home.ts';
import { assistantUsage, lines } from '../support/transcript-fixture.ts';

test('usage CLI aggregates calls by model and applies exact boundaries', async (t) => {
  const { ok, path, markUsed } = localHome(t);
  const parent = await createSession({ model: 'faux/faux-1' });
  const child = await createSession({}, loadSession(parent.id));
  const grandchild = await createSession({}, loadSession(child.id));
  const other = await createSession({ model: 'faux/faux-1' });
  const empty = await createSession({ model: 'faux/faux-1' });
  for (const session of [parent, child, grandchild, other, empty]) markUsed(session.id);
  const t0 = 1000;
  const t1 = 2000;
  const t2 = 3000;
  const t3 = 4000;
  writeFileSync(
    path(parent.id, 'messages.jsonl'),
    lines(
      assistantUsage(t0, { model: 'anthropic/old', cost: 99 }),
      assistantUsage(t1, {
        model: 'anthropic/a',
        cost: 1,
        input: 10,
        output: 5,
        cacheRead: 2,
        cacheWrite: 3,
      }),
      assistantUsage(t2, {
        model: 'anthropic/a',
        cost: 2,
        input: 20,
        output: 5,
        stopReason: 'error',
      }),
    ),
  );
  writeFileSync(
    path(child.id, 'messages.jsonl'),
    lines(
      assistantUsage(t1, { model: 'mistral/b', cost: 1, input: 100, stopReason: 'aborted' }),
      assistantUsage(t2, { model: 'mistral/b', cost: 1, input: 50 }),
      assistantUsage(t3, { model: 'zero/error', stopReason: 'error' }),
    ),
  );
  writeFileSync(
    path(grandchild.id, 'messages.jsonl'),
    lines(assistantUsage(t2, { model: 'grand/c', cost: 50, input: 1 })),
  );
  writeFileSync(
    path(other.id, 'messages.jsonl'),
    lines(
      assistantUsage(t2, { model: 'other/d', stopReason: 'aborted' }),
      assistantUsage(t3, { model: 'other/e', stopReason: 'aborted' }),
    ),
  );
  assert.ok(empty.id);
  const after = new Date(t1).toISOString();
  const before = new Date(t3).toISOString();
  assert.equal(
    ok(['usage', '--after', after, '--before', before]),
    [
      'grand/c\t50\t1\t0\t0\t0',
      'anthropic/a\t3\t30\t10\t5\t1',
      'mistral/b\t2\t150\t0\t0\t0',
      '',
    ].join('\n'),
  );
  assert.equal(ok(['usage', '--before', after]), 'anthropic/old\t99\t0\t0\t0\t0\n');
  assert.equal(
    ok(['usage', '--after', before, '--before', new Date(t3 + 1).toISOString()]),
    'zero/error\t0\t0\t0\t0\t1\n',
  );
});

test('usage CLI defaults to local today, supports filters and keeps pipes raw', async (t) => {
  const { env, ok, path, markUsed } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  markUsed(id);
  ok(['new', '--model', 'faux/faux-1']);
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const old = assistantUsage(midnight.getTime() - 1, { model: 'anthropic/old', cost: 7 });
  const current = assistantUsage(midnight.getTime(), {
    cost: 0.0042,
    input: 1600,
    output: 24_000_000,
    cacheRead: 1_200_000_000,
  });
  writeFileSync(path(id, 'messages.jsonl'), lines(old, current));

  assert.equal(ok(['usage']), 'faux/faux-1\t0.0042\t1600\t24000000\t1200000000\t0\n');
  assert.equal(ok(['usage', '--before', midnight.toISOString()]), 'anthropic/old\t7\t0\t0\t0\t0\n');
  assert.equal(
    ok(['usage', '--after', midnight.toISOString()]),
    'faux/faux-1\t0.0042\t1600\t24000000\t1200000000\t0\n',
  );
  assert.equal(ok(['usage', '--before', new Date(midnight.getTime() - 2).toISOString()]), '');
  assert.match(ok(['usage', '--after', '24h']), /anthropic\/old\t7/);

  const terminal = scriptSync('exec "$NODE" "$BIN" usage', {
    ...env,
    NODE: process.execPath,
    BIN: bin,
  });
  assert.equal(terminal.status, 0, terminal.stderr || terminal.stdout);
  const output = terminal.stdout.replace(/\r\n/g, '\n');
  assert.match(output, /model\s+cost\s+in\s+out\s+cache\s+errors/);
  assert.match(output, /faux\/faux-1\s+\$0\.0042\s+1\.6k\s+24M\s+1\.2B\s+0/);
  assert.match(output, /total\s+\$0\.0042\s+1\.6k\s+24M\s+1\.2B\s+0/);
  assert.ok(!output.includes('\t'));
});

test('messages reads saved records and enforces the client parent scope', async (t) => {
  const { path } = localHome(t);
  const parent = await createSession({ model: 'faux/faux-1' });
  const child = await createSession({}, loadSession(parent.id));
  const grandchild = await createSession({}, loadSession(child.id));
  const other = await createSession({ model: 'faux/faux-1' });
  const first = assistantUsage(1000, { model: 'anthropic/a', cost: 1 });
  const second = assistantUsage(2000, { model: 'anthropic/a', cost: 2 });
  writeFileSync(path(child.id, 'messages.jsonl'), lines(first, second));
  writeFileSync(path(grandchild.id, 'messages.jsonl'), lines(assistantUsage(3000)));
  writeFileSync(path(other.id, 'messages.jsonl'), lines(assistantUsage(4000)));

  assert.deepEqual(await Array.fromAsync(slopq.messages(child.id)), [first, second]);
  const bound = createSlopq(loadSession(parent.id));
  assert.deepEqual(await Array.fromAsync(bound.messages(child.id)), [first, second]);
  await assert.rejects(Array.fromAsync(bound.messages(parent.id)), /Not a child/);
  await assert.rejects(Array.fromAsync(bound.messages(grandchild.id)), /Not a child/);
  assert.equal((await Array.fromAsync(slopq.messages(other.id))).length, 1);
});

test('usage after includes a call when status and events follow its request timestamp', async (t) => {
  const { ok, path, markUsed } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  markUsed(id);
  const timestamp = Date.now() - 1000;
  writeFileSync(
    path(id, 'messages.jsonl'),
    lines(assistantUsage(timestamp, { cost: 1, input: 1 })),
  );
  const activity = Date.now() / 1000;
  for (const name of ['status.json', 'events.jsonl'])
    utimesSync(path(id, name), activity, activity);
  assert.equal(
    ok(['usage', '--after', new Date(timestamp).toISOString()]),
    'faux/faux-1\t1\t1\t0\t0\t0\n',
  );
});
