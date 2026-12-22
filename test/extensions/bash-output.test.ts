import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sessionConfig } from '../../src/session.ts';
import { localHome, until } from '../home.ts';
import { directTools, runTool } from '../tool-helpers.ts';

const cap = 50 * 1024;

async function setup(t: TestContext) {
  const h = localHome(t);
  const spill = join(h.env.HOME, 'tmp');
  mkdirSync(spill);
  h.env.TMPDIR = spill;
  t.mock.method(os, 'tmpdir', () => spill);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const tools = await directTools(
    sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd: h.env.HOME }),
  );
  return {
    ...h,
    spill,
    tools,
    bash: (command: string, signal?: AbortSignal) => runTool(tools, 'bash', { command }, signal),
  };
}

function savedPath(text: string) {
  const match = /\[output truncated; full output: ([^\n]+)\]/.exec(text);
  assert.ok(match, text.slice(-300));
  return match[1].replace(/; only the first 10 MiB were saved$/, '');
}

test('bash saves the complete stream from its first byte', async (t) => {
  const { bash, spill } = await setup(t);
  const text = await bash("printf 'begin\\n'; printf '%60000s' x; printf '\\nend\\n'");
  const path = savedPath(text);
  assert.equal(readFileSync(path, 'utf8'), `begin\n${' '.repeat(59999)}x\nend\n`);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(Buffer.byteLength(text) <= cap + 2048);
  assert.equal(readdirSync(spill).length, 1);
});

test('bash bounds its streaming file at 10 MiB', async (t) => {
  const { bash } = await setup(t);
  const text = await bash("for i in {1..11}; do printf '%1048576s' x; done");
  const path = savedPath(text);
  assert.match(text, /only the first 10 MiB were saved/);
  assert.equal(statSync(path).size, 10 * 1024 * 1024);
  assert.ok(Buffer.byteLength(text) <= cap + 2048);
});

test('bash reports a file limit only past 10 MiB', async (t) => {
  const { bash } = await setup(t);
  const command = "for i in {1..10}; do printf '%1048576s' x; done";
  const exact = await bash(command);
  assert.equal(statSync(savedPath(exact)).size, 10 * 1024 * 1024);
  assert.doesNotMatch(exact, /only the first/);
  assert.match(await bash(`${command}; printf y`), /only the first 10 MiB were saved/);
});

test('bash nonzero exit keeps its status and one saved file', async (t) => {
  const { bash, spill } = await setup(t);
  await assert.rejects(bash("printf '%60000s' x; exit 23"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^Bash exited with 23\n/);
    const path = savedPath(error.message);
    assert.equal(readFileSync(path, 'utf8'), `${' '.repeat(59999)}x`);
    assert.equal(readdirSync(spill).length, 1);
    return true;
  });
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

test('read and grep keep plain markers and create no files', async (t) => {
  const { env, spill, tools, bash } = await setup(t);
  const longFile = join(env.HOME, 'long.txt');
  writeFileSync(longFile, 'x'.repeat(cap + 1));

  for (const [name, args] of [
    ['read', { path: longFile }],
    ['grep', { pattern: 'x', path: longFile }],
  ] as const) {
    const text = await runTool(tools, name, args);
    assert.match(text, /\[output truncated\]/, name);
    assert.doesNotMatch(text, /full output:/, name);
  }
  assert.deepEqual(readdirSync(spill), []);

  const saved = await bash("printf '%60000s' x");
  const path = savedPath(saved);
  const reread = await runTool(tools, 'read', { path });
  assert.match(reread, /\[output truncated\]/);
  assert.doesNotMatch(reread, /full output:/);
  assert.deepEqual(readdirSync(spill), [path.split('/').at(-1)]);
});
