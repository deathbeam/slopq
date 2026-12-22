import assert from 'node:assert/strict';
import fs, { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { JsonObject } from '@earendil-works/pi-ai';
import { sessionConfig } from '../../src/session.ts';
import { localHome } from '../home.ts';
import { directTools, runTool } from '../tool-helpers.ts';

async function setup(t: TestContext) {
  const h = localHome(t);
  const cwd = join(h.env.HOME, 'session');
  const other = join(h.env.HOME, 'other');
  mkdirSync(cwd);
  mkdirSync(other);
  const tools = await directTools(
    sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd }),
  );
  const read = (args: JsonObject, signal?: AbortSignal) => runTool(tools, 'read', args, signal);
  return { ...h, cwd, other, read };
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
    'two\nthree\n[read truncated]',
  );
  assert.equal(await read({ path: 'lines.txt', offset: 2, limit: 3 }), 'two\nthree\nfour\n');
  assert.equal(await read({ path: 'lines.txt', offset: 4 }), 'four\n');
});

test('read caps a long single line and clearly marks truncation', async (t) => {
  const { cwd, read } = await setup(t);
  const exact = 'x'.repeat(32 * 1024);
  writeFileSync(join(cwd, 'exact.txt'), exact);
  assert.equal(await read({ path: 'exact.txt' }), exact);
  writeFileSync(join(cwd, 'long.txt'), 'x'.repeat(40000));
  const result = await read({ path: 'long.txt' });
  assert.equal(result, `${exact}\n[read truncated]`);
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
  const suffix = '\n[read truncated]';
  assert.ok(result.endsWith(suffix));
  const content = result.slice(0, -suffix.length);
  assert.ok(Buffer.byteLength(content) <= 32 * 1024);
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
