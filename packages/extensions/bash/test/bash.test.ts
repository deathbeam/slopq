import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { freshAgent } from '../../../../test/support/agent.ts';
import { localHome, until } from '../../../../test/support/home.ts';
import { readMessages } from '../../../../test/support/logs.ts';
import {
  call,
  cap,
  directTools,
  imageLimit,
  runTool,
  runToolResult,
  savedFile,
  text,
  toolHome,
} from '../../../../test/support/tool-helpers.ts';
import { createSession, sessionConfig } from '../../../cli/src/session.ts';
import { capToolResult } from '../../../cli/src/truncate.ts';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

const gif = 'R0lGODlhAQABAPAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==';

const jpeg =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==';

const webp =
  'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=';

function pngHeader(width: number, height: number) {
  const data = Buffer.from(png, 'base64').subarray(0, 24);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

function gifHeader(width: number, height: number) {
  const data = Buffer.from(gif, 'base64').subarray(0, 10);
  data.writeUInt16LE(width, 6);
  data.writeUInt16LE(height, 8);
  return data;
}

function jpegHeader(width: number, height: number, marker = 0xc0) {
  const data = Buffer.alloc(15);
  data[0] = 0xff;
  data[1] = 0xd8;
  data[2] = 0xff;
  data[3] = marker;
  data.writeUInt16BE(11, 4);
  data[6] = 8;
  data.writeUInt16BE(height, 7);
  data.writeUInt16BE(width, 9);
  data[11] = 1;
  data[12] = 1;
  data[13] = 0x11;
  return data;
}

function webpHeader(kind: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number) {
  const data = Buffer.alloc(30);
  data.write('RIFF', 0);
  data.write('WEBP', 8);
  data.write(kind, 12);
  if (kind === 'VP8 ') {
    data.writeUInt16LE(width, 26);
    data.writeUInt16LE(height, 28);
  } else if (kind === 'VP8L') {
    data[20] = 0x2f;
    data.writeUInt32LE((((height - 1) << 14) | (width - 1)) >>> 0, 21);
  } else {
    data.writeUIntLE(width - 1, 24, 3);
    data.writeUIntLE(height - 1, 27, 3);
  }
  return data;
}

async function setup(t: TestContext) {
  const h = localHome(t);
  const spill = join(h.env.HOME, 'tmp');
  mkdirSync(spill);
  h.env.TMPDIR = spill;
  const mockedTemp = t.mock.method(os, 'tmpdir', () => spill);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const tools = await directTools(
    await sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd: h.env.HOME }),
  );
  function args(command: string, images?: string[]) {
    return {
      command,
      ...(images === undefined ? {} : { images }),
    };
  }
  return {
    ...h,
    spill,
    mockedTemp,
    tools,
    bash: (command: string, signal?: AbortSignal) => runTool(tools, 'bash', { command }, signal),
    bashTimeout: (command: string, timeout: number, signal?: AbortSignal) =>
      runTool(tools, 'bash', { command, timeout }, signal),
    bashImages: (command: string, images: string[], signal?: AbortSignal) =>
      runTool(tools, 'bash', args(command, images), signal),
    bashResult: (command: string, images?: string[], signal?: AbortSignal) =>
      runToolResult(tools, 'bash', args(command, images), signal),
  };
}

function fakeWrapper(env: NodeJS.ProcessEnv & { HOME: string }) {
  const wrapper = join(env.HOME, 'fake-wrapper');
  const argv = join(env.HOME, 'wrapper-argv');
  const cwd = join(env.HOME, 'wrapper-cwd');
  const agent = join(env.HOME, 'wrapper-agent');
  writeFileSync(
    wrapper,
    `#!/bin/bash
printf '%s\\0' "$@" > "$WRAPPER_ARGV"
printf '%s' "$PWD" > "$WRAPPER_CWD"
printf '%s' "$SLOPQ_AGENT" > "$WRAPPER_AGENT"
while [ "$1" = '--bind' ]; do shift 2; done
exec "$@"
`,
  );
  chmodSync(wrapper, 0o755);
  Object.assign(env, {
    WRAPPER_ARGV: argv,
    WRAPPER_CWD: cwd,
    WRAPPER_AGENT: agent,
  });
  return { wrapper, argv, cwd, agent };
}

test('bash wrapper gets the exact argv, session cwd and agent before exec', async (t) => {
  const h = await setup(t);
  const fake = fakeWrapper(h.env);
  const bind = join(h.env.HOME, 'bound');
  h.env.SLOPQ_AGENT = 'inherited';
  h.settings({ bash: { wrapper: [fake.wrapper, '--bind', bind] } });
  const command = 'printf "wrapped:%s" "$SLOPQ_AGENT"';
  assert.equal(await h.bash(command), 'wrapped:worker');
  assert.deepEqual(readFileSync(fake.argv, 'utf8').split('\0').slice(0, -1), [
    '--bind',
    bind,
    '/bin/bash',
    '--noprofile',
    '--norc',
    '-c',
    command,
  ]);
  assert.equal(readFileSync(fake.cwd, 'utf8'), h.env.HOME);
  assert.equal(readFileSync(fake.agent, 'utf8'), 'worker');
});

test('bash rejects malformed wrapper settings without running the command', async (t) => {
  const { env, settings, bash } = await setup(t);
  const sideEffect = join(env.HOME, 'unexpected');
  for (const value of [null, [], 'sandbox', 1]) {
    settings({ bash: value });
    await assert.rejects(bash(`touch ${sideEffect}`), /Invalid settings: bash must be an object/);
    assert.equal(existsSync(sideEffect), false);
  }
  for (const wrapper of [null, [], '', [''], ['sandbox', ''], ['sandbox', 1], {}]) {
    settings({ bash: { wrapper } });
    await assert.rejects(
      bash(`touch ${sideEffect}`),
      /Invalid settings: bash.wrapper must be a non-empty array of non-empty strings/,
    );
    assert.equal(existsSync(sideEffect), false);
  }
});

test('bash fails without running the command when the wrapper cannot start', async (t) => {
  const { env, settings, bash } = await setup(t);
  const sideEffect = join(env.HOME, 'unexpected');
  settings({ bash: { wrapper: [join(env.HOME, 'missing-wrapper')] } });
  await assert.rejects(bash(`touch ${sideEffect}`), /spawn .*ENOENT/);
  assert.equal(existsSync(sideEffect), false);
});

test('bash cancellation kills a wrapped command', async (t) => {
  const h = await setup(t);
  const fake = fakeWrapper(h.env);
  h.settings({ bash: { wrapper: [fake.wrapper] } });
  const pidFile = join(h.env.HOME, 'wrapped-pid');
  const controller = new AbortController();
  t.after(() => controller.abort());
  const pending = h.bash(`echo $$ > ${pidFile}; exec sleep 30`, controller.signal);
  // The shell creates the file before it writes the PID.
  await until(() => existsSync(fake.argv) && existsSync(pidFile) && statSync(pidFile).size);
  controller.abort();
  await assert.rejects(pending, /Bash cancelled/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('bash timeout argument stops the command and keeps partial output', async (t) => {
  const { env, bashTimeout } = await setup(t);
  const pidFile = join(env.HOME, 'pid');
  const started = Date.now();
  await assert.rejects(
    bashTimeout(`echo $$ > ${pidFile}; printf 'partial\\n'; sleep 30`, 1),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        'Bash timed out after 1 seconds. Use a larger timeout if the command needs more time.\npartial\n',
      );
      return true;
    },
  );
  assert.ok(Date.now() - started < 20000);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'ESRCH';
    }
  });
});

test('bash timeout setting applies without an argument', async (t) => {
  const { settings, bash } = await setup(t);
  settings({ bash: { timeout: 1 } });
  await assert.rejects(bash("printf 'partial\\n'; sleep 30"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(
      error.message,
      'Bash timed out after 1 seconds. Use a larger timeout if the command needs more time.\npartial\n',
    );
    return true;
  });
});

test('bash timeout argument overrides the setting in both directions', async (t) => {
  const { settings, bashTimeout } = await setup(t);
  settings({ bash: { timeout: 10 } });
  await assert.rejects(bashTimeout("printf 'partial\\n'; sleep 30", 1), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(
      error.message,
      /^Bash timed out after 1 seconds\. Use a larger timeout if the command needs more time\./,
    );
    return true;
  });
  settings({ bash: { timeout: 1 } });
  assert.equal(await bashTimeout("printf 'done'; sleep 1.3", 20), 'done');
});

test('bash timeout kills a background child that holds the pipes', async (t) => {
  const { env, bashTimeout } = await setup(t);
  const pidFile = join(env.HOME, 'pid');
  const started = Date.now();
  await assert.rejects(
    bashTimeout(`( printf 'held\\n'; sleep 30 ) & echo $! > ${pidFile}`, 1),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /^Bash timed out after 1 seconds\. Use a larger timeout if the command needs more time\./,
      );
      assert.ok(error.message.endsWith('\nheld\n'), error.message);
      return true;
    },
  );
  assert.ok(Date.now() - started < 20000);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'ESRCH';
    }
  });
});

test('bash rejects malformed timeout settings without running the command', async (t) => {
  const { env, settings, bash } = await setup(t);
  const sideEffect = join(env.HOME, 'unexpected');
  for (const timeout of [0, 86401, 1.5, '30', null, true, [], {}]) {
    settings({ bash: { timeout } });
    await assert.rejects(
      bash(`touch ${sideEffect}`),
      /Invalid settings: bash\.timeout must be an integer from 1 to 86400/,
    );
    assert.equal(existsSync(sideEffect), false);
  }
});

test('bash timeout schema accepts 1 to 86400', async (t) => {
  const { env, tools } = await setup(t);
  const tool = tools.get('bash');
  assert.ok(tool);
  const parameters = tool.parameters as {
    properties: {
      timeout: { type: string; minimum: number; maximum: number };
    };
  };
  const schema = parameters.properties.timeout;
  assert.equal(schema.type, 'integer');
  assert.equal(schema.minimum, 1);
  assert.equal(schema.maximum, 86400);
  for (const timeout of [0, 86401]) {
    await assert.rejects(
      runTool(tools, 'bash', { command: 'touch unexpected', timeout }),
      /Validation failed/,
    );
  }
  assert.equal(existsSync(join(env.HOME, 'unexpected')), false);
});

test('bash user cancellation still reports cancellation when a timeout is set', async (t) => {
  const { bashTimeout, env } = await setup(t);
  const pidFile = join(env.HOME, 'pid');
  const partial = join(env.HOME, 'partial');
  const controller = new AbortController();
  const pending = bashTimeout(
    `echo $$ > ${pidFile}; printf 'partial' > ${partial}; sleep 30`,
    5,
    controller.signal,
  );
  await until(() => existsSync(partial) && statSync(partial).size === 7);
  controller.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Bash cancelled');
    return true;
  });
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('bash saves the complete stream from its first byte', async (t) => {
  const { bash, spill } = await setup(t);
  const text = await bash("printf 'begin\\n'; printf '%60000s' x; printf '\\nend\\n'");
  const full = `begin\n${' '.repeat(59999)}x\nend\n`;
  const path = savedFile(spill, full);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(text, `[output truncated; full output: ${path}]\n${full.slice(-cap)}`);
  assert.ok(Buffer.byteLength(text) <= cap + 2048);
  assert.equal(readdirSync(spill).length, 1);
});

test('bash bounds its streaming file at 10 MiB', async (t) => {
  const { bash, spill } = await setup(t);
  const text = await bash(
    "for i in {1..11}; do printf '%1048576s' x; done; printf '\\nlatest summary\\n'",
  );
  const files = readdirSync(spill);
  assert.equal(files.length, 1);
  const path = join(spill, files[0]);
  const block = `${' '.repeat(1048575)}x`;
  const full = `${block.repeat(11)}\nlatest summary\n`;
  assert.equal(
    text,
    `[output truncated; full output: ${path}; only the first 10 MiB were saved]\n${full.slice(-cap)}`,
  );
  assert.equal(statSync(path).size, 10 * 1024 * 1024);
  assert.ok(Buffer.byteLength(text) <= cap + 2048);
});

test('bash reports a file limit only past 10 MiB', async (t) => {
  const { bash, spill } = await setup(t);
  const command = "for i in {1..10}; do printf '%1048576s' x; done";
  const exact = await bash(command);
  const first = readdirSync(spill).map((name) => join(spill, name));
  assert.equal(first.length, 1);
  const exactPath = first[0];
  const block = `${' '.repeat(1048575)}x`;
  const full = block.repeat(10);
  assert.equal(statSync(exactPath).size, 10 * 1024 * 1024);
  assert.equal(readFileSync(exactPath, 'utf8'), full);
  assert.equal(exact, `[output truncated; full output: ${exactPath}]\n${full.slice(-cap)}`);
  const limited = await bash(`${command}; printf y`);
  const paths = readdirSync(spill).map((name) => join(spill, name));
  assert.equal(paths.length, 2);
  const limitedPath = paths.find((path) => path !== exactPath);
  assert.ok(limitedPath);
  assert.equal(
    limited,
    `[output truncated; full output: ${limitedPath}; only the first 10 MiB were saved]\n${`${full}y`.slice(-cap)}`,
  );
});

test('bash nonzero exit keeps its status, last-line error and one saved file', async (t) => {
  const { bash, spill } = await setup(t);
  const command = "printf '%60000s' x; printf '\\nfinal failure\\n' >&2; exit 23";
  await assert.rejects(bash(command), (error: unknown) => {
    assert.ok(error instanceof Error);
    const full = `${' '.repeat(59999)}x\nfinal failure\n`;
    const path = savedFile(spill, full);
    assert.equal(
      error.message,
      `Bash exited with 23\n[output truncated; full output: ${path}]\n${full.slice(-cap)}`,
    );
    assert.equal(readdirSync(spill).length, 1);
    return true;
  });
});

test('bash follows the newest output when saving fails', async (t) => {
  const { bash, env, mockedTemp, spill } = await setup(t);
  const notDirectory = join(env.HOME, 'not-directory');
  writeFileSync(notDirectory, 'x');
  mockedTemp.mock.mockImplementation(() => notDirectory);
  syncBuiltinESMExports();
  const text = await bash("printf '%60000s' x; printf '\\nlatest summary\\n'");
  const full = `${' '.repeat(59999)}x\nlatest summary\n`;
  assert.ok(text.startsWith('[output truncated; could not save full output: '));
  assert.match(text, /ENOTDIR|not a directory/i);
  assert.ok(text.endsWith(`\n${full.slice(-cap)}`));
  assert.deepEqual(readdirSync(spill), []);
});

test('bash cancellation kills the group, keeps the file and closes its descriptor', async (t) => {
  const { bash, env, spill } = await setup(t);
  const pidFile = join(env.HOME, 'pid');
  const controller = new AbortController();
  const pending = bash(
    `echo $$ > ${pidFile}; printf '%60000s' x; exec sleep 30`,
    controller.signal,
  );
  await until(() => {
    if (!existsSync(pidFile)) return false;
    const files = readdirSync(spill);
    return files.length === 1 && statSync(join(spill, files[0])).size === 60000;
  });
  const pid = Number(readFileSync(pidFile, 'utf8'));
  controller.abort();
  await assert.rejects(pending, /Bash cancelled/);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const files = readdirSync(spill);
  assert.equal(files.length, 1);
  assert.equal(readFileSync(join(spill, files[0]), 'utf8'), `${' '.repeat(59999)}x`);
  const openFiles = readdirSync('/proc/self/fd').flatMap((fd) => {
    try {
      const path = readlinkSync(join('/proc/self/fd', fd));
      return path.startsWith(`${spill}/`) ? [path] : [];
    } catch {
      return [];
    }
  });
  assert.deepEqual(openFiles, []);
});

test('bash honours a pre-aborted signal without running the command', async (t) => {
  const { env, bash } = await setup(t);
  const sideEffect = join(env.HOME, 'unexpected');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(bash(`touch ${sideEffect}`, controller.signal), { name: 'AbortError' });
  assert.equal(existsSync(sideEffect), false);
});

test('bash prints command output before an image created by that command', async (t) => {
  const { bashResult } = await setup(t);
  const result = await bashResult(
    `printf '%s' '${png}' | base64 -d > shot.png; printf 'created\\n'`,
    ['shot.png'],
  );
  assert.deepEqual(result.content, [
    { type: 'text', text: 'created\n' },
    { type: 'text', text: 'Read image file shot.png [image/png]' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
});

test('bash detects each image format by bytes instead of the filename', async (t) => {
  const { env, bashResult } = await setup(t);
  for (const [file, mimeType, data] of [
    ['png.jpg', 'image/png', png],
    ['jpeg.png', 'image/jpeg', jpeg],
    ['gif.webp', 'image/gif', gif],
    ['webp.gif', 'image/webp', webp],
  ] as const) {
    const bytes = Buffer.from(data, 'base64');
    writeFileSync(join(env.HOME, file), bytes);
    const result = await bashResult("printf 'ok'", [file]);
    assert.deepEqual(result.content, [
      { type: 'text', text: 'ok' },
      { type: 'text', text: `Read image file ${file} [${mimeType}]` },
      { type: 'image', data, mimeType },
    ]);
    const block = result.content[2];
    assert.ok(block?.type === 'image');
    assert.deepEqual(Buffer.from(block.data, 'base64'), bytes);
  }
});

test('bash attaches several relative images in argument order', async (t) => {
  const { env, bashResult } = await setup(t);
  writeFileSync(join(env.HOME, 'one.gif'), Buffer.from(gif, 'base64'));
  writeFileSync(join(env.HOME, 'two.png'), Buffer.from(png, 'base64'));
  const result = await bashResult("printf 'done'", ['two.png', 'one.gif']);
  assert.deepEqual(result.content, [
    { type: 'text', text: 'done' },
    { type: 'text', text: 'Read image file two.png [image/png]' },
    { type: 'image', data: png, mimeType: 'image/png' },
    { type: 'text', text: 'Read image file one.gif [image/gif]' },
    { type: 'image', data: gif, mimeType: 'image/gif' },
  ]);
});

test('bash reports each image failure beside a good image and continues in order', async (t) => {
  const { env, bashResult } = await setup(t);
  writeFileSync(join(env.HOME, 'good.png'), Buffer.from(png, 'base64'));
  writeFileSync(join(env.HOME, 'unsupported.png'), 'plain text');
  execFileSync('mkfifo', [join(env.HOME, 'fifo')]);
  writeFileSync(join(env.HOME, 'large.png'), Buffer.from(png, 'base64'));
  truncateSync(join(env.HOME, 'large.png'), (imageLimit / 4) * 3);
  function notImage(path: string) {
    return `Image ${join(env.HOME, path)} is not a PNG, JPEG, GIF or WebP file.`;
  }
  const failures = [
    ['missing.png', `ENOENT: no such file or directory, open '${join(env.HOME, 'missing.png')}'`],
    ['unsupported.png', notImage('unsupported.png')],
    ['fifo', notImage('fifo')],
    [
      'large.png',
      `Image ${join(env.HOME, 'large.png')} is too large: base64 data must be below 4.5 MiB (${imageLimit} bytes). Resize the image and try again.`,
    ],
    ['/proc/self/mem', 'EIO: i/o error, read'],
  ] as const;
  for (const [path, message] of failures) {
    const result = await bashResult("printf 'ok'", [path, 'good.png']);
    assert.deepEqual(result.content[0], { type: 'text', text: 'ok' }, path);
    assert.deepEqual(result.content[1], { type: 'text', text: message }, path);
    assert.deepEqual(result.content.slice(2), [
      { type: 'text', text: 'Read image file good.png [image/png]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);
  }
});

test('bash rejects readable image dimensions with a side over 2000 px', async (t) => {
  const { env, bashResult } = await setup(t);
  const cases = [
    ['wide.png', pngHeader(2001, 1), 2001, 1],
    ['tall.gif', gifHeader(1, 2001), 1, 2001],
    ['progressive.jpg', jpegHeader(2000, 2001, 0xc2), 2000, 2001],
    ['lossy.webp', webpHeader('VP8 ', 2001, 2000), 2001, 2000],
    ['lossless.webp', webpHeader('VP8L', 2000, 2001), 2000, 2001],
    ['extended.webp', webpHeader('VP8X', 2001, 2001), 2001, 2001],
  ] as const;
  for (const [file, data, width, height] of cases) {
    writeFileSync(join(env.HOME, file), data);
    const result = await bashResult("printf 'ok'", [file]);
    assert.deepEqual(
      result.content,
      [
        { type: 'text', text: 'ok' },
        {
          type: 'text',
          text: `Image ${join(env.HOME, file)} is too large: ${width}x${height}px exceeds the 2000x2000px limit. Resize the image and try again.`,
        },
      ],
      file,
    );
  }
});

test('bash accepts an image at 2000x2000 and one with unreadable dimensions', async (t) => {
  const { env, bashResult } = await setup(t);
  for (const [file, data] of [
    ['limit.png', pngHeader(2000, 2000)],
    ['truncated.png', Buffer.from(png, 'base64').subarray(0, 8)],
  ] as const) {
    writeFileSync(join(env.HOME, file), data);
    const result = await bashResult("printf 'ok'", [file]);
    assert.deepEqual(result.content, [
      { type: 'text', text: 'ok' },
      { type: 'text', text: `Read image file ${file} [image/png]` },
      { type: 'image', data: data.toString('base64'), mimeType: 'image/png' },
    ]);
  }
});

test('bash nonzero exit adds an images notice only when images were given', async (t) => {
  const { bash, bashImages, bashResult } = await setup(t);
  await assert.rejects(
    bashImages("printf 'failed\\n'; exit 7", ['missing.png']),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        'Bash exited with 7\nfailed\nImages were not attached because the command failed. Use a second call to view them.',
      );
      return true;
    },
  );
  await assert.rejects(bash("printf 'failed\\n'; exit 7"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Bash exited with 7\nfailed\n');
    return true;
  });
  assert.deepEqual((await bashResult("printf 'plain\\n'")).content, [
    { type: 'text', text: 'plain\n' },
  ]);
});

test('bash validates the images schema without running the command', async (t) => {
  const { env, tools, bashImages } = await setup(t);
  const tool = tools.get('bash');
  assert.ok(tool);
  const parameters = tool.parameters as {
    properties: {
      images: {
        maxItems: number;
        items: { minLength: number };
      };
    };
  };
  const schema = parameters.properties.images;
  assert.equal(schema.maxItems, 4);
  assert.equal(schema.items.minLength, 1);
  await assert.rejects(bashImages('touch unexpected', ['']));
  await assert.rejects(bashImages('touch unexpected', ['1', '2', '3', '4', '5']));
  assert.equal(existsSync(join(env.HOME, 'unexpected')), false);
});

test('bash abort during image loading preserves background processes', async (t) => {
  const { env, bashResult } = await setup(t);
  writeFileSync(join(env.HOME, 'image.png'), Buffer.from(png, 'base64'));
  const pidFile = join(env.HOME, 'background.pid');
  const survived = join(env.HOME, 'survived');
  t.after(() => {
    if (!existsSync(pidFile)) return;
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  });
  const controller = new AbortController();
  const open = fsp.open;
  const mocked = t.mock.method(fsp, 'open', (async (...args: unknown[]) => {
    const handle = await (open as (...values: unknown[]) => ReturnType<typeof fsp.open>)(...args);
    const readFile = handle.readFile.bind(handle);
    handle.readFile = (async () => {
      controller.abort();
      return readFile({ signal: controller.signal });
    }) as typeof handle.readFile;
    return handle;
  }) as typeof fsp.open);
  syncBuiltinESMExports();
  const pending = bashResult(
    `( sleep 0.1; printf survived > ${survived} ) </dev/null >/dev/null 2>&1 & echo $! > ${pidFile}`,
    ['image.png'],
    controller.signal,
  );
  const rejection = assert.rejects(pending, { name: 'AbortError' });
  try {
    await until(() => existsSync(pidFile));
    await rejection;
    await until(() => existsSync(survived));
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('bash long output keeps its cap and image note order through capToolResult', async (t) => {
  const { env, spill, bashResult } = await setup(t);
  writeFileSync(join(env.HOME, 'good.png'), Buffer.from(png, 'base64'));
  writeFileSync(join(env.HOME, 'second.gif'), Buffer.from(gif, 'base64'));
  const result = await bashResult("printf '%60000s' x", ['good.png', 'second.gif']);
  assert.equal(capToolResult(result), undefined);
  assert.deepEqual(
    result.content.map((block) => block.type),
    ['text', 'text', 'image', 'text', 'image'],
  );
  const output = result.content[0];
  assert.ok(output?.type === 'text');
  assert.ok(Buffer.byteLength(output.text) <= cap + 2048);
  const saved = savedFile(spill, `${' '.repeat(59999)}x`);
  assert.equal(readFileSync(saved, 'utf8').length, 60000);
  assert.deepEqual(result.content.slice(1), [
    { type: 'text', text: 'Read image file good.png [image/png]' },
    { type: 'image', data: png, mimeType: 'image/png' },
    { type: 'text', text: 'Read image file second.gif [image/gif]' },
    { type: 'image', data: gif, mimeType: 'image/gif' },
  ]);
  assert.equal(readdirSync(spill).length, 1);
});

test('the next faux request retains a bash image while messages.jsonl stores a file', async (t) => {
  const h = localHome(t);
  const cwd = join(h.env.HOME, 'session');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'pixel.txt'), Buffer.from(png, 'base64'));
  const session = await createSession({ model: 'faux/faux-1', agent: 'worker', cwd });
  const { faux } = await import('../../../../test/support/faux.ts');
  const requests: TranscriptContext[] = [];
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall('bash', {
        command: "printf 'command output\n'",
        images: ['pixel.txt'],
      }),
      { stopReason: 'toolUse' },
    ),
    (context) => {
      requests.push(context);
      return fauxAssistantMessage('done');
    },
  ]);
  const agent = await freshAgent(session);
  await agent.prompt('inspect');
  assert.equal(requests.length, 1);
  const requested = requests[0].messages.find(
    (message) => message.role === 'toolResult' && message.toolName === 'bash',
  );
  assert.ok(requested?.role === 'toolResult');
  const expected = [
    { type: 'text', text: 'command output\n' },
    { type: 'text', text: 'Read image file pixel.txt [image/png]' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ];
  assert.deepEqual(requested.content, expected);
  const saved = h
    .messages(session.id)
    .find((message) => message.role === 'toolResult' && message.toolName === 'bash');
  assert.ok(saved?.role === 'toolResult');
  const name = `${createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex')}.png`;
  assert.deepEqual(saved.content, [
    ...expected.slice(0, 2),
    { type: 'image', data: null, mimeType: 'image/png', file: name },
  ]);
  assert.ok(!readFileSync(h.path(session.id, 'messages.jsonl'), 'utf8').includes(png));
  const restored = (await readMessages(slopq, session.id)).find(
    (message) => message.role === 'toolResult' && message.toolName === 'bash',
  );
  assert.ok(restored?.role === 'toolResult');
  assert.deepEqual(restored.content, expected);
});

function bash(command: string) {
  return call('bash', { command });
}

test('bash sets SLOPQ_SESSION to the saved session ID and removes an inherited value in one-off runs', async (t) => {
  const { env, ok, idle } = toolHome(t);
  env.SLOPQ_SESSION = 'inherited';
  const id = ok(['new', '--agent', 'worker', '--model', 'faux/faux-1']).trim();
  ok(['send', id, bash('printf %s "$SLOPQ_SESSION" > session-id.txt')]);
  await idle(id);
  assert.equal(readFileSync(join(env.HOME, 'session-id.txt'), 'utf8'), id);
  ok([
    'run',
    '--agent',
    'worker',
    '--model',
    'faux/faux-1',
    bash('printf %s "$SLOPQ_SESSION" > oneoff-id.txt'),
  ]);
  assert.equal(readFileSync(join(env.HOME, 'oneoff-id.txt'), 'utf8'), '');
});

test('bash sets SLOPQ_READ_ONLY for read-only agents and removes an inherited value', async (t) => {
  const { env, agentDir, ok, idle } = toolHome(t);
  writeFileSync(join(agentDir, 'reader.md'), '---\nreadOnly: true\ntools: [bash]\n---\nRead.');
  env.SLOPQ_READ_ONLY = 'inherited';
  const id = ok(['new', '--agent', 'reader', '--model', 'faux/faux-1']).trim();
  ok(['send', id, bash('printf %s "$SLOPQ_READ_ONLY" > reader.txt')]);
  await idle(id);
  assert.equal(readFileSync(join(env.HOME, 'reader.txt'), 'utf8'), '1');

  writeFileSync(join(agentDir, 'reader.md'), '---\ntools: [bash]\n---\nRead.');
  ok(['send', id, bash('printf %s "$SLOPQ_READ_ONLY" > writer.txt')]);
  await idle(id);
  assert.equal(readFileSync(join(env.HOME, 'writer.txt'), 'utf8'), '');

  writeFileSync(join(agentDir, 'reader.md'), '---\nname: wrong\n---\nBroken');
  ok(['send', id, bash('printf %s "$SLOPQ_READ_ONLY" > broken.txt')]);
  await idle(id);
  assert.equal(readFileSync(join(env.HOME, 'broken.txt'), 'utf8'), '1');

  rmSync(join(agentDir, 'reader.md'));
  ok(['send', id, bash('printf %s "$SLOPQ_READ_ONLY" > missing.txt')]);
  await idle(id);
  assert.equal(readFileSync(join(env.HOME, 'missing.txt'), 'utf8'), '1');
});

test('worker bash forwards the environment, disables prompts, caps output, respects cwd and surfaces errors', async (t) => {
  const { env, ok } = toolHome(t);
  env.CUSTOM = 'forwarded';
  env.EDITOR = 'nvim';
  const result = ok([
    'run',
    '--agent',
    'worker',
    '--cwd',
    'config',
    bash('pwd; env'),
    '--model',
    'faux/faux-1',
  ]);
  assert.equal(result.split('\n')[0], env.XDG_CONFIG_HOME);
  for (const line of ['CUSTOM=forwarded', `HOME=${env.HOME}`, 'EDITOR=true', 'GIT_PAGER=cat'])
    assert.ok(result.split('\n').includes(line), line);
  const failed = ok([
    'run',
    '--agent',
    'worker',
    bash("printf '%60000s' x >&2; exit 23"),
    '--model',
    'faux/faux-1',
  ]);
  assert.match(failed, /^Bash exited with 23\n\[output truncated; full output: [^\n]+\]\n +x\n?$/);
  assert.equal(failed.split('[output truncated').length - 1, 1);
  assert.ok(Buffer.byteLength(failed) <= 50 * 1024 + 2048 + 1);
});

test('cancel kills the bash group even after the shell exits with a child holding pipes', async (t) => {
  const { env, ok, idle, events, messages } = toolHome(t);
  const parent = ok(['new', '--agent', 'orchestrator', '--model', 'faux/faux-1']).trim();
  const pidFile = join(env.HOME, 'pids');
  const task = bash(`(trap '' TERM; exec sleep 15) & echo "$$ $!" > pids; exit 0`);
  ok(['send', parent, call('worker', { task, model: 'faux/faux-1' })]);
  await idle(parent);
  const id = text(messages(parent).at(-1));
  await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').includes('\n'));
  const [shell, child] = readFileSync(pidFile, 'utf8').trim().split(' ');
  await until(() => !existsSync(`/proc/${shell}`));
  assert.ok(existsSync(`/proc/${child}`));
  ok(['cancel', id]);
  await idle(id);
  await until(() => !existsSync(`/proc/${child}`));
  const end = events(id).find((event) => event.type === 'tool_execution_end');
  assert.ok(end);
  assert.equal(end.isError, true);
  assert.ok(end.error);
  assert.match(end.error, /cancelled/);
  const last = events(id).at(-1);
  assert.equal(last?.type, 'run_end');
  assert.equal(last.stopReason, 'aborted');
  await idle(parent);
  const report = messages(parent).at(-2);
  assert.equal(text(report), '');
  assert.deepEqual(report?.role === 'user' && report.sender, { id, reason: 'aborted' });
});

test('bash has a required description and missing or null descriptions still run', async (t) => {
  const { tools, bash } = await setup(t);
  const tool = tools.get('bash');
  assert.ok(tool);
  const parameters = tool.parameters as {
    properties: { description: { type: string } };
    required: string[];
  };
  assert.equal(parameters.properties.description.type, 'string');
  assert.deepEqual(parameters.required, ['command', 'description']);
  assert.equal(await bash('printf missing'), 'missing');
  assert.equal(
    (await runTool(tools, 'bash', { command: 'printf null', description: null })).trim(),
    'null',
  );
  assert.equal(
    (await runTool(tools, 'bash', { command: 'printf kept', description: 'Print kept' })).trim(),
    'kept',
  );
});
