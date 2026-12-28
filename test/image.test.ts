import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { contentText, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { slopq } from 'slopq';

import { createSlopq } from '../packages/slopq/src/api.ts';
import { loadImage } from '../packages/slopq/src/image.ts';
import { loadSession, type SessionMessage } from '../packages/slopq/src/session.ts';
import { faux } from './support/faux.ts';
import { holdRunnerLock, localHome } from './support/home.ts';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

const imageName = `${createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex')}.png`;

function userContent(messages: SessionMessage[]) {
  const user = messages.find((message) => message.role === 'user');
  assert.ok(user?.role === 'user');
  return user.content;
}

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
  const restored = await Array.fromAsync(slopq.messages(id));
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
