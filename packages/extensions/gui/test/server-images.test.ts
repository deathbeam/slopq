import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import { openStream, request, startGui } from '../../../../test/support/gui.ts';
import { localHome, until } from '../../../../test/support/home.ts';
import { readMessages } from '../../../../test/support/logs.ts';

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

test('sends pasted images to the model and leaves image data out of the stream', async (t) => {
  const h = localHome(t);
  const requests = join(h.env.HOME, 'requests.jsonl');
  h.env.NODE_OPTIONS = `--import=${new URL('../../../../test/support/image-fixture.ts', import.meta.url).href}`;
  h.env.FAUX_REQUEST_LOG = requests;
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const gui = await startGui(t, h.env, [id]);
  const headers = {
    'x-slopq-token': gui.token,
    origin: gui.origin,
    'content-type': 'application/json',
  };
  const stream = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
  try {
    await until(() => stream.messages.some((raw) => (raw as { type: string }).type === 'state'));
    const sent = await request(gui.port, '/api/send', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id, text: 'look [image 1]', images: [png] }),
    });
    assert.equal(sent.status, 200);
    await until(() => h.messages(id).some((message) => message.role === 'assistant'), 15000);
    await h.idle(id);

    const modelRequest = readFileSync(requests, 'utf8')
      .trim()
      .split('\n')
      .flatMap((line) => JSON.parse(line) as { role: string; content: unknown }[])
      .find((message) => message.role === 'user');
    assert.deepEqual(modelRequest?.content, [
      { type: 'text', text: 'look [image 1]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);
    const saved = h.messages(id).find((message) => message.role === 'user');
    assert.deepEqual(saved?.content, [
      { type: 'text', text: 'look [image 1]' },
      { type: 'image', data: null, mimeType: 'image/png', file: imageName },
    ]);

    const restored = await readMessages(slopq, id);
    assert.deepEqual(restored.find((message) => message.role === 'user')?.content, [
      { type: 'text', text: 'look [image 1]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);
    await until(() =>
      stream.messages.some(
        (raw) =>
          (raw as { type: string; event?: { type: string } }).type === 'event' &&
          (raw as { event: { type: string } }).event.type === 'user',
      ),
    );
    const userEvent = stream.messages.find(
      (raw) =>
        (raw as { type: string; event?: { type: string } }).type === 'event' &&
        (raw as { event: { type: string } }).event.type === 'user',
    ) as { event: Record<string, unknown> };
    assert.equal(typeof userEvent.event.requestId, 'string');
    assert.equal('text' in userEvent.event, false);
    assert.equal('sender' in userEvent.event, false);
    await until(() =>
      stream.messages.some(
        (raw) =>
          (raw as { type: string; message?: { role: string } }).type === 'message' &&
          (raw as { message: { role: string } }).message.role === 'user',
      ),
    );
    const streamed = stream.messages.find(
      (raw) =>
        (raw as { type: string; message?: { role: string } }).type === 'message' &&
        (raw as { message: { role: string } }).message.role === 'user',
    ) as { message: { content: unknown } };
    assert.deepEqual(streamed.message.content, [
      { type: 'text', text: 'look [image 1]' },
      { type: 'image', data: null, mimeType: 'image/png', file: imageName },
    ]);
    assert.ok(!JSON.stringify(stream.messages).includes(png));

    const replay = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
    try {
      await until(() =>
        replay.messages.some(
          (raw) =>
            (raw as { type: string; message?: { role: string } }).type === 'message' &&
            (raw as { message: { role: string } }).message.role === 'user',
        ),
      );
      assert.ok(!JSON.stringify(replay.messages).includes(png));
    } finally {
      replay.close();
    }
  } finally {
    stream.close();
  }
});

test('command fallbacks send pasted images and real commands ignore them', async (t) => {
  const h = localHome(t);
  const requests = join(h.env.HOME, 'requests.jsonl');
  h.env.NODE_OPTIONS = `--import=${new URL('../../../../test/support/image-fixture.ts', import.meta.url).href}`;
  h.env.FAUX_REQUEST_LOG = requests;
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const gui = await startGui(t, h.env, [id]);
  const headers = {
    'x-slopq-token': gui.token,
    origin: gui.origin,
    'content-type': 'application/json',
  };
  async function command(value: string, images?: string[]) {
    return request(gui.port, '/api/command', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id, command: value, ...(images === undefined ? {} : { images }) }),
    });
  }
  function userContentFor(text: string) {
    const request = readFileSync(requests, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { role: string; content: unknown }[])
      .find((messages) => {
        const last = messages.at(-1);
        const content = Array.isArray(last?.content)
          ? (last.content as { type: string; text?: string }[])
          : [];
        return (
          last?.role === 'user' &&
          content.some((block) => block.type === 'text' && block.text === text)
        );
      });
    assert.ok(request, `no model request with ${text}`);
    return [...request].reverse().find((message) => message.role === 'user')?.content;
  }
  try {
    const unknown = await command('/tmp/notes.txt [image 1] hello', [png]);
    assert.equal(unknown.status, 200);
    assert.equal(JSON.parse(unknown.body).sent, true);
    await until(() => h.messages(id).some((message) => message.role === 'assistant'), 15000);
    await h.idle(id);
    assert.deepEqual(userContentFor('/tmp/notes.txt [image 1] hello'), [
      { type: 'text', text: '/tmp/notes.txt [image 1] hello' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);

    const fallback = await command('//[image 1] hi', [png]);
    assert.equal(fallback.status, 200);
    assert.equal(JSON.parse(fallback.body).sent, true);
    await until(
      () => h.messages(id).filter((message) => message.role === 'assistant').length === 2,
      15000,
    );
    await h.idle(id);
    assert.deepEqual(userContentFor('/[image 1] hi'), [
      { type: 'text', text: '/[image 1] hi' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);

    const requestLines = readFileSync(requests, 'utf8').trim().split('\n').length;
    const real = await command('/ls', [png]);
    assert.equal(real.status, 200);
    const realBody = JSON.parse(real.body) as { output?: string; error?: string };
    assert.equal(realBody.error, undefined);
    assert.match(realBody.output ?? '', new RegExp(id));
    assert.deepEqual(h.pending(id), []);
    assert.equal(readFileSync(requests, 'utf8').trim().split('\n').length, requestLines);
  } finally {
    await gui.stop();
  }
});

test('send rejects bad image shapes, types and sizes with readable errors', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const gui = await startGui(t, h.env, [id]);
  const headers = {
    'x-slopq-token': gui.token,
    origin: gui.origin,
    'content-type': 'application/json',
  };
  async function post(path: string, body: unknown) {
    return request(gui.port, path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }
  async function send(body: unknown) {
    return post('/api/send', body);
  }
  for (const path of ['/api/send', '/api/command']) {
    for (const images of [null, 'abc', [1]]) {
      const response = await post(
        path,
        path === '/api/send' ? { id, text: 'look', images } : { id, command: '/ls', images },
      );
      assert.equal(response.status, 400, `${path} ${JSON.stringify(images)}`);
      assert.match(JSON.parse(response.body).error, /images must be an array of base64 strings/);
    }
  }
  const badFallback = await post('/api/command', {
    id,
    command: '/tmp/notes.txt [image 1] look',
    images: [Buffer.from('not an image').toString('base64')],
  });
  assert.equal(badFallback.status, 400);
  assert.match(JSON.parse(badFallback.body).error, /not a PNG, JPEG, GIF or WebP file/);
  const large = Buffer.alloc(6 * 1024 * 1024);
  Buffer.from(png, 'base64').copy(large);
  for (const [label, bytes, pattern] of [
    ['type', Buffer.from('not an image'), /not a PNG, JPEG, GIF or WebP file/],
    ['dimensions', pngBytes(2001, 1), /2001x1px exceeds/],
    ['bytes', large, /base64 data must be below 4\.5 MiB/],
  ] as const) {
    const response = await send({
      id,
      text: 'look [image 1]',
      images: [bytes.toString('base64')],
    });
    assert.equal(response.status, 400, label);
    assert.match(JSON.parse(response.body).error, pattern, label);
  }
  assert.deepEqual(h.pending(id), []);
});

test('send rejects a message over the body cap with a readable error', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const gui = await startGui(t, h.env, [id]);
  const headers = {
    'x-slopq-token': gui.token,
    origin: gui.origin,
    'content-type': 'application/json',
  };
  for (const path of ['/api/send', '/api/command']) {
    const response = await request(gui.port, path, {
      method: 'POST',
      headers: { ...headers, 'content-length': String(32 * 1024 * 1024 + 1) },
    });
    assert.equal(response.status, 413, path);
    assert.deepEqual(JSON.parse(response.body), { error: 'Request body too large' });
  }
});

test('serves stored images with auth, strict names, content types and 404s', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const gui = await startGui(t, h.env, [id]);
  const images = join(h.env.XDG_STATE_HOME, 'slopq/images');
  mkdirSync(images, { recursive: true });
  const bytes = Buffer.from('stored image bytes');
  const files = [
    [imageName, 'image/png'],
    [`${'a'.repeat(64)}.jpg`, 'image/jpeg'],
    [`${'b'.repeat(64)}.gif`, 'image/gif'],
    [`${'c'.repeat(64)}.webp`, 'image/webp'],
  ] as const;
  for (const [name] of files) writeFileSync(join(images, name), bytes);

  for (const [name, type] of files) {
    const response = await request(gui.port, `/api/images/${name}?token=${gui.token}`);
    assert.equal(response.status, 200, name);
    assert.equal(response.body, bytes.toString());
    assert.equal(response.headers['content-type'], type, name);
    assert.equal(response.headers['x-content-type-options'], 'nosniff', name);
  }
  assert.equal((await request(gui.port, `/api/images/${imageName}`)).status, 401);
  assert.equal((await request(gui.port, `/api/images/${imageName}?token=wrong`)).status, 401);
  assert.equal(
    (
      await request(gui.port, `/api/images/${imageName}?token=${gui.token}`, {
        headers: { host: 'evil.example' },
      })
    ).status,
    403,
  );
  for (const name of [
    'not-an-image.png',
    `${'a'.repeat(63)}.png`,
    `${'a'.repeat(64)}.exe`,
    '..%2Fsecret.png',
    '%2e%2e%2fsecret.png',
    `${'a'.repeat(64)}.png%00`,
  ]) {
    const response = await request(gui.port, `/api/images/${name}?token=${gui.token}`);
    assert.equal(response.status, 400, name);
  }
  const missing = `${'d'.repeat(64)}.png`;
  const notFound = await request(gui.port, `/api/images/${missing}?token=${gui.token}`);
  assert.equal(notFound.status, 404);
});

test('streams old inline images, stores them once and never leaks base64', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const bytes = Buffer.from('old inline image bytes');
  const data = bytes.toString('base64');
  const name = `${createHash('sha256').update(bytes).digest('hex')}.png`;
  const nonCanonical = 'not base64!';
  const unknownMime = Buffer.from('unknown mime bytes').toString('base64');
  writeFileSync(
    h.path(id, 'messages.jsonl'),
    `${JSON.stringify({
      role: 'user',
      requestId: 'old',
      timestamp: 1,
      content: [
        { type: 'text', text: 'old inline' },
        { type: 'image', mimeType: 'image/png', data },
        { type: 'image', mimeType: 'image/png', data: nonCanonical },
        { type: 'image', mimeType: 'image/avif', data: unknownMime },
      ],
    })}\n`,
  );
  const gui = await startGui(t, h.env, [id]);
  function userContent(messages: unknown[]) {
    const update = messages.find(
      (raw) =>
        (raw as { type: string; message?: { role: string } }).type === 'message' &&
        (raw as { message: { role: string } }).message.role === 'user',
    ) as { message: { content: unknown } } | undefined;
    assert.ok(update, 'missing user message update');
    return update.message.content;
  }
  const stream = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
  try {
    await until(() => stream.messages.some((raw) => (raw as { type: string }).type === 'message'));
    const content = userContent(stream.messages);
    assert.deepEqual(content, [
      { type: 'text', text: 'old inline' },
      { type: 'image', mimeType: 'image/png', data: null, file: name },
      { type: 'image', mimeType: 'image/png', data: null },
      { type: 'image', mimeType: 'image/avif', data: null },
    ]);
    const wire = JSON.stringify(stream.messages);
    for (const value of [data, nonCanonical, unknownMime]) assert.ok(!wire.includes(value));

    const images = join(h.env.XDG_STATE_HOME, 'slopq/images');
    const file = join(images, name);
    assert.equal(readFileSync(file).toString(), bytes.toString());
    const before = statSync(file);
    const replay = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
    try {
      await until(() =>
        replay.messages.some((raw) => (raw as { type: string }).type === 'message'),
      );
      assert.deepEqual(userContent(replay.messages), content);
    } finally {
      replay.close();
    }
    const after = statSync(file);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.deepEqual(readdirSync(images), [name]);

    const response = await request(gui.port, `/api/images/${name}?token=${gui.token}`);
    assert.equal(response.status, 200);
    assert.equal(response.body, bytes.toString());
    assert.equal(response.headers['content-type'], 'image/png');
  } finally {
    stream.close();
  }
});
