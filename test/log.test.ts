import assert from 'node:assert/strict';
import fs, { appendFileSync, linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import {
  createEventWriter,
  lastRecord,
  parseRecords,
  readBatches,
} from '../packages/cli/src/log.ts';
import { listSessions, runAsOwner } from '../packages/cli/src/runner.ts';
import { createSession, readStatus, sessionDir } from '../packages/cli/src/session.ts';
import { freshRuntime, localHome } from './support/home.ts';
import { readEvents } from './support/logs.ts';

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
    assert.deepEqual(await lastRecord(history), {
      record: last,
      end: committed.length,
      torn: true,
    });
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    (await createEventWriter(path(id)))({ type: 'clear' });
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
  const repaired = Buffer.concat([
    committed,
    Buffer.from('{"seq":43,"time":1700000000000,"type":"clear"}\n'),
  ]);
  assert.deepEqual(readFileSync(events), repaired);
  assert.deepEqual(await lastRecord(events), {
    record: { seq: 43, time: 1_700_000_000_000, type: 'clear' },
    end: repaired.length,
    torn: false,
  });
});

test('readers resume at LF byte offsets, preserve raw JSON and stop following on abort', async (t) => {
  const h = localHome(t);
  const { ok, path } = h;
  const id = (
    await createSession({ model: 'faux/faux-1', cwd: h.env.HOME }, undefined, await freshRuntime())
  ).id;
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
  assert.equal(
    ok(['logs', id, '--type', 'event']),
    `${JSON.stringify({ type: 'event', event: { text: '👋' } })}\n`,
  );
  assert.deepEqual(await readEvents(slopq, id), [{ text: '👋' }]);
  const controller = new AbortController();
  const stream = slopq.logs(id, { type: ['event'], watch: true, signal: controller.signal });
  assert.deepEqual((await stream.next()).value, { type: 'event', event: { text: '👋' } });
  appendFileSync(log, 'next"}\n');
  assert.deepEqual((await stream.next()).value, { type: 'event', event: { text: 'next' } });
  const pending = stream.next();
  controller.abort();
  assert.ok((await pending).done);
});

test('event followers drain committed events and end when their session is deleted', async (t) => {
  const h = localHome(t);
  const { path } = h;
  const id = (
    await createSession({ model: 'faux/faux-1', cwd: h.env.HOME }, undefined, await freshRuntime())
  ).id;
  const log = path(id, 'events.jsonl');
  const first = { seq: 1, type: 'user', text: 'first' } as const;
  const last = { seq: 2, type: 'user', text: 'last' } as const;
  writeFileSync(log, `${JSON.stringify(first)}\n`);
  const signal = AbortSignal.timeout(30000);
  const stream = slopq.logs(id, { type: ['event'], watch: true, signal });
  assert.deepEqual((await stream.next()).value, { type: 'event', event: first });
  appendFileSync(log, `${JSON.stringify(last)}\n`);
  fs.rmSync(path(id), { recursive: true, force: true });
  assert.deepEqual((await stream.next()).value, { type: 'event', event: last });
  const ending = await stream.next();
  assert.equal(signal.aborted, false, 'follower did not end after session deletion');
  assert.ok(ending.done);
});

test('message followers read across clear and end when their session is deleted', async (t) => {
  const h = localHome(t);
  const { path } = h;
  const id = (
    await createSession({ model: 'faux/faux-1', cwd: h.env.HOME }, undefined, await freshRuntime())
  ).id;
  const history = path(id, 'messages.jsonl');
  const first = {
    role: 'user',
    content: [{ type: 'text', text: 'old '.repeat(100) }],
    timestamp: 1,
  };
  const last = {
    role: 'user',
    content: [{ type: 'text', text: 'new '.repeat(200) }],
    timestamp: 2,
  };
  writeFileSync(history, `${JSON.stringify(first)}\n`);
  linkSync(history, join(h.env.HOME, 'messages-link.jsonl'));
  const signal = AbortSignal.timeout(30000);
  const stream = slopq.logs(id, { type: ['message'], watch: true, signal });
  assert.deepEqual((await stream.next()).value, { type: 'message', message: first });
  await slopq.clear(id);
  writeFileSync(history, `${JSON.stringify(last)}\n`);
  assert.deepEqual((await stream.next()).value, { type: 'message', message: last });
  fs.rmSync(path(id), { recursive: true, force: true });
  const ending = await stream.next();
  assert.equal(signal.aborted, false, 'follower did not end after session deletion');
  assert.ok(ending.done);
});

test('a non-watch message-only logs read touches only messages.jsonl', async (t) => {
  const h = localHome(t);
  const session = await createSession(
    {
      model: 'faux/faux-1',
      cwd: h.env.HOME,
    },
    undefined,
    await freshRuntime(),
  );
  const message = {
    role: 'user',
    content: [{ type: 'text', text: 'only message' }],
    timestamp: 1,
  };
  writeFileSync(h.path(session.id, 'messages.jsonl'), `${JSON.stringify(message)}\n`);
  rmSync(h.path(session.id, 'events.jsonl'));
  rmSync(h.path(session.id, 'status.json'));
  assert.deepEqual(await Array.fromAsync(slopq.logs(session.id, { type: ['message'] })), [
    { type: 'message', message },
  ]);
});

test('a filtered message watch detects a clear from events without yielding them', async (t) => {
  const h = localHome(t);
  const session = await createSession(
    {
      model: 'faux/faux-1',
      cwd: h.env.HOME,
    },
    undefined,
    await freshRuntime(),
  );
  const events = h.path(session.id, 'events.jsonl');
  const history = h.path(session.id, 'messages.jsonl');
  const old = {
    role: 'assistant',
    content: [{ type: 'text', text: 'old '.repeat(200) }],
    timestamp: 1,
  };
  const fresh = {
    role: 'user',
    content: [{ type: 'text', text: 'new' }],
    timestamp: 2,
  };
  writeFileSync(history, `${JSON.stringify(old)}\n`);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
  const stream = slopq.logs(session.id, { type: ['message'], watch: true, signal });
  t.after(() => controller.abort());
  const first = await stream.next();
  assert.ok(!first.done);
  assert.equal(first.value.type, 'message');
  assert.deepEqual(first.value.type === 'message' ? first.value.message : undefined, old);

  appendFileSync(events, `${JSON.stringify({ seq: 1, type: 'clear' })}\n`);
  writeFileSync(history, `${JSON.stringify(fresh)}\n`);
  const second = await stream.next();
  assert.ok(!second.done);
  assert.equal(second.value.type, 'message');
  assert.deepEqual(second.value.type === 'message' ? second.value.message : undefined, fresh);
  await stream.return();
});

test('a same-process observer never sees the error status without its error event', async (t) => {
  const h = localHome(t);
  const session = await createSession(
    { model: 'faux/faux-1', cwd: h.env.HOME },
    undefined,
    await freshRuntime(),
  );
  const dir = sessionDir(session.id);
  (await createEventWriter(dir))({ type: 'clear' });
  const handle = await fsp.open(join(dir, 'events.jsonl'));
  const proto = Object.getPrototypeOf(handle) as typeof handle;
  const read = proto.read;
  await handle.close();
  const gate = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  t.mock.method(
    proto,
    'read',
    async function (this: typeof handle, ...args: Parameters<typeof read>) {
      reading.resolve();
      await gate.promise;
      return read.apply(this, args);
    },
  );
  const failing = runAsOwner(session, () => {
    throw new Error('boom');
  });
  await reading.promise;
  assert.equal(readStatus(dir).state, 'idle', 'error status appeared before the event');
  gate.resolve();
  await assert.rejects(failing, /boom/);
  assert.equal(readStatus(dir).state, 'error');
  const last = JSON.parse(
    readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').at(-1)!,
  ) as {
    type?: string;
    message?: string;
  };
  assert.equal(last.type, 'error');
  assert.equal(last.message, 'boom');
});
