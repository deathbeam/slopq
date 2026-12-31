import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { contentText, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';
import { createTranscript } from '@slopq/cli/transcript';

import { createSlopq } from '../packages/cli/src/api.ts';
import { loadImage } from '../packages/cli/src/image.ts';
import { loadSession, type SessionMessage } from '../packages/cli/src/session.ts';
import { faux } from './support/faux.ts';
import { holdRunnerLock, localHome, until } from './support/home.ts';
import { readMessages } from './support/logs.ts';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

const imageName = `${createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex')}.png`;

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
    await slopq.run('look', {
      model: 'faux/faux-1',
      cwd: h.env.HOME,
      images: [Buffer.from(png, 'base64')],
    }),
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
