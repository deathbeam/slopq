import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import { attached, erase, userTexts } from '../../../../test/support/attach-helpers.ts';
import { home, localHome, until } from '../../../../test/support/home.ts';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

function fakeWlPaste(bin: string) {
  writeFileSync(
    join(bin, 'wl-paste'),
    `#!/bin/sh
case "$*" in
  *"--type text"*) cat "$WL_PASTE_TEXT" 2>/dev/null || exit 1;;
  *) cat "$WL_PASTE_IMAGE" 2>/dev/null || exit 1;;
esac`,
    { mode: 0o755 },
  );
}

async function sendAndWait(
  h: ReturnType<typeof localHome>,
  screen: Awaited<ReturnType<typeof attached>>,
  id: string,
  text: string,
) {
  const before = h.messages(id).length;
  screen.type(`${text}\r`);
  await until(() =>
    h
      .messages(id)
      .slice(before)
      .some((message) => message.role === 'assistant'),
  );
  await h.idle(id);
}

async function clearEditor(screen: Awaited<ReturnType<typeof attached>>, lines = 1) {
  await screen.press('\x1b');
  for (let index = 0; index < 2 * lines - 1; index++) await screen.press('\x15');
}

test('PTY Ctrl+V pastes clipboard images, sends markers and drops deleted ones', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  const image = join(env.HOME, 'clip.png');
  const text = join(env.HOME, 'clip.txt');
  writeFileSync(image, Buffer.from(png, 'base64'));
  fakeWlPaste(bin);
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_IMAGE = image;
  env.WL_PASTE_TEXT = text;
  const screen = await attached(t, env, id);

  screen.type('look ');
  screen.type('\x16');
  await until(() => screen.text().includes('[image 1]'));
  screen.type('\r');
  await until(() => messages(id).some((message) => message.role === 'user'));
  await idle(id);
  assert.deepEqual(
    (await Array.fromAsync(slopq.messages(id))).find((message) => message.role === 'user')?.content,
    [
      { type: 'text', text: 'look [image 1]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ],
  );

  writeFileSync(image, 'not an image');
  writeFileSync(text, 'should not paste');
  const invalidAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(invalidAt).includes('not a PNG, JPEG, GIF or WebP file'));
  assert.ok(!screen.text().slice(invalidAt).includes('should not paste'));

  writeFileSync(image, Buffer.from(png, 'base64'));
  const pasteAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(pasteAt).includes('[image 2]'));
  screen.type('\x7f'.repeat('[image 2]'.length));
  screen.type('plain\r');
  await until(() => messages(id).filter((message) => message.role === 'user').length === 2);
  await idle(id);
  const users = (await Array.fromAsync(slopq.messages(id))).filter(
    (message) => message.role === 'user',
  );
  assert.deepEqual(users[1]?.content, [{ type: 'text', text: 'plain' }]);

  rmSync(image);
  rmSync(text);
  const missingAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(missingAt).includes('Nothing to paste'));
  screen.type('\x03');
  await screen.done();
});

test('PTY history recall sends a pasted image again', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  const image = join(env.HOME, 'clip.png');
  writeFileSync(image, Buffer.from(png, 'base64'));
  writeFileSync(join(bin, 'wl-paste'), '#!/bin/sh\ncat "$WL_PASTE_IMAGE"\n', { mode: 0o755 });
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_IMAGE = image;
  const screen = await attached(t, env, id);

  screen.type('again ');
  screen.type('\x16');
  await until(() => screen.text().includes('[image 1]'));
  screen.type('\r');
  await until(() => messages(id).some((message) => message.role === 'user'));
  await idle(id);

  screen.type('\x1b[A');
  await screen.waitForInput(
    (event) => event.key === '\x1b[A' && event.text.includes('again [image 1]'),
  );
  screen.type('\r');
  await until(() => messages(id).filter((message) => message.role === 'user').length === 2);
  await idle(id);
  const users = (await Array.fromAsync(slopq.messages(id))).filter(
    (message) => message.role === 'user',
  );
  for (const user of users) {
    assert.deepEqual(user.content, [
      { type: 'text', text: 'again [image 1]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);
  }
  screen.type('\x03');
  await screen.done();
});

test('PTY Ctrl+V pastes clipboard text with normal paste behavior', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  fakeWlPaste(bin);
  const image = join(env.HOME, 'clip.png');
  const text = join(env.HOME, 'clip.txt');
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_IMAGE = image;
  env.WL_PASTE_TEXT = text;
  const screen = await attached(t, env, id);

  writeFileSync(text, 'from the clipboard');
  screen.type('\x16');
  await until(() => screen.text().includes('from the clipboard'));
  screen.type('\r');
  await until(() => userTexts(messages(id)).includes('from the clipboard'));
  await idle(id);

  const long = Array.from({ length: 11 }, (_, index) => `line ${index + 1}`).join('\n');
  writeFileSync(text, long);
  screen.type('\x16');
  await until(() => screen.text().includes('[paste #1 +11 lines]'));
  await clearEditor(screen);
  await sendAndWait(h, screen, id, 'check long paste');
  assert.deepEqual(userTexts(messages(id)), ['from the clipboard', 'check long paste']);
  assert.deepEqual(h.pending(id), []);
  const longAt = screen.text().length;
  screen.type('\x16');
  await until(() => /\[paste #\d+ \+11 lines\]/.test(screen.text().slice(longAt)));
  screen.type('\r');
  await until(() => userTexts(messages(id)).includes(long));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['from the clipboard', 'check long paste', long]);

  const pasted = 'before\nafter\nlast    x';
  writeFileSync(text, 'before\x1b[201~\x9b2J\u202e\x07\r\nafter\rlast\tx');
  const escapeAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(escapeAt).includes('last'));
  assert.ok(!screen.text().slice(escapeAt).includes('[201~'));
  assert.ok(!screen.text().slice(escapeAt).includes('\u202e'));
  await clearEditor(screen, pasted.split('\n').length);
  await sendAndWait(h, screen, id, 'check special paste');
  assert.deepEqual(userTexts(messages(id)), [
    'from the clipboard',
    'check long paste',
    long,
    'check special paste',
  ]);
  assert.deepEqual(h.pending(id), []);
  const specialAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(specialAt).includes('last'));
  screen.type('\r');
  await until(() => userTexts(messages(id)).includes(pasted));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), [
    'from the clipboard',
    'check long paste',
    long,
    'check special paste',
    pasted,
  ]);

  writeFileSync(image, Buffer.from(png, 'base64'));
  writeFileSync(text, 'text should lose');
  const imageAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(imageAt).includes('[image 1]'));
  assert.ok(!screen.text().slice(imageAt).includes('text should lose'));
  await erase(screen);

  rmSync(image);
  rmSync(text);
  const emptyAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(emptyAt).includes('Nothing to paste'));
  await sendAndWait(h, screen, id, 'check image paste');
  assert.deepEqual(userTexts(messages(id)), [
    'from the clipboard',
    'check long paste',
    long,
    'check special paste',
    pasted,
    'check image paste',
  ]);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter waits for a pending text clipboard paste', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  const text = join(env.HOME, 'clip.txt');
  const started = join(env.HOME, 'wl-paste-started');
  const gate = join(env.HOME, 'wl-paste-gate');
  writeFileSync(text, 'pending text');
  writeFileSync(
    join(bin, 'wl-paste'),
    `#!/bin/sh
case "$*" in
  *"--type text"*)
    : > "$WL_PASTE_STARTED"
    while [ -e "$WL_PASTE_GATE" ]; do sleep 0.02; done
    cat "$WL_PASTE_TEXT"
    ;;
  *) exit 1;;
esac`,
    { mode: 0o755 },
  );
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_TEXT = text;
  env.WL_PASTE_STARTED = started;
  env.WL_PASTE_GATE = gate;
  writeFileSync(gate, '');
  const screen = await attached(t, env, id);

  screen.type('\x16');
  await until(() => existsSync(started));
  const enterAt = screen.inputCount();
  screen.type('\x16');
  screen.type('\r');
  const enter = await screen.waitForInput((event) => event.key === '\r', enterAt);
  assert.equal(enter.text, '');
  assert.deepEqual(h.pending(id), []);
  assert.deepEqual(messages(id), []);
  const pasteAt = screen.text().length;
  rmSync(gate);
  await until(() => screen.text().slice(pasteAt).includes('pending text'));
  screen.type('\r');
  await until(() => userTexts(messages(id)).includes('pending text'));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['pending text']);
  screen.type('\x03');
  await screen.done();
});

test('PTY Ctrl+V without clipboard access shows a message', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages } = h;
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(before).includes('Clipboard access is not available'));
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter during a clipboard paste waits for the paste and ignores repeat Ctrl+V', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  const image = join(env.HOME, 'clip.png');
  const started = join(env.HOME, 'wl-paste-started');
  const gate = join(env.HOME, 'wl-paste-gate');
  writeFileSync(image, Buffer.from(png, 'base64'));
  writeFileSync(
    join(bin, 'wl-paste'),
    '#!/bin/sh\n: > "$WL_PASTE_STARTED"\nwhile [ -e "$WL_PASTE_GATE" ]; do sleep 0.02; done\ncat "$WL_PASTE_IMAGE"\n',
    { mode: 0o755 },
  );
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_IMAGE = image;
  env.WL_PASTE_STARTED = started;
  env.WL_PASTE_GATE = gate;
  writeFileSync(gate, '');
  const screen = await attached(t, env, id);

  screen.type('look ');
  screen.type('\x16');
  await until(() => existsSync(started));
  const enterAt = screen.inputCount();
  screen.type('\x16');
  screen.type('\r');
  const enter = await screen.waitForInput((event) => event.key === '\r', enterAt);
  assert.equal(enter.text, 'look ');
  assert.deepEqual(h.pending(id), []);
  assert.deepEqual(messages(id), []);

  const markerAt = screen.text().length;
  rmSync(gate);
  await until(() => screen.text().slice(markerAt).includes('[image 1]'));
  screen.type('\r');
  await until(() => messages(id).filter((message) => message.role === 'user').length === 1);
  await idle(id);
  assert.deepEqual(
    (await Array.fromAsync(slopq.messages(id))).find((message) => message.role === 'user')?.content,
    [
      { type: 'text', text: 'look [image 1]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ],
  );

  writeFileSync(gate, '');
  rmSync(started);
  screen.type('\x16');
  await until(() => existsSync(started));
  screen.type('\x03');
  await screen.done();
  assert.equal(messages(id).filter((message) => message.role === 'user').length, 1);
});
