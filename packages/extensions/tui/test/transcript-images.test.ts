import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters as plain } from 'node:util';

import {
  getCapabilities,
  setCapabilities,
  TuiMainScreen,
  visibleWidth,
} from '@earendil-works/pi-tui';

import type { TranscriptUpdate } from '../../../cli/src/session.ts';
import { renderAttachFrame } from '../src/attach.ts';
import { Transcript } from '../src/transcript.ts';

function pngData(width: number, height: number) {
  const bytes = Buffer.alloc(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes.toString('base64');
}

function event(value: Record<string, unknown>): TranscriptUpdate {
  return { type: 'event', event: value } as TranscriptUpdate;
}

function message(value: Record<string, unknown>): TranscriptUpdate {
  return { type: 'message', message: value } as TranscriptUpdate;
}

function userImage(transcript: Transcript, data: string, mimeType = 'image/png') {
  transcript.apply(event({ type: 'user', requestId: 'r1' }));
  transcript.apply(
    message({
      role: 'user',
      requestId: 'r1',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', data, mimeType },
      ],
    }),
  );
}

function toolImage(transcript: Transcript, data: string, mimeType = 'image/png', text = 'done') {
  transcript.apply(event({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash' }));
  transcript.apply(event({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'bash' }));
  transcript.apply(
    message({
      role: 'toolResult',
      toolCallId: 'call',
      content: [
        { type: 'text', text },
        { type: 'image', data, mimeType },
      ],
    }),
  );
}

function toolContent(transcript: Transcript, content: Record<string, unknown>[]) {
  transcript.apply(event({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash' }));
  transcript.apply(event({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'bash' }));
  transcript.apply(message({ role: 'toolResult', toolCallId: 'call', content }));
}

function kittyLines(lines: readonly string[]) {
  return lines.filter((line) => line.includes('\x1b_G'));
}

test('kitty images render raw in user and tool rows without clamping, padding or tinting', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const data = pngData(160, 120);
  const transcript = new Transcript();
  userImage(transcript, data);
  toolImage(transcript, data);

  const width = 60;
  const lines = transcript.render(width);
  const images = kittyLines(lines);
  assert.equal(images.length, 2);
  for (const line of images) {
    assert.ok(line.startsWith('\x1b_G'), JSON.stringify(line.slice(0, 20)));
    assert.doesNotMatch(line, /^\s|\x1b\[48;/);
  }
  for (const [index, line] of lines.entries()) {
    if (line.includes('\x1b_G')) continue;
    assert.ok(visibleWidth(line) <= width, `line ${index}: ${JSON.stringify(plain(line))}`);
  }
  for (const [index, line] of lines.entries()) {
    if (!line.includes('\x1b_G')) continue;
    assert.ok(lines.slice(index + 1, index + 12).every((next) => next === ''));
  }
  const tool = lines.find((line) => plain(line).includes('bash'))!;
  assert.match(plain(tool), /▸/);
  assert.ok(!plain(lines.join('\n')).includes('done'));
  transcript.toggle();
  const opened = transcript.render(width);
  assert.equal(kittyLines(opened).length, 2);
  assert.ok(plain(opened.join('\n')).includes('done'));

  const fallbackRow = new Transcript();
  toolImage(fallbackRow, data);
  assert.equal(kittyLines(fallbackRow.render(width)).length, 1);
});

test('kitty image components and ids are reused across renders and resizes', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const transcript = new Transcript();
  userImage(transcript, pngData(160, 120));

  const first = transcript.render(60);
  const initial = kittyLines(first);
  assert.equal(initial.length, 1);
  transcript.invalidate();
  assert.deepEqual(transcript.render(60), first);
  transcript.render(30);
  assert.deepEqual(transcript.render(60), first);
  const resized = transcript.render(30);
  assert.notDeepEqual(kittyLines(resized), initial);
  for (const line of resized) {
    if (line.includes('\x1b_G')) continue;
    assert.ok(visibleWidth(line) <= 30);
  }
});

test('tool rows show images when collapsed and expand body below them', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const transcript = new Transcript();
  toolImage(transcript, pngData(160, 120));

  const collapsed = transcript.render(60);
  assert.equal(kittyLines(collapsed).length, 1);
  const header = collapsed.find((line) => plain(line).includes('bash'))!;
  assert.match(plain(header), /▸/);
  assert.ok(!plain(collapsed.join('\n')).includes('done'));
  const imageIndex = collapsed.findIndex((line) => line.includes('\x1b_G'));

  transcript.toggle();
  const open = transcript.render(60);
  assert.equal(kittyLines(open).length, 1);
  assert.match(plain(open.find((line) => plain(line).includes('bash'))!), /▾/);
  assert.equal(
    open.findIndex((line) => line.includes('\x1b_G')),
    imageIndex,
  );
  const outputIndex = open.findIndex((line) => plain(line).includes('done'));
  assert.ok(outputIndex > imageIndex);
  assert.equal(plain(open[outputIndex - 1]!).trim(), '│ output');
  transcript.toggle();
  assert.deepEqual(transcript.render(60), collapsed);

  transcript.setViewport(collapsed.length, 8);
  transcript.tick();
  assert.deepEqual(transcript.render(60), collapsed);

  const imageOnly = new Transcript();
  toolImage(imageOnly, pngData(160, 120), 'image/png', '');
  const onlyCollapsed = imageOnly.render(60);
  assert.equal(kittyLines(onlyCollapsed).length, 1);
  assert.ok(!plain(onlyCollapsed.join('\n')).includes('▸|▾'));
  imageOnly.toggle();
  assert.deepEqual(imageOnly.render(60), onlyCollapsed);

  const failed = new Transcript();
  failed.apply(event({ type: 'tool_execution_start', toolCallId: 'fail', toolName: 'bash' }));
  failed.apply(
    event({
      type: 'tool_execution_end',
      toolCallId: 'fail',
      toolName: 'bash',
      isError: true,
      error: 'boom',
    }),
  );
  failed.apply(
    message({
      role: 'toolResult',
      toolCallId: 'fail',
      content: [
        { type: 'text', text: 'boom' },
        { type: 'image', data: pngData(160, 120), mimeType: 'image/png' },
      ],
    }),
  );
  const failedLines = failed.render(60);
  assert.equal(kittyLines(failedLines).length, 1);
  assert.match(plain(failedLines.find((line) => plain(line).includes('bash'))!), /▾/);
  assert.ok(plain(failedLines.join('\n')).includes('boom'));
});

test('rows with images keep a blank separator when collapsed', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const data = pngData(160, 120);
  function blanksAfterImage(lines: readonly string[]) {
    const index = lines.findIndex((line) => line.includes('\x1b_G'));
    assert.ok(index >= 0);
    let blank = 0;
    while (lines[index + 1 + blank] === '') blank++;
    return blank;
  }
  const single = new Transcript();
  toolImage(single, data);
  const singleBlanks = blanksAfterImage(single.render(60));

  const followed = new Transcript();
  toolImage(followed, data);
  followed.apply(event({ type: 'tool_execution_start', toolCallId: 'next', toolName: 'next' }));
  followed.apply(event({ type: 'tool_execution_end', toolCallId: 'next', toolName: 'next' }));
  const lines = followed.render(60);
  assert.equal(blanksAfterImage(lines), singleBlanks + 1);
  const imageIndex = lines.findIndex((line) => line.includes('\x1b_G'));
  assert.ok(lines.findIndex((line) => plain(line).includes('next')) > imageIndex);
});

test('image blocks without data are skipped in tool rows for Kitty and iTerm2', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  const png = { type: 'image', data: pngData(160, 120), mimeType: 'image/png' };
  const missing = { type: 'image', mimeType: 'image/png', data: null };
  for (const images of ['kitty', 'iterm2'] as const) {
    setCapabilities({ ...capabilities, images, hyperlinks: false });
    for (const content of [
      [png, missing],
      [missing, png],
    ]) {
      const transcript = new Transcript();
      toolContent(transcript, content);
      const lines = transcript.render(60);
      const marker = images === 'kitty' ? '\x1b_G' : '\x1b]1337;File=';
      assert.ok(
        lines.some((line) => line.includes(marker)),
        `${images} ${JSON.stringify(content)}`,
      );
      assert.ok(!lines.some((line) => plain(line).includes('[invalid image]')));
    }
  }
});

test('mixed images in user messages keep text inside the box and raw images below in order', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const transcript = new Transcript();
  transcript.apply(event({ type: 'user', requestId: 'r1' }));
  transcript.apply(
    message({
      role: 'user',
      requestId: 'r1',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', data: null },
        {
          type: 'image',
          mimeType: 'image/jpeg',
          data: Buffer.from('not a png').toString('base64'),
        },
        { type: 'image', mimeType: 'image/png', data: pngData(160, 120) },
      ],
    }),
  );
  const lines = transcript.render(60);
  const fallbackIndex = lines.findIndex((line) => plain(line).includes('[Image: [image/jpeg]'));
  const rawIndex = lines.findIndex((line) => line.includes('\x1b_G'));
  assert.ok(fallbackIndex >= 0 && rawIndex > fallbackIndex);
  const fallback = lines[fallbackIndex]!;
  assert.equal(plain(fallback).trimEnd(), ' [Image: [image/jpeg] 800x600]');
  assert.equal(plain(fallback).length, 60);
  assert.ok(lines[rawIndex]!.startsWith('\x1b_G'));
  assert.ok(!lines.some((line) => plain(line).includes('[invalid image]')));
});

test('a non-PNG image on Kitty never reuses an earlier image id at the same index', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const transcript = new Transcript();
  userImage(transcript, pngData(160, 120));
  assert.equal(kittyLines(transcript.render(60)).length, 1);
  transcript.apply(
    message({
      role: 'user',
      requestId: 'r1',
      content: [
        { type: 'text', text: 'look' },
        {
          type: 'image',
          mimeType: 'image/jpeg',
          data: Buffer.from('not a png').toString('base64'),
        },
      ],
    }),
  );
  const lines = transcript.render(60);
  assert.equal(kittyLines(lines).length, 0);
  const fallback = lines.find((line) => plain(line).includes('[Image:'))!;
  assert.equal(plain(fallback).trimEnd(), ' [Image: [image/jpeg] 800x600]');
  assert.equal(plain(fallback).length, 60);
});

test('unsupported terminals and non-PNG kitty images use the one-line text fallback', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  const data = pngData(160, 120);
  setCapabilities({ ...capabilities, images: null, hyperlinks: false });
  const fallback = new Transcript();
  userImage(fallback, data);
  toolImage(fallback, data);
  const fallbackLines = fallback.render(80);
  assert.equal(kittyLines(fallbackLines).length, 0);
  assert.ok(!fallbackLines.some((line) => line.includes('\x1b]1337;File=')));
  const fallbacks = fallbackLines.filter((line) => plain(line).includes('[Image:'));
  assert.equal(fallbacks.length, 2);
  const userFallback = fallbacks.find((line) => plain(line).startsWith(' [Image:'))!;
  const toolFallback = fallbacks.find((line) => plain(line).startsWith('   [Image:'))!;
  assert.equal(plain(userFallback).trimEnd(), ' [Image: [image/png] 160x120]');
  assert.equal(plain(userFallback).length, 80);
  assert.equal(plain(toolFallback).trimEnd(), '   [Image: [image/png] 160x120]');
  for (const line of fallbacks) assert.ok(visibleWidth(line) <= 80);

  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const jpeg = new Transcript();
  userImage(jpeg, Buffer.from('not a png').toString('base64'), 'image/jpeg');
  const jpegLines = jpeg.render(80);
  assert.equal(kittyLines(jpegLines).length, 0);
  const jpegFallback = jpegLines.find((line) => plain(line).includes('[Image:'))!;
  assert.equal(plain(jpegFallback).trimEnd(), ' [Image: [image/jpeg] 800x600]');
  assert.equal(jpegLines.filter((line) => plain(line).includes('[Image:')).length, 1);
});

test('hostile image fields reach fallback, kitty and iterm2 modes without escape sequences', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  const png = pngData(1, 1);
  const hostile = '\x1b[2J\x1b]52;c;@\x07';
  const cases = [
    { mimeType: `image/png${hostile}`, data: png },
    { mimeType: 'image/png', data: `AAAA\x1b\\${hostile}` },
    { mimeType: 'image/png', data: png, file: `../${hostile}.png` },
    { mimeType: 'image/svg+xml', data: 'corrupt' },
    { mimeType: 'image/png', data: null },
  ];
  for (const images of [null, 'kitty', 'iterm2'] as const) {
    setCapabilities({ ...capabilities, images, hyperlinks: false });
    for (const image of cases) {
      const transcript = new Transcript();
      transcript.apply(event({ type: 'user', requestId: 'r1' }));
      transcript.apply(
        message({
          role: 'user',
          requestId: 'r1',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', ...image },
          ],
        }),
      );
      const lines = transcript.render(70);
      const raw = lines.join('\n');
      assert.ok(!raw.includes('@'), `${images} ${JSON.stringify(image)}`);
      assert.ok(!raw.includes('\x1b[2J'), `${images} ${JSON.stringify(image)}`);
      assert.ok(!raw.includes('\x1b]52'), `${images} ${JSON.stringify(image)}`);
      assert.ok(!raw.includes('[invalid image]'), `${images} ${JSON.stringify(image)}`);
    }
  }
  const tool = new Transcript();
  tool.apply(event({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash' }));
  tool.apply(event({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'bash' }));
  tool.apply(
    message({
      role: 'toolResult',
      toolCallId: 'call',
      content: [{ type: 'image', mimeType: 'image/png\x1b[2J', data: png }],
    }),
  );
  const toolLines = tool.render(70);
  const raw = toolLines.join('\n');
  assert.ok(!raw.includes('\x1b[2J'));
  assert.ok(!raw.includes('[invalid image]'));
  for (const line of toolLines) {
    if (line.includes('\x1b_G') || line.includes('\x1b]1337;File=')) continue;
    assert.ok(visibleWidth(line) <= 70);
  }
});

test('image entries stay dense and drop removed images on invalidate', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const file = `${'a'.repeat(64)}.png`;
  const transcript = new Transcript();
  transcript.apply(event({ type: 'user', requestId: 'r1' }));
  transcript.apply(
    message({
      role: 'user',
      requestId: 'r1',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', file },
        { type: 'image', mimeType: 'image/png', data: pngData(160, 120) },
      ],
    }),
  );
  assert.equal(kittyLines(transcript.render(60)).length, 1);
  assert.doesNotThrow(() => transcript.invalidate());
  transcript.apply(
    message({
      role: 'user',
      requestId: 'r1',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', file },
      ],
    }),
  );
  assert.equal(kittyLines(transcript.render(60)).length, 0);
  assert.doesNotThrow(() => transcript.invalidate());
});

test('images taller than the terminal are capped and track terminal height', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const transcript = new Transcript();
  userImage(transcript, pngData(160, 120));
  transcript.setTerminalRows(8);
  function imageRows(lines: readonly string[]) {
    const index = lines.findIndex((line) => line.includes('\x1b_G'));
    assert.ok(index >= 0);
    let rows = 1;
    while (lines[index + rows] === '') rows++;
    return rows;
  }
  assert.ok(imageRows(transcript.render(70)) <= 8);
  transcript.setTerminalRows(5);
  assert.ok(imageRows(transcript.render(70)) <= 5);

  let terminalRows = 8;
  const writes: string[] = [];
  const terminal = {
    columns: 70,
    get rows() {
      return terminalRows;
    },
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write(data: string) {
      writes.push(data);
    },
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
  const tui = new TuiMainScreen(terminal);
  tui.addChild({
    render(width: number) {
      transcript.setTerminalRows(terminalRows);
      return transcript.render(width);
    },
    invalidate() {},
  });
  tui.renderNow();
  const tall = writes.join('');
  assert.ok(tall.includes('\x1b_G'));
  assert.ok(tall.includes('\x1b[7A'));
  assert.ok(tall.includes('\x1b[7B'));
  terminalRows = 6;
  writes.length = 0;
  tui.renderNow();
  const shorter = writes.join('');
  assert.ok(shorter.includes('\x1b[5A'));
  assert.ok(shorter.includes('\x1b[5B'));
  tui.stop();
});

test('attach layout caps images by rows left below the transcript', (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: 'kitty', hyperlinks: false });
  const transcript = new Transcript();
  userImage(transcript, pngData(160, 120));
  let terminalRows = 8;
  let editorLines = 1;
  let editorRenders = 0;
  let footerRenders = 0;
  let invalidations = 0;
  const invalidate = transcript.invalidate.bind(transcript);
  transcript.invalidate = () => {
    invalidations++;
    invalidate();
  };
  const editor = {
    render() {
      editorRenders++;
      return Array.from({ length: editorLines }, (_, index) => `editor-${index}`);
    },
    invalidate() {},
  };
  const footer = {
    render() {
      footerRenders++;
      return ['footer'];
    },
    invalidate() {},
  };
  const writes: string[] = [];
  const terminal = {
    columns: 70,
    get rows() {
      return terminalRows;
    },
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write(data: string) {
      writes.push(data);
    },
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
  const tui = new TuiMainScreen(terminal);
  let frame: readonly string[] = [];
  tui.addChild({
    render(width) {
      frame = renderAttachFrame({
        transcript,
        editor,
        footer,
        ready: true,
        width,
        rows: terminalRows,
      });
      return frame;
    },
    invalidate() {},
  });
  function imageRows() {
    const lines = transcript.render(70);
    const index = lines.findIndex((line) => line.includes('\x1b_G'));
    assert.ok(index >= 0);
    let rows = 1;
    while (lines[index + rows] === '') rows++;
    return rows;
  }
  function tail() {
    return frame.slice(-(editorLines + 2));
  }

  tui.renderNow();
  assert.equal(editorRenders, 1);
  assert.equal(footerRenders, 1);
  assert.equal(invalidations, 1);
  assert.ok(imageRows() <= 5);
  assert.deepEqual(tail(), ['', 'editor-0', 'footer']);
  assert.ok(writes.join('').includes('\x1b[4A'));
  assert.ok(writes.join('').includes('\x1b[4B'));

  terminalRows = 6;
  writes.length = 0;
  tui.renderNow();
  assert.equal(editorRenders, 2);
  assert.equal(footerRenders, 2);
  assert.equal(invalidations, 2);
  assert.ok(imageRows() <= 3);
  assert.deepEqual(tail(), ['', 'editor-0', 'footer']);
  assert.ok(writes.join('').includes('\x1b[2A'));
  assert.ok(writes.join('').includes('\x1b[2B'));

  terminalRows = 8;
  editorLines = 3;
  writes.length = 0;
  tui.renderNow();
  assert.equal(editorRenders, 3);
  assert.equal(footerRenders, 3);
  assert.equal(invalidations, 2);
  assert.ok(imageRows() <= 3);
  assert.deepEqual(tail(), ['', 'editor-0', 'editor-1', 'editor-2', 'footer']);
  assert.ok(writes.join('').includes('\x1b[2A'));
  assert.ok(writes.join('').includes('\x1b[2B'));
  tui.stop();
});
