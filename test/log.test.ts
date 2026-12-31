import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentEvent } from '@earendil-works/pi-agent-core';
import {
  fauxAssistantMessage,
  fauxToolCall,
  type ImageContent,
  type TranscriptContext,
  type UserMessage,
} from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import {
  createEventWriter,
  lastRecord,
  loadImages,
  parseRecords,
  readBatches,
  saveImages,
} from '../packages/cli/src/log.ts';
import { listSessions } from '../packages/cli/src/runner.ts';
import { createSession, loadSession } from '../packages/cli/src/session.ts';
import { freshAgent } from './support/agent.ts';
import { faux } from './support/faux.ts';
import { freshRuntime, localHome } from './support/home.ts';
import { readEvents, readMessages } from './support/logs.ts';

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
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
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
  const repaired = Buffer.concat([
    committed,
    Buffer.from('{"seq":43,"time":1700000000000,"type":"clear"}\n'),
  ]);
  assert.deepEqual(readFileSync(events), repaired);
  assert.deepEqual(lastRecord(events), {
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
  const signal = AbortSignal.timeout(5000);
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
  const signal = AbortSignal.timeout(5000);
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

const image: ImageContent = {
  type: 'image',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==',
  mimeType: 'image/png',
};

const imageName = `${createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex')}.png`;

function imagesDir(h: ReturnType<typeof localHome>) {
  return join(h.env.XDG_STATE_HOME, 'slopq/images');
}

async function attach(session: Parameters<typeof freshAgent>[0], attached: ImageContent) {
  faux.setResponses([fauxAssistantMessage('done')]);
  const agent = await freshAgent(session);
  await agent.prompt('inspect', [attached]);
  return agent;
}

function firstUser(context: TranscriptContext) {
  const message = context.messages.find((message) => message.role === 'user');
  assert.ok(message?.role === 'user');
  return message;
}

test('saved images are deduplicated and restored byte-identically for models and clients', async (t) => {
  const h = localHome(t);
  const first = await createSession(
    { model: 'faux/faux-1', cwd: h.env.HOME },
    undefined,
    await freshRuntime(),
  );
  const original = structuredClone(image);
  const events: AgentEvent[] = [];
  faux.setResponses([fauxAssistantMessage('done')]);
  const agent = await freshAgent(first, (event) => {
    events.push(structuredClone(event));
  });
  await agent.prompt('inspect', [image]);

  assert.deepEqual(image, original);
  const event = events.find(
    (event) => event.type === 'message_end' && event.message.role === 'user',
  );
  assert.ok(event?.type === 'message_end' && event.message.role === 'user');
  assert.deepEqual(event.message.content, [{ type: 'text', text: 'inspect' }, original]);
  const originalUser = agent.state.messages.find((message) => message.role === 'user');
  assert.ok(originalUser?.role === 'user');
  assert.deepEqual(originalUser.content, event.message.content);

  const raw = h.messages(first.id)[0];
  assert.ok(raw.role === 'user');
  assert.deepEqual(raw.content, [
    { type: 'text', text: 'inspect' },
    { type: 'image', data: null, mimeType: image.mimeType, file: imageName },
  ]);
  assert.ok(!readFileSync(h.path(first.id, 'messages.jsonl'), 'utf8').includes(image.data));
  const dir = imagesDir(h);
  const file = join(dir, imageName);
  assert.deepEqual(readdirSync(dir), [imageName]);
  assert.equal(readFileSync(file).toString('base64'), image.data);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const restored = await readMessages(slopq, first.id);
  assert.deepEqual(restored[0].content, [{ type: 'text', text: 'inspect' }, original]);

  const requests: TranscriptContext[] = [];
  faux.setResponses([
    (context) => {
      requests.push(structuredClone(context));
      return fauxAssistantMessage('next');
    },
  ]);
  await (await freshAgent(loadSession(first.id))).prompt('again');
  assert.deepEqual(firstUser(requests[0]).content, [{ type: 'text', text: 'inspect' }, original]);
  assert.equal(JSON.stringify(firstUser(requests[0])), JSON.stringify(originalUser));

  const inode = statSync(file).ino;
  const old = new Date(Date.now() - 10000);
  utimesSync(file, old, old);
  const second = await createSession(
    { model: 'faux/faux-1', cwd: h.env.HOME },
    undefined,
    await freshRuntime(),
  );
  await attach(second, image);
  assert.deepEqual(readdirSync(dir), [imageName]);
  assert.notEqual(statSync(file).ino, inode);
  assert.ok(statSync(file).mtimeMs > old.getTime());
});

test('a deleted image leaves a note and the session still runs', async (t) => {
  const h = localHome(t);
  const session = await createSession(
    { model: 'faux/faux-1', cwd: h.env.HOME },
    undefined,
    await freshRuntime(),
  );
  await attach(session, image);
  rmSync(join(imagesDir(h), imageName));

  const requests: TranscriptContext[] = [];
  faux.setResponses([
    (context) => {
      requests.push(structuredClone(context));
      return fauxAssistantMessage('after deletion');
    },
  ]);
  const agent = await freshAgent(loadSession(session.id));
  await agent.prompt('continue');
  const note = { type: 'text', text: '[image no longer available]' };
  assert.deepEqual(firstUser(requests[0]).content, [{ type: 'text', text: 'inspect' }, note]);
  const restored = await readMessages(slopq, session.id);
  assert.deepEqual(restored[0].content, [{ type: 'text', text: 'inspect' }, note]);
});

test('old inline images load unchanged without creating the image directory', async (t) => {
  const h = localHome(t);
  const session = await createSession(
    { model: 'faux/faux-1', cwd: h.env.HOME },
    undefined,
    await freshRuntime(),
  );
  const message: UserMessage = {
    role: 'user',
    content: [{ type: 'text', text: 'old' }, image],
    timestamp: 1,
  };
  appendFileSync(h.path(session.id, 'messages.jsonl'), `${JSON.stringify(message)}\n`);
  const agent = await freshAgent(loadSession(session.id));
  assert.deepEqual(
    agent.state.messages.filter((message) => message.role !== 'system'),
    [message],
  );
  assert.deepEqual(await readMessages(slopq, session.id), [message]);
  assert.equal(existsSync(imagesDir(h)), false);
});

test('unsupported MIME types and non-canonical base64 stay inline', async (t) => {
  const h = localHome(t);
  const session = await createSession(
    { model: 'faux/faux-1', cwd: h.env.HOME },
    undefined,
    await freshRuntime(),
  );
  const unsupported = { ...image, mimeType: 'image/avif' };
  const nonCanonical = { ...image, data: image.data.slice(0, -1) };
  faux.setResponses([fauxAssistantMessage('done')]);
  const agent = await freshAgent(session);
  await agent.prompt('inspect', [unsupported, nonCanonical]);
  const expected = [{ type: 'text', text: 'inspect' }, unsupported, nonCanonical];
  assert.deepEqual(
    agent.state.messages.find((message) => message.role === 'user')?.content,
    expected,
  );
  assert.deepEqual(h.messages(session.id)[0].content, expected);
  assert.deepEqual((await readMessages(slopq, session.id))[0].content, expected);
  assert.equal(existsSync(imagesDir(h)), false);
});

test('slopq run with a tool image writes no image files', async (t) => {
  const h = localHome(t);
  writeFileSync(join(h.agentDir, 'imager.md'), '---\ntools: [imager]\n---\nTest');
  h.extension(
    'imager.mjs',
    `export default api => api.registerTool({
      name: 'imager', description: 'Return an image',
      parameters: { type: 'object', properties: {} },
      execute: () => ({ content: [${JSON.stringify(image)}] }),
    })`,
  );
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('imager', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
  ]);
  assert.equal(
    await slopq.run('inspect', { agent: 'imager', model: 'faux/faux-1', cwd: h.env.HOME }),
    'done',
  );
  assert.equal(existsSync(imagesDir(h)), false);
});

test('client reads reject unsafe names and surface image read errors', async (t) => {
  const h = localHome(t);
  const session = await createSession(
    { model: 'faux/faux-1', cwd: h.env.HOME },
    undefined,
    await freshRuntime(),
  );
  const history = h.path(session.id, 'messages.jsonl');
  function reference(file: string) {
    const message = {
      role: 'user',
      content: [{ type: 'image', data: null, mimeType: image.mimeType, file }],
      timestamp: 1,
    };
    writeFileSync(history, `${JSON.stringify(message)}\n`);
  }

  reference('../outside.png');
  await assert.rejects(readMessages(slopq, session.id), /Invalid image file name/);
  reference(imageName);
  mkdirSync(join(imagesDir(h), imageName), { recursive: true });
  await assert.rejects(readMessages(slopq, session.id), { code: 'EISDIR' });
});

test('image storage failure keeps every message inline and resumable', async (t) => {
  const h = localHome(t);
  mkdirSync(join(h.env.XDG_STATE_HOME, 'slopq'), { recursive: true });
  writeFileSync(imagesDir(h), 'regular file');
  const session = await createSession(
    { model: 'faux/faux-1', cwd: h.env.HOME },
    undefined,
    await freshRuntime(),
  );
  faux.setResponses([fauxAssistantMessage('first')]);
  await (await freshAgent(session)).prompt('inspect', [image]);

  const requests: TranscriptContext[] = [];
  faux.setResponses([
    (context) => {
      requests.push(structuredClone(context));
      return fauxAssistantMessage('second');
    },
  ]);
  await (await freshAgent(loadSession(session.id))).prompt('again');

  const saved = h.messages(session.id);
  assert.deepEqual(
    saved.map((message) => message.role),
    ['user', 'assistant', 'user', 'assistant'],
  );
  assert.deepEqual(saved[0].content, [{ type: 'text', text: 'inspect' }, image]);
  assert.deepEqual(firstUser(requests[0]).content, [{ type: 'text', text: 'inspect' }, image]);
});

for (const [name, block] of [
  ['property order', { type: 'image', mimeType: image.mimeType, data: image.data }],
  ['extra fields', { type: 'image', mimeType: image.mimeType, data: image.data, extra: 'keep' }],
] as const) {
  test(`image save and load preserve ${name}`, async (t) => {
    localHome(t);
    const message = { role: 'user', content: [block], timestamp: 1 } as UserMessage;
    const before = JSON.stringify(message);
    const saved = JSON.parse(JSON.stringify(saveImages(message)));
    assert.equal(JSON.stringify(saveImages(saved)), JSON.stringify(saved));
    assert.equal(JSON.stringify(loadImages(saved)), before);
  });
}

for (const mimeType of ['constructor', '__proto__']) {
  test(`MIME type ${mimeType} stays inline`, async (t) => {
    const h = localHome(t);
    const message: UserMessage = {
      role: 'user',
      content: [{ ...image, mimeType }],
      timestamp: 1,
    };
    assert.equal(JSON.stringify(saveImages(message)), JSON.stringify(message));
    assert.equal(existsSync(imagesDir(h)), false);
  });
}

test('inline images with their own file field stay unchanged', async (t) => {
  localHome(t);
  const messages = [image.data, ''].map(
    (data) =>
      ({
        role: 'user',
        content: [{ type: 'image', mimeType: image.mimeType, data, file: imageName }],
        timestamp: 1,
      }) as unknown as UserMessage,
  );
  const before = messages.map((message) => JSON.stringify(message));
  const after = messages.map((message) => {
    const saved = saveImages(message);
    assert.equal(JSON.stringify(saved), JSON.stringify(message));
    return JSON.stringify(loadImages(JSON.parse(JSON.stringify(saved))));
  });
  assert.deepEqual(after, before);
});

test('empty image data stays inline without creating files', (t) => {
  const h = localHome(t);
  const message = {
    role: 'user',
    content: [{ type: 'image', mimeType: image.mimeType, data: '' }],
    timestamp: 1,
  } as UserMessage;
  assert.equal(JSON.stringify(saveImages(message)), JSON.stringify(message));
  assert.equal(existsSync(imagesDir(h)), false);
});

test('failed image writes remove the temp file and cleanup errors do not escape', (t) => {
  const h = localHome(t);
  const dir = join(imagesDir(h), imageName);
  mkdirSync(dir, { recursive: true });
  const message = {
    role: 'user',
    content: [{ ...image }],
    timestamp: 1,
  } as UserMessage;
  assert.equal(JSON.stringify(saveImages(message)), JSON.stringify(message));
  assert.deepEqual(readdirSync(imagesDir(h)), [imageName]);

  const rm = t.mock.method(fs, 'rmSync', () => {
    throw new Error('cleanup failed');
  });
  syncBuiltinESMExports();
  try {
    assert.equal(JSON.stringify(saveImages(message)), JSON.stringify(message));
    assert.equal(rm.mock.calls.length, 1);
  } finally {
    rm.mock.restore();
    syncBuiltinESMExports();
  }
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
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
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
