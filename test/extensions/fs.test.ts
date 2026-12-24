import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  fauxAssistantMessage,
  fauxToolCall,
  type JsonObject,
  type TranscriptContext,
} from '@earendil-works/pi-ai';

import { createSession, sessionConfig } from '../../src/session.ts';
import { capToolResult } from '../../src/truncate.ts';
import { freshAgent } from '../agent.ts';
import { localHome, until } from '../home.ts';
import { directTools, runTool, runToolResult } from '../tool-helpers.ts';

const cap = 50 * 1024;
const marker = '[output truncated]';
const imageLimit = 4.5 * 1024 * 1024;

const images = [
  {
    file: 'png.jpg',
    mimeType: 'image/png',
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==',
  },
  {
    file: 'jpeg.png',
    mimeType: 'image/jpeg',
    base64:
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==',
  },
  {
    file: 'gif.webp',
    mimeType: 'image/gif',
    base64: 'R0lGODlhAQABAPAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==',
  },
  {
    file: 'webp.gif',
    mimeType: 'image/webp',
    base64:
      'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=',
  },
] as const;

function rows(text: string) {
  return text.trimEnd().split('\n');
}

async function setup(t: TestContext) {
  const h = localHome(t);
  const cwd = join(h.env.HOME, 'session');
  const other = join(h.env.HOME, 'other');
  mkdirSync(cwd);
  mkdirSync(other);
  const tools = await directTools(
    sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd }),
  );
  function tool(name: string) {
    return (args: JsonObject, signal?: AbortSignal) => runTool(tools, name, args, signal);
  }
  function content(name: string) {
    return async (args: JsonObject, signal?: AbortSignal) => {
      const tool = tools.get(name);
      assert.ok(tool, name);
      const result = await tool.execute('test', args, signal, undefined);
      return result.content;
    };
  }
  return {
    ...h,
    cwd,
    other,
    tools,
    read: tool('read'),
    readResult: content('read'),
    ls: tool('ls'),
    find: tool('find'),
    grep: tool('grep'),
  };
}

test('read resolves session and absolute paths outside process cwd without writes', async (t) => {
  const { env, cwd, other, read } = await setup(t);
  const processCwd = join(env.HOME, 'process');
  mkdirSync(processCwd);
  const relative = join(cwd, 'relative.txt');
  const absolute = join(other, 'absolute.txt');
  writeFileSync(relative, 'session\n');
  writeFileSync(absolute, 'absolute\n');
  writeFileSync(join(processCwd, 'relative.txt'), 'wrong\n');
  const before = readdirSync(env.HOME, { recursive: true }).sort();
  const mtimes = [relative, absolute].map((path) => statSync(path).mtimeMs);
  const previous = process.cwd();
  process.chdir(processCwd);
  try {
    assert.equal(await read({ path: 'relative.txt' }), 'session\n');
    assert.equal(await read({ path: absolute }), 'absolute\n');
  } finally {
    process.chdir(previous);
  }
  assert.deepEqual(readdirSync(env.HOME, { recursive: true }).sort(), before);
  assert.deepEqual(
    [relative, absolute].map((path) => statSync(path).mtimeMs),
    mtimes,
  );
  assert.equal(readFileSync(relative, 'utf8'), 'session\n');
  assert.equal(readFileSync(absolute, 'utf8'), 'absolute\n');
});

test('read uses 1-based line offsets and marks line-limit truncation', async (t) => {
  const { cwd, read } = await setup(t);
  writeFileSync(join(cwd, 'lines.txt'), 'one\ntwo\nthree\nfour\n');
  assert.equal(
    await read({ path: 'lines.txt', offset: 2, limit: 2 }),
    'two\nthree\n[output truncated]',
  );
  assert.equal(await read({ path: 'lines.txt', offset: 2, limit: 3 }), 'two\nthree\nfour\n');
  assert.equal(await read({ path: 'lines.txt', offset: 4 }), 'four\n');
});

test('read caps a long single line and clearly marks truncation', async (t) => {
  const { cwd, read } = await setup(t);
  const exact = 'x'.repeat(cap);
  writeFileSync(join(cwd, 'exact.txt'), exact);
  assert.equal(await read({ path: 'exact.txt' }), exact);
  writeFileSync(join(cwd, 'long.txt'), 'x'.repeat(cap + 1));
  const result = await read({ path: 'long.txt' });
  const suffix = `\n${marker}`;
  assert.equal(result, `${'x'.repeat(cap)}${suffix}`);
  assert.equal(Buffer.byteLength(result), cap + Buffer.byteLength(suffix));
});

test('read honours an aborted signal', async (t) => {
  const { cwd, read } = await setup(t);
  writeFileSync(join(cwd, 'cancel.txt'), 'content\n');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(read({ path: 'cancel.txt' }, controller.signal), { name: 'AbortError' });
});

test('read caps UTF-8 bytes without splitting multibyte code points', async (t) => {
  const { cwd, read } = await setup(t);
  const unit = '😀€abcd';
  writeFileSync(join(cwd, 'multibyte.txt'), unit.repeat(10000));
  const result = await read({ path: 'multibyte.txt' });
  const suffix = `\n${marker}`;
  assert.ok(result.endsWith(suffix));
  assert.ok(Buffer.byteLength(result.slice(0, -suffix.length)) <= cap);
  assert.ok(Buffer.byteLength(result.slice(0, -suffix.length)) > cap - Buffer.byteLength(unit));
  const content = result.slice(0, -suffix.length);
  const codePoints = [...content];
  assert.ok(codePoints.length > 0);
  assert.equal(content, [...unit.repeat(10000)].slice(0, codePoints.length).join(''));
  assert.ok(!content.includes('\uFFFD'));
});

test('read honours an abort during an active stream', async (t) => {
  const { cwd, read } = await setup(t);
  writeFileSync(join(cwd, 'active.txt'), 'x'.repeat(1024 * 1024));
  const controller = new AbortController();
  const create = fs.createReadStream;
  let signal: AbortSignal | undefined;
  t.mock.method(fs, 'createReadStream', ((...args: unknown[]) => {
    signal = (args[1] as { signal?: AbortSignal })?.signal;
    const stream = (create as (...values: unknown[]) => fs.ReadStream)(...args);
    stream.once('data', () => controller.abort());
    return stream;
  }) as typeof fs.createReadStream);
  syncBuiltinESMExports();
  try {
    await assert.rejects(read({ path: 'active.txt' }, controller.signal), { name: 'AbortError' });
    assert.equal(signal, controller.signal);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('ls, find and grep use session paths, absolute output and standard ripgrep filtering', async (t) => {
  const { env, cwd, other, ls, find, grep } = await setup(t);
  const processCwd = join(env.HOME, 'process');
  mkdirSync(processCwd);
  mkdirSync(join(cwd, '.git'));
  mkdirSync(join(cwd, 'directory'));
  const visible = join(cwd, 'visible.txt');
  const dashed = join(cwd, '-dash.txt');
  const hidden = join(cwd, '.hidden.txt');
  const ignored = join(cwd, 'ignored.txt');
  const absolute = join(other, 'absolute.txt');
  writeFileSync(visible, 'Needle\n');
  writeFileSync(dashed, '-needle\n');
  writeFileSync(hidden, 'hidden needle\n');
  writeFileSync(join(cwd, '.gitignore'), 'ignored.txt\n');
  writeFileSync(ignored, 'ignored needle\n');
  writeFileSync(absolute, 'absolute needle\n');
  writeFileSync(join(processCwd, 'visible.txt'), 'wrong\n');
  const previous = process.cwd();
  process.chdir(processCwd);
  try {
    assert.deepEqual(rows(await ls({ path: '.' })), [
      '-dash.txt',
      '.git/',
      '.gitignore',
      '.hidden.txt',
      'directory/',
      'ignored.txt',
      'visible.txt',
    ]);
    assert.deepEqual(rows(await ls({ path: other })), ['absolute.txt']);
    assert.deepEqual(rows(await find({ pattern: '!*.none', path: '.' })).sort(), [dashed, visible]);
    assert.deepEqual(rows(await find({ pattern: '*.txt', path: '.' })).sort(), [
      dashed,
      hidden,
      ignored,
      visible,
    ]);
    assert.deepEqual(rows(await find({ pattern: '*.txt', path: other })), [absolute]);
    assert.deepEqual(rows(await find({ pattern: '-*', path: '.' })), [dashed]);
    assert.deepEqual(rows(await grep({ pattern: 'needle', path: '.', ignoreCase: true })).sort(), [
      `${dashed}:1:-needle`,
      `${visible}:1:Needle`,
    ]);
    assert.deepEqual(
      rows(await grep({ pattern: 'needle', path: '.', glob: '*.txt', ignoreCase: true })).sort(),
      [
        `${dashed}:1:-needle`,
        `${hidden}:1:hidden needle`,
        `${ignored}:1:ignored needle`,
        `${visible}:1:Needle`,
      ],
    );
    assert.deepEqual(rows(await grep({ pattern: 'absolute', path: other })), [
      `${absolute}:1:absolute needle`,
    ]);
    assert.deepEqual(rows(await grep({ pattern: 'Needle', path: 'visible.txt' })), [
      `${visible}:1:Needle`,
    ]);
    assert.deepEqual(rows(await grep({ pattern: 'absolute', path: absolute })), [
      `${absolute}:1:absolute needle`,
    ]);
  } finally {
    process.chdir(previous);
  }
});

test('find and grep do not follow directory symlinks', async (t) => {
  const { cwd, other, find, grep } = await setup(t);
  const external = join(other, 'external');
  mkdirSync(external);
  writeFileSync(join(external, 'secret.txt'), 'secret\n');
  symlinkSync(external, join(cwd, 'linked'), 'dir');
  assert.equal(await find({ pattern: '*.txt' }), 'No files.');
  assert.equal(await grep({ pattern: 'secret' }), 'No matches.');
});

test('find and grep accept leading-dash patterns and globs and grep supports literal matching', async (t) => {
  const { cwd, find, grep } = await setup(t);
  const dashed = join(cwd, '-dash.txt');
  const dots = join(cwd, 'dots.txt');
  writeFileSync(dashed, '-needle\n');
  writeFileSync(dots, 'a.b\naxb\n');
  assert.deepEqual(rows(await find({ pattern: '-*', path: '.' })), [dashed]);
  assert.deepEqual(rows(await grep({ pattern: '-needle', path: '.', glob: '-*', literal: true })), [
    `${dashed}:1:-needle`,
  ]);
  assert.deepEqual(rows(await grep({ pattern: '.', path: dots, literal: true })), [
    `${dots}:1:a.b`,
  ]);
  assert.deepEqual(rows(await grep({ pattern: 'needle', path: dashed, ignoreCase: true })), [
    `${dashed}:1:-needle`,
  ]);
});

test('filesystem tool schemas reject empty inputs and nonpositive limits', async (t) => {
  const { ls, find, grep } = await setup(t);
  for (const [call, args] of [
    [ls, { path: '' }],
    [ls, { limit: 0 }],
    [ls, { limit: -1 }],
    [find, { pattern: '' }],
    [find, { pattern: '*', path: '' }],
    [find, { pattern: '*', limit: 0 }],
    [grep, { pattern: '' }],
    [grep, { pattern: 'x', path: '' }],
    [grep, { pattern: 'x', glob: '' }],
    [grep, { pattern: 'x', limit: -1 }],
  ] as const) {
    await assert.rejects(call(args));
  }
});

test('empty results are explicit and bad roots, invalid patterns and missing rg are errors', async (t) => {
  const { env, cwd, ls, find, grep } = await setup(t);
  const empty = join(cwd, 'empty');
  mkdirSync(empty);
  writeFileSync(join(cwd, 'file.txt'), 'content\n');
  assert.equal(await ls({ path: 'empty' }), 'No entries.');
  assert.equal(await find({ pattern: '*.none', path: 'empty' }), 'No files.');
  assert.equal(await grep({ pattern: 'absent', path: 'file.txt' }), 'No matches.');
  for (const call of [find, grep]) {
    const args =
      call === find ? { pattern: '*', path: 'missing' } : { pattern: 'x', path: 'missing' };
    await assert.rejects(call(args), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /missing/);
      assert.match(error.message, /No such file|IO error/);
      assert.doesNotMatch(error.message, /not found on PATH/);
      return true;
    });
  }
  await assert.rejects(grep({ pattern: '[' }), /regex parse|unclosed character class/);
  await assert.rejects(find({ pattern: '[' }), /error parsing glob|unclosed character class/);
  const previous = env.PATH;
  const emptyPath = join(env.HOME, 'empty-path');
  mkdirSync(emptyPath);
  env.PATH = emptyPath;
  try {
    await assert.rejects(find({ pattern: '*' }), /ripgrep \(rg\) was not found on PATH/);
    await assert.rejects(grep({ pattern: 'content' }), /ripgrep \(rg\) was not found on PATH/);
    assert.deepEqual(rows(await ls({ path: '.' })), ['empty/', 'file.txt']);
  } finally {
    env.PATH = previous;
  }
});

test('ls, find and grep distinguish exact and exceeded count limits including the default', async (t) => {
  const { cwd, ls, find, grep } = await setup(t);
  for (const [directory, count] of [
    ['exact', 100],
    ['over', 101],
  ] as const) {
    mkdirSync(join(cwd, directory));
    for (let index = 0; index < count; index++) {
      writeFileSync(join(cwd, directory, `f${String(index).padStart(3, '0')}.txt`), 'hit\n');
    }
  }
  for (const [call, args] of [
    [ls, { path: 'exact' }],
    [find, { pattern: '*.txt', path: 'exact' }],
    [grep, { pattern: 'hit', path: 'exact' }],
  ] as const) {
    const exact = await call(args);
    assert.equal(rows(exact).length, 100);
    assert.ok(!exact.includes(marker));
    const overArgs = { ...args, path: 'over' };
    const over = await call(overArgs);
    assert.equal(rows(over).length, 101);
    assert.equal(rows(over).at(-1), marker);
    const exactCustom = await call({ ...overArgs, limit: 101 });
    assert.equal(rows(exactCustom).length, 101);
    assert.ok(!exactCustom.includes(marker));
    const overCustom = await call({ ...overArgs, limit: 1 });
    assert.equal(rows(overCustom).length, 2);
    assert.equal(rows(overCustom).at(-1), marker);
  }
});

test('ls leaves size capping to core and saves the full selected text', async (t) => {
  const { env, cwd, tools } = await setup(t);
  const spill = join(env.HOME, 'spills');
  mkdirSync(spill);
  t.mock.method(os, 'tmpdir', () => spill);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const directory = join(cwd, 'large');
  mkdirSync(directory);
  const names = Array.from(
    { length: 300 },
    (_, index) => `${String(index).padStart(3, '0')}-${'x'.repeat(200)}`,
  );
  for (const name of names) writeFileSync(join(directory, name), '');
  const result = await runToolResult(tools, 'ls', { path: 'large', limit: 1000 });
  const full = `${names.join('\n')}\n`;
  assert.ok(Buffer.byteLength(full) > cap + 2048);
  assert.deepEqual(result.content, [{ type: 'text', text: full }]);

  const capped = capToolResult(result);
  assert.ok(capped);
  const block = capped.content[0];
  assert.ok(block?.type === 'text');
  const match = /\[output truncated; full output: ([^\n]+)\]/.exec(block.text);
  assert.ok(match);
  const path = match[1];
  assert.equal(readFileSync(path, 'utf8'), full);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(block.text.split('[output truncated').length - 1, 1);
  assert.ok(Buffer.byteLength(block.text) <= cap + 2048);
  assert.equal(readdirSync(spill).length, 1);
});

test('grep caps exact and long multibyte output without splitting UTF-8', async (t) => {
  const { cwd, grep } = await setup(t);
  const exact = join(cwd, 'exact.txt');
  const prefix = `${exact}:1:`;
  const content = 'x'.repeat(cap - Buffer.byteLength(prefix) - 1);
  writeFileSync(exact, `${content}\n`);
  assert.equal(await grep({ pattern: 'x', path: exact }), `${prefix}${content}\n`);

  const multibyte = join(cwd, 'multibyte.txt');
  const unit = '😀€abcd';
  writeFileSync(multibyte, `${unit.repeat(10000)}\n`);
  const result = await grep({ pattern: '😀', path: multibyte });
  const suffix = `\n${marker}`;
  assert.ok(result.endsWith(suffix));
  const selected = result.slice(0, -suffix.length);
  const expected = `${multibyte}:1:${unit.repeat(10000)}\n`;
  assert.ok(expected.startsWith(selected));
  assert.ok(Buffer.byteLength(selected) <= cap);
  assert.ok(Buffer.byteLength(selected) > cap - Buffer.byteLength(unit));
  assert.ok(!selected.includes('\uFFFD'));
});

test('ripgrep honours pre-abort, in-flight abort and limit kills and reaps children', async (t) => {
  const { env, cwd, find, grep } = await setup(t);
  writeFileSync(join(cwd, 'file.txt'), 'one\ntwo\n');
  const bin = join(env.HOME, 'fake-bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'rg'),
    `#!${process.execPath}\nconst { writeFileSync } = require('node:fs');\nwriteFileSync(process.env.RG_PID_FILE, String(process.pid));\nconsole.log('/tmp/one');\nif (process.env.RG_MODE === 'limit') console.log('/tmp/two');\nsetInterval(() => {}, 1000);\n`,
    { mode: 0o755 },
  );
  const previous = env.PATH;
  env.PATH = `${bin}:${previous}`;
  try {
    const prePid = join(env.HOME, 'pre-pid');
    env.RG_PID_FILE = prePid;
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(find({ pattern: '*' }, pre.signal), { name: 'AbortError' });
    assert.equal(existsSync(prePid), false);

    const activePid = join(env.HOME, 'active-pid');
    env.RG_PID_FILE = activePid;
    env.RG_MODE = 'active';
    const active = new AbortController();
    const pending = grep({ pattern: 'one' }, active.signal);
    await until(() => existsSync(activePid));
    active.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    const activeNumber = Number(readFileSync(activePid, 'utf8'));
    assert.throws(() => process.kill(activeNumber, 0), { code: 'ESRCH' });

    const limitPid = join(env.HOME, 'limit-pid');
    env.RG_PID_FILE = limitPid;
    env.RG_MODE = 'limit';
    assert.equal(await find({ pattern: '*', limit: 1 }), `/tmp/one\n${marker}`);
    const limitNumber = Number(readFileSync(limitPid, 'utf8'));
    assert.throws(() => process.kill(limitNumber, 0), { code: 'ESRCH' });
  } finally {
    env.PATH = previous;
    delete env.RG_PID_FILE;
    delete env.RG_MODE;
  }
});

test('ripgrep bounds multibyte stderr on errors', async (t) => {
  const { env, cwd, grep } = await setup(t);
  const bin = join(env.HOME, 'fake-bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'rg'),
    `#!${process.execPath}\nprocess.stderr.write('😀€abcd'.repeat(10000));\nprocess.exit(2);\n`,
    { mode: 0o755 },
  );
  const previous = env.PATH;
  env.PATH = `${bin}:${previous}`;
  try {
    const root = join(cwd, 'bad');
    await assert.rejects(grep({ pattern: 'x', path: root }), (error: unknown) => {
      assert.ok(error instanceof Error);
      const prefix = `ripgrep failed for ${root}: `;
      assert.ok(error.message.startsWith(prefix));
      const detail = error.message.slice(prefix.length);
      assert.ok(detail.endsWith(marker));
      assert.ok(Buffer.byteLength(detail) <= cap + Buffer.byteLength(marker) + 1);
      assert.ok(!detail.includes('\uFFFD'));
      return true;
    });
  } finally {
    env.PATH = previous;
  }
});

test('ripgrep is killed and reaped when stderr exceeds the cap', async (t) => {
  const { env, grep } = await setup(t);
  const bin = join(env.HOME, 'fake-bin');
  const pidFile = join(env.HOME, 'pid');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'rg'),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.stderr.write('x'.repeat(60000));\nsetInterval(() => {}, 1000);\n`,
    { mode: 0o755 },
  );
  const previous = env.PATH;
  env.PATH = `${bin}:${previous}`;
  try {
    await assert.rejects(grep({ pattern: 'x' }, AbortSignal.timeout(5000)), /ripgrep failed for/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    env.PATH = previous;
  }
});

test('grep reports a binary match as a notice', async (t) => {
  const { cwd, grep } = await setup(t);
  const file = join(cwd, 'binary.dat');
  writeFileSync(file, 'before\0after needle\n');
  const output = await grep({ pattern: 'needle', path: file });
  assert.ok(output.startsWith(`${file}: binary file matches`), output);
});

test('read-only filesystem tools leave the session tree unchanged', async (t) => {
  const { env, cwd, ls, find, grep } = await setup(t);
  writeFileSync(join(cwd, 'file.txt'), 'content\n');
  const before = readdirSync(env.HOME, { recursive: true }).sort();
  const mtime = statSync(join(cwd, 'file.txt')).mtimeMs;
  await ls({ path: '.' });
  await find({ pattern: '*' });
  await grep({ pattern: 'content' });
  assert.deepEqual(readdirSync(env.HOME, { recursive: true }).sort(), before);
  assert.equal(statSync(join(cwd, 'file.txt')).mtimeMs, mtime);
  assert.equal(readFileSync(join(cwd, 'file.txt'), 'utf8'), 'content\n');
});

test('read detects each image format by bytes and returns its note and original data', async (t) => {
  const { cwd, readResult } = await setup(t);
  for (const fixture of images) {
    const bytes = Buffer.from(fixture.base64, 'base64');
    writeFileSync(join(cwd, fixture.file), bytes);
    const content = await readResult({ path: fixture.file, offset: 2, limit: 1 });
    assert.deepEqual(content, [
      { type: 'text', text: `Read image file ${fixture.file} [${fixture.mimeType}]` },
      { type: 'image', data: fixture.base64, mimeType: fixture.mimeType },
    ]);
    const block = content[1];
    assert.ok(block?.type === 'image');
    assert.deepEqual(Buffer.from(block.data, 'base64'), bytes);
  }
});

test('read keeps text behaviour when a non-image has an image extension', async (t) => {
  const { cwd, read } = await setup(t);
  writeFileSync(join(cwd, 'text.png'), 'one\ntwo\nthree\n');
  assert.equal(await read({ path: 'text.png', offset: 2 }), 'two\nthree\n');
  assert.equal(await read({ path: 'text.png', offset: 2, limit: 1 }), `two\n${marker}`);
});

test('read rejects an image whose base64 size equals the limit', async (t) => {
  const { cwd, read } = await setup(t);
  const path = join(cwd, 'large.txt');
  writeFileSync(path, Buffer.from(images[0].base64, 'base64'));
  truncateSync(path, (imageLimit / 4) * 3);
  await assert.rejects(read({ path: 'large.txt' }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /below 4\.5 MiB \(4718592 bytes\)/);
    assert.match(error.message, /Resize the image/);
    return true;
  });
});

test('read honours an aborted signal for an image', async (t) => {
  const { cwd, read } = await setup(t);
  writeFileSync(join(cwd, 'abort.txt'), Buffer.from(images[0].base64, 'base64'));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(read({ path: 'abort.txt' }, controller.signal), { name: 'AbortError' });
});

test('read does not consume FIFO bytes while checking for images', async (t) => {
  const { cwd, read } = await setup(t);
  const path = join(cwd, 'fifo');
  execFileSync('mkfifo', [path]);
  const writer = spawn(
    process.execPath,
    ['-e', "require('node:fs').writeFileSync(process.argv[1], 'GIF89a\\nhello\\n')", path],
    { stdio: 'ignore' },
  );
  const closed = once(writer, 'close');
  try {
    assert.equal(await read({ path: 'fifo' }, AbortSignal.timeout(5000)), 'GIF89a\nhello\n');
    await closed;
  } finally {
    writer.kill('SIGKILL');
  }
});

test('the next faux request and messages.jsonl retain an image returned by read', async (t) => {
  const h = localHome(t);
  const cwd = join(h.env.HOME, 'session');
  mkdirSync(cwd);
  const fixture = images[0];
  writeFileSync(join(cwd, 'pixel.txt'), Buffer.from(fixture.base64, 'base64'));
  const session = createSession({ model: 'faux/faux-1', agent: 'orchestrator', cwd });
  const { faux } = await import('../faux.ts');
  const requests: TranscriptContext[] = [];
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path: 'pixel.txt' }), {
      stopReason: 'toolUse',
    }),
    (context) => {
      requests.push(context);
      return fauxAssistantMessage('done');
    },
  ]);
  const agent = await freshAgent(session);
  await agent.prompt('inspect');
  assert.equal(requests.length, 1);
  const requested = requests[0].messages.find((message) => message.role === 'toolResult');
  assert.ok(requested?.role === 'toolResult');
  const expected = [
    { type: 'text', text: 'Read image file pixel.txt [image/png]' },
    { type: 'image', data: fixture.base64, mimeType: fixture.mimeType },
  ];
  assert.deepEqual(requested.content, expected);
  const saved = h.messages(session.id).find((message) => message.role === 'toolResult');
  assert.ok(saved?.role === 'toolResult');
  assert.deepEqual(saved.content, expected);
});
