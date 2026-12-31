import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentEvent } from '@earendil-works/pi-agent-core';
import {
  contentText,
  fauxAssistantMessage,
  fauxToolCall,
  type ImageContent,
  type TranscriptContext,
  type UserMessage,
} from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';
import { createTranscript } from '@slopq/cli/transcript';

import { createSlopq } from '../packages/cli/src/api.ts';
import { loadImage, loadImages, saveImages } from '../packages/cli/src/image.ts';
import { createSession, loadSession, type SessionMessage } from '../packages/cli/src/session.ts';
import { freshAgent } from './support/agent.ts';
import { faux } from './support/faux.ts';
import { freshRuntime, holdRunnerLock, localHome, until } from './support/home.ts';
import { readMessages } from './support/logs.ts';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

function pngBytes(width: number, height: number) {
  const data = Buffer.alloc(33);
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  data.set([8, 6, 0, 0, 0], 24);
  return data;
}

function jpegBytes(width: number, height: number, metadata = 0, marker = 0xc0) {
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
  ]);
  const app1 = Buffer.alloc(metadata ? 2 + metadata : 0);
  if (metadata) {
    app1.set([0xff, 0xe1], 0);
    app1.writeUInt16BE(metadata, 2);
  }
  const sof = Buffer.alloc(13);
  sof.set([0xff, marker], 0);
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof.set([1, 1, 0x11, 0], 9);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, app1, sof]);
}

function gifBytes(width: number, height: number, version = 'GIF89a') {
  const data = Buffer.alloc(10);
  data.write(version, 0, 'ascii');
  data.writeUInt16LE(width, 6);
  data.writeUInt16LE(height, 8);
  return data;
}

function webpBytes(chunk: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number) {
  const data = Buffer.alloc(30);
  data.write('RIFF', 0);
  data.write('WEBP', 8);
  data.write(chunk, 12);
  if (chunk === 'VP8 ') {
    data.writeUInt16LE(width, 26);
    data.writeUInt16LE(height, 28);
  } else if (chunk === 'VP8L') {
    data.writeUInt32LE((width - 1) | ((height - 1) << 14), 21);
  } else {
    data.writeUIntLE(width - 1, 24, 3);
    data.writeUIntLE(height - 1, 27, 3);
  }
  return data;
}

const imageFormats = [
  ['PNG', pngBytes],
  ['JPEG', jpegBytes],
  ['GIF', gifBytes],
  ['WebP VP8', (width: number, height: number) => webpBytes('VP8 ', width, height)],
  ['WebP VP8L', (width: number, height: number) => webpBytes('VP8L', width, height)],
  ['WebP VP8X', (width: number, height: number) => webpBytes('VP8X', width, height)],
] as const;

function userContent(messages: SessionMessage[]) {
  const user = messages.find((message) => message.role === 'user');
  assert.ok(user?.role === 'user');
  return user.content;
}

test('loadImage enforces the 2000 px limit for PNG, JPEG, GIF and all WebP variants', async () => {
  for (const [format, bytes] of imageFormats) {
    assert.equal((await loadImage(bytes(2000, 2000))).type, 'image', format);
    await assert.rejects(loadImage(bytes(2001, 1)), /2001x1px exceeds/, format);
    await assert.rejects(loadImage(bytes(1, 2001)), /1x2001px exceeds/, format);
  }
});

test('loadImage reads JPEG dimensions after a long metadata segment', async () => {
  assert.equal((await loadImage(jpegBytes(2000, 2000, 60000))).type, 'image');
  await assert.rejects(loadImage(jpegBytes(2001, 2000, 60000)), /2001x2000px exceeds/);
});

test('loadImage enforces the 2000 px limit for progressive JPEG', async () => {
  assert.equal((await loadImage(jpegBytes(2000, 2000, 0, 0xc2))).type, 'image');
  await assert.rejects(loadImage(jpegBytes(2001, 1, 0, 0xc2)), /2001x1px exceeds/);
  await assert.rejects(loadImage(jpegBytes(1, 2001, 0, 0xc2)), /1x2001px exceeds/);
});

test('loadImage accepts images with truncated or malformed headers', async () => {
  const badJpegLength = Buffer.alloc(20);
  badJpegLength.set([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
  for (const data of [
    pngBytes(3000, 3000).subarray(0, 23),
    jpegBytes(3000, 3000).subarray(0, 11),
    jpegBytes(3000, 3000, 100).subarray(0, 50),
    badJpegLength,
    gifBytes(3000, 3000).subarray(0, 9),
    webpBytes('VP8 ', 3000, 3000).subarray(0, 29),
  ]) {
    assert.equal((await loadImage(data)).type, 'image');
  }
});

test('loadImage validates bytes and honors abort', async () => {
  const bytes = await loadImage(Buffer.from(png, 'base64'));
  assert.deepEqual(bytes, { type: 'image', data: png, mimeType: 'image/png' });
  await assert.rejects(loadImage(Buffer.from('text')), /Image data is not a PNG/);
  const large = Buffer.alloc(6 * 1024 * 1024);
  Buffer.from(png, 'base64').copy(large);
  await assert.rejects(loadImage(large), /Image data is too large/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(loadImage(Buffer.from(png, 'base64'), { signal: controller.signal }), {
    name: 'AbortError',
  });
});

test('CLI send --image delivers the image to the faux model and commits a file reference', async (t) => {
  const h = localHome(t);
  const requests = join(h.env.HOME, 'requests.jsonl');
  h.env.NODE_OPTIONS = `--import=${new URL('./support/image-fixture.ts', import.meta.url).href}`;
  h.env.FAUX_REQUEST_LOG = requests;
  writeFileSync(join(h.env.HOME, 'shot.png'), Buffer.from(png, 'base64'));
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();

  h.ok(['send', id, '--image', 'shot.png', 'look']);
  await h.idle(id);

  assert.deepEqual(userContent(h.messages(id)), [
    { type: 'text', text: 'look' },
    { type: 'image', data: null, mimeType: 'image/png', file: imageName },
  ]);
  assert.ok(!readFileSync(h.path(id, 'messages.jsonl'), 'utf8').includes(png));

  const request = readFileSync(requests, 'utf8')
    .trim()
    .split('\n')
    .flatMap((line) => JSON.parse(line) as SessionMessage[]);
  assert.deepEqual(userContent(request), [
    { type: 'text', text: 'look' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
});

test('client send with an image watches it back and events.jsonl hides the text and base64', async (t) => {
  const h = localHome(t);
  h.fake();
  const cwd = join(h.env.HOME, 'work');
  mkdirSync(cwd);
  const image = join(cwd, 'shot.png');
  writeFileSync(image, Buffer.from(png, 'base64'));
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const transcript = createTranscript();
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().logs(id, {
      watch: true,
      signal: controller.signal,
    }))
      transcript.apply(update);
  })().catch(() => {});
  try {
    await slopq.send(id, 'hidden prompt', { images: [image] });
    await h.idle(id);
    await until(() => transcript.items.some((item) => item.kind === 'user'));
    const user = transcript.items.find((item) => item.kind === 'user');
    assert.ok(user?.kind === 'user');
    assert.equal(user.text, 'hidden prompt');
    assert.deepEqual(user.images, [{ mimeType: 'image/png', data: png }]);
    const events = readFileSync(h.path(id, 'events.jsonl'), 'utf8');
    assert.ok(!events.includes('hidden prompt'));
    assert.ok(!events.includes(png));
    const userEvents = events
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.type === 'user');
    assert.equal(userEvents.length, 1);
    assert.equal(typeof userEvents[0]!.requestId, 'string');
    assert.equal('text' in userEvents[0]!, false);
    assert.equal('sender' in userEvents[0]!, false);
  } finally {
    controller.abort();
    await watching;
  }
});

test('client send queues image file references and rejects bad input before queuing', async (t) => {
  const h = localHome(t);
  h.fake();
  const cwd = join(h.env.HOME, 'work');
  mkdirSync(cwd);
  const image = join(cwd, 'shot.png');
  writeFileSync(image, Buffer.from(png, 'base64'));
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const release = holdRunnerLock(t, h.path(id, 'lock'));

  await assert.rejects(slopq.send(id, 'bad', { images: [join(cwd, 'missing.png')] }), /ENOENT/);
  await assert.rejects(slopq.send(id, 'bad', { images: [Buffer.from('text')] }), /not a PNG/);
  // @ts-expect-error Non-array images are rejected at runtime.
  await assert.rejects(slopq.send(id, 'bad', { images: {} }), /Expected images as an array/);
  await assert.rejects(
    // @ts-expect-error A bare image buffer is not an image list.
    slopq.send(id, 'bad', { images: new Uint8Array(Buffer.from(png, 'base64')) }),
    /Expected images as an array/,
  );
  await assert.rejects(slopq.send(id, '   ', { images: [image] }), /Images require prompt text/);
  assert.equal(await slopq.send(id, '   '), undefined);
  assert.deepEqual(h.pending(id), []);

  const request = await slopq.send(id, 'look', { images: [image] });
  assert.ok(request);
  assert.equal(h.pending(id).length, 1);
  const inbox = readFileSync(h.path(id, `inbox/${request}`), 'utf8');
  assert.ok(!inbox.includes(png));
  assert.deepEqual(JSON.parse(inbox), {
    text: 'look',
    images: [{ type: 'image', data: null, mimeType: 'image/png', file: imageName }],
  });
  assert.deepEqual(h.messages(id), []);

  release();
  await slopq.send(id, 'wake');
  await h.idle(id);
  assert.equal(contentText(userContent(h.messages(id))), 'look');
  const restored = await readMessages(slopq, id);
  assert.deepEqual(userContent(restored), [
    { type: 'text', text: 'look' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
});

test('CLI run --image delivers the image to the faux model and leaves no session or image files', async (t) => {
  const h = localHome(t);
  const requests = join(h.env.HOME, 'requests.jsonl');
  h.env.NODE_OPTIONS = `--import=${new URL('./support/image-fixture.ts', import.meta.url).href}`;
  h.env.FAUX_REQUEST_LOG = requests;
  writeFileSync(join(h.env.HOME, 'shot.png'), Buffer.from(png, 'base64'));
  assert.equal(h.ok(['run', '--model', 'faux/faux-1', '--image', 'shot.png', 'look']), 'look\n');
  const request = readFileSync(requests, 'utf8')
    .trim()
    .split('\n')
    .flatMap((line) => JSON.parse(line) as SessionMessage[]);
  assert.deepEqual(userContent(request), [
    { type: 'text', text: 'look' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
  assert.ok(!existsSync(h.env.XDG_STATE_HOME));
});

test('CLI run --image rejects a bad image before calling the model', async (t) => {
  const h = localHome(t);
  const requests = join(h.env.HOME, 'requests.jsonl');
  h.env.NODE_OPTIONS = `--import=${new URL('./support/image-fixture.ts', import.meta.url).href}`;
  h.env.FAUX_REQUEST_LOG = requests;
  writeFileSync(join(h.env.HOME, 'bad.png'), 'not an image');
  assert.match(
    h.fail(['run', '--model', 'faux/faux-1', '--image', 'bad.png', 'look']),
    /not a PNG, JPEG, GIF or WebP file/,
  );
  assert.equal(existsSync(requests), false);
  assert.ok(!existsSync(h.env.XDG_STATE_HOME));
});
test('CLI run --image resolves relative paths from the process cwd, not --cwd', async (t) => {
  const h = localHome(t);
  const requests = join(h.env.HOME, 'requests.jsonl');
  h.env.NODE_OPTIONS = `--import=${new URL('./support/image-fixture.ts', import.meta.url).href}`;
  h.env.FAUX_REQUEST_LOG = requests;
  writeFileSync(join(h.env.HOME, 'shot.png'), Buffer.from(png, 'base64'));
  const cwd = join(h.env.HOME, 'project');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'shot.png'), 'not an image');
  assert.equal(
    h.ok(['run', '--model', 'faux/faux-1', '--cwd', cwd, '--image', 'shot.png', 'look']),
    'look\n',
  );
  const request = readFileSync(requests, 'utf8')
    .trim()
    .split('\n')
    .flatMap((line) => JSON.parse(line) as SessionMessage[]);
  assert.deepEqual(userContent(request), [
    { type: 'text', text: 'look' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
});

test('client run rejects a pre-aborted signal before reading images', async (t) => {
  const h = localHome(t);
  const controller = new AbortController();
  const reason = new Error('stopped');
  controller.abort(reason);
  await assert.rejects(
    slopq.run('look', {
      model: 'faux/faux-1',
      cwd: h.env.HOME,
      images: ['missing.png'],
      signal: controller.signal,
    }),
    (error) => error === reason,
  );
});

test('client run passes images to the model without saving them', async (t) => {
  const h = localHome(t);
  let content: unknown;
  faux.setResponses([
    ({ messages }) => {
      content = messages.at(-1)?.content;
      return fauxAssistantMessage('look');
    },
  ]);
  assert.equal(
    (
      await slopq.run('look', {
        model: 'faux/faux-1',
        cwd: h.env.HOME,
        images: [Buffer.from(png, 'base64')],
      })
    ).text,
    'look',
  );
  assert.deepEqual(content, [
    { type: 'text', text: 'look' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
  assert.ok(!existsSync(h.env.XDG_STATE_HOME));
});

test('CLI send --image rejects an invalid image and blank text without queuing', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(join(h.env.HOME, 'bad.png'), 'not an image');
  writeFileSync(join(h.env.HOME, 'good.png'), Buffer.from(png, 'base64'));

  const invalid = h.fail(['send', id, '--image', 'bad.png', 'look']);
  assert.match(invalid, /not a PNG, JPEG, GIF or WebP file/);
  const blank = h.fail(['send', id, '--image', 'good.png'], '   ');
  assert.match(blank, /Images require prompt text/);
  assert.deepEqual(h.pending(id), []);
});

test('scoped send resolves image paths from the session cwd', async (t) => {
  const h = localHome(t);
  const cwd = join(h.env.HOME, 'work');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'shot.png'), Buffer.from(png, 'base64'));
  const parent = h.ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const child = h.ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  h.setParent(child, parent);
  const release = holdRunnerLock(t, h.path(child, 'lock'));
  const request = await createSlopq(loadSession(parent)).send(child, 'look', {
    images: ['shot.png'],
  });
  assert.ok(request);
  assert.deepEqual(JSON.parse(readFileSync(h.path(child, `inbox/${request}`), 'utf8')).images, [
    { type: 'image', data: null, mimeType: 'image/png', file: imageName },
  ]);
  release();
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
    (await slopq.run('inspect', { agent: 'imager', model: 'faux/faux-1', cwd: h.env.HOME })).text,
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
