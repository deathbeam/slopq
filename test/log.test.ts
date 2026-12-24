import assert from 'node:assert/strict';
import fs, { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';

import { slopq } from 'slopq';

import { createEventWriter, lastRecord, parseRecords, readBatches } from '../src/log.ts';
import { listSessions } from '../src/runner.ts';
import { localHome } from './home.ts';

test('listing, tail lookup and event recovery read only edge blocks, including oversized and torn records', async (t) => {
  const { ok, path } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const history = path(id, 'messages.jsonl');
  const events = path(id, 'events.jsonl');
  const text = '👋'.repeat(33000);
  const first = JSON.stringify({ role: 'user', content: text });
  const middle = JSON.stringify({ data: 'x'.repeat(4 * 1024 * 1024) });
  const last = { role: 'assistant', content: text, seq: 42 };
  const committed = Buffer.from(`${first}\n${middle}\n${JSON.stringify(last)}\n`);
  const torn = Buffer.from(`{"text":"${text}`).subarray(0, -1);
  const data = Buffer.concat([committed, torn]);
  writeFileSync(history, data);
  writeFileSync(events, data);

  const reads = t.mock.method(fs, 'readSync');
  const files = t.mock.method(fs, 'readFileSync');
  const asyncFiles = t.mock.method(fsp, 'readFile');
  const handle = await fsp.open(history);
  const asyncReads = t.mock.method(Object.getPrototypeOf(handle) as typeof handle, 'read');
  await handle.close();
  syncBuiltinESMExports();
  try {
    assert.equal((await listSessions())[0].prompt, text);
    assert.deepEqual(lastRecord(history), { record: last, end: committed.length, torn: true });
    createEventWriter(path(id))({ type: 'clear' });
    let bytes = 0;
    for (const { result } of [...reads.mock.calls, ...files.mock.calls]) {
      assert.ok(result !== undefined);
      bytes += typeof result === 'number' ? result : Buffer.byteLength(result);
    }
    for (const { result } of asyncFiles.mock.calls)
      bytes += Buffer.byteLength((await result) ?? '');
    assert.ok(asyncReads.mock.callCount());
    for (const { result } of asyncReads.mock.calls) bytes += (await result)?.bytesRead ?? 0;
    assert.ok(bytes >= 3 * Buffer.byteLength(text) && bytes < 1024 * 1024, `read ${bytes} bytes`);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readFileSync(history), data);
  const repaired = Buffer.concat([committed, Buffer.from('{"seq":43,"type":"clear"}\n')]);
  assert.deepEqual(readFileSync(events), repaired);
  assert.deepEqual(lastRecord(events), {
    record: { seq: 43, type: 'clear' },
    end: repaired.length,
    torn: false,
  });
});

test('readers resume at LF byte offsets, preserve raw JSON and stop following on abort', async (t) => {
  const { ok, path } = localHome(t);
  const id = slopq.new({ model: 'faux/faux-1' });
  const history = path(id, 'messages.jsonl');
  const log = path(id, 'events.jsonl');
  const line = '{ "text" : "👋" }\r\n';
  writeFileSync(history, `${line}{"text":"`);
  const [first] = await Array.fromAsync(readBatches(history));
  assert.equal(first.offset, Buffer.byteLength(line));
  assert.equal(first.data.toString(), line);
  const text = 'x'.repeat(100000);
  appendFileSync(history, `${text}"}\n`);
  const [second] = await Array.fromAsync(readBatches(history, { offset: first.offset }));
  assert.deepEqual(parseRecords(second.data), [{ text }]);
  writeFileSync(log, `${line}{"text":"`);
  assert.equal(ok(['events', id]), line);
  assert.deepEqual(await Array.fromAsync(slopq.events(id)), [{ text: '👋' }]);
  const controller = new AbortController();
  const stream = slopq.events(id, { follow: true, signal: controller.signal });
  assert.deepEqual((await stream.next()).value, { text: '👋' });
  appendFileSync(log, 'next"}\n');
  assert.deepEqual((await stream.next()).value, { text: 'next' });
  const pending = stream.next();
  controller.abort();
  assert.ok((await pending).done);
});

test('event followers drain committed events and end when their session is deleted', async (t) => {
  const { path } = localHome(t);
  const id = slopq.new({ model: 'faux/faux-1' });
  const log = path(id, 'events.jsonl');
  const first = { seq: 1, type: 'user', text: 'first' } as const;
  const last = { seq: 2, type: 'user', text: 'last' } as const;
  writeFileSync(log, `${JSON.stringify(first)}\n`);
  const signal = AbortSignal.timeout(5000);
  const stream = slopq.events(id, { follow: true, signal });
  assert.deepEqual((await stream.next()).value, first);
  appendFileSync(log, `${JSON.stringify(last)}\n`);
  fs.rmSync(path(id), { recursive: true, force: true });
  assert.deepEqual((await stream.next()).value, last);
  const ending = await stream.next();
  assert.equal(signal.aborted, false, 'follower did not end after session deletion');
  assert.ok(ending.done);
});
