import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { SessionEvent } from '../src/session.ts';
import { bin, home, until } from './support/home.ts';

function viewer(t: TestContext, env: ReturnType<typeof home>['env'], ...args: string[]) {
  const child = spawn(process.execPath, [bin, ...args], { env, cwd: env.HOME, timeout: 15000 });
  const closed = once(child, 'close');
  t.after(() => child.kill());
  let output = '',
    errors = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    errors += chunk;
  });
  return {
    child,
    text: () => output,
    async done() {
      assert.deepEqual(await closed, [0, null], errors);
      assert.equal(errors, '');
    },
  };
}

test('events and attach replay once and follow split UTF-8 without repairing the log', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl');
  let seq = 0;
  function line(event: Partial<SessionEvent> & { text?: string }) {
    return `${JSON.stringify({ seq: ++seq, ...event })}\n`;
  }
  const replay =
    line({ type: 'user', text: '\x1b[31mhello\x1b[0m' }) +
    line({ type: 'text_delta', delta: 'one ' });
  const next = Buffer.from(line({ type: 'text_delta', delta: '👋 two\x1b' }));
  const split = next.indexOf('👋') + 2;
  appendFileSync(log, replay);
  appendFileSync(log, next.subarray(0, split));
  assert.equal(ok(['events', id]), replay);
  const raw = viewer(t, env, 'events', id, '--follow');
  const attached = viewer(t, env, 'attach', id);
  await until(() => raw.text() === replay && attached.text() === '> hello\none ');
  assert.deepEqual(
    readFileSync(log),
    Buffer.concat([Buffer.from(replay), next.subarray(0, split)]),
  );
  appendFileSync(log, next.subarray(split));
  appendFileSync(
    log,
    line({ type: 'text_delta', delta: '[2J\r\x07' }) +
      line({ type: 'assistant_end', stopReason: 'stop', text: 'must not repeat' }) +
      line({ type: 'tool_execution_end', toolName: 'test\x9b', isError: true, error: 'oops\x08' }) +
      line({ type: 'error', message: 'bad\x1b]52;c;x\x07' }),
  );
  const expected = '> hello\none 👋 two[2J\n[test failed: oops]\n[error] bad\n';
  await until(() => attached.text() === expected && raw.text() === readFileSync(log, 'utf8'));
  const marker =
    line({ type: 'tool_execution_start' }) +
    line({ type: 'tool_execution_end', isError: true }) +
    line({ type: 'error' });
  const committed = raw.text() + marker;
  const marked = `${expected}[tool started]\n[tool failed: unknown error]\n[error] unknown error\n`;
  appendFileSync(log, `${marker}{"torn":"`);
  await until(() => attached.text() === marked && raw.text() === committed);
  truncateSync(log, Buffer.byteLength(committed));
  appendFileSync(log, line({ type: 'clear' }));
  await until(
    () => attached.text() === `${marked}[cleared]\n` && raw.text() === readFileSync(log, 'utf8'),
  );
  attached.child.stdin.end();
  await attached.done();
  raw.child.stdout.destroy();
  appendFileSync(log, line({ type: 'user', text: 'x'.repeat(100000) }));
  await raw.done();
  assert.equal(ok(['events', id]), readFileSync(log, 'utf8'));
});

test('EOF detaches the last viewer without cancelling an active tool or its runner', async (t) => {
  const { env, ok, json, idle } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const gate = join(env.HOME, 'tool');
  const attached = viewer(t, env, 'attach', id);
  env.NODE_OPTIONS = `--import=${new URL('./support/runner-fixture.ts', import.meta.url)}`;
  writeFileSync(gate, '');
  try {
    ok(['send', id, 'tool']);
    await until(
      () => existsSync(join(env.HOME, 'tool-ready')) && attached.text().includes('[gate started]'),
    );
    attached.child.stdin.end();
    await attached.done();
    assert.equal(json(id, 'status').state, 'running');
  } finally {
    rmSync(gate);
  }
  await idle(id);
  assert.ok(!existsSync(join(env.HOME, 'aborted')));
  assert.equal(ok(['attach', id]), '> tool\n[gate started]\n[gate done]\nresult\n');
});

test('event and non-TTY attach followers drain events and exit after session deletion', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl');
  const first = `${JSON.stringify({ seq: 1, type: 'user', text: 'first' })}\n`;
  const last = `${JSON.stringify({ seq: 2, type: 'user', text: 'last' })}\n`;
  writeFileSync(log, first);
  const raw = viewer(t, env, 'events', id, '--follow');
  const attached = viewer(t, env, 'attach', id);
  await until(() => raw.text() === first && attached.text() === '> first\n');
  appendFileSync(log, last);
  rmSync(path(id), { recursive: true, force: true });
  await raw.done();
  await attached.done();
  assert.equal(raw.text(), first + last);
  assert.equal(attached.text(), '> first\n> last\n');
  assert.ok(!existsSync(path(id)));
});
