import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { SessionEvent } from '../packages/slopq/src/session.ts';
import { bin, home, scriptSync, until } from './support/home.ts';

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

test('events replays and follows raw records without rewriting the log', async (t) => {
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
  await until(() => raw.text() === replay);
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
  await until(() => raw.text() === readFileSync(log, 'utf8'));
  const marker =
    line({ type: 'tool_execution_start' }) +
    line({ type: 'tool_execution_end', isError: true }) +
    line({ type: 'error' });
  const committed = raw.text() + marker;
  appendFileSync(log, `${marker}{"torn":"`);
  await until(() => raw.text() === committed);
  truncateSync(log, Buffer.byteLength(committed));
  appendFileSync(log, line({ type: 'clear' }));
  await until(() => raw.text() === readFileSync(log, 'utf8'));
  raw.child.stdout.destroy();
  appendFileSync(log, line({ type: 'user', text: 'x'.repeat(100000) }));
  await raw.done();
  assert.equal(ok(['events', id]), readFileSync(log, 'utf8'));
});

test('messages prints messages.jsonl byte for byte and keeps image data as a file reference', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const name = `${'a'.repeat(64)}.png`;
  const bytes = Buffer.from('fake png bytes');
  const images = join(env.XDG_STATE_HOME, 'slopq/images');
  mkdirSync(images, { recursive: true });
  writeFileSync(join(images, name), bytes);
  const raw =
    `{ "role" : "user", "content" : [ { "type" : "text", "text" : "look" }, ` +
    `{ "type" : "image", "data" : null, "mimeType" : "image/png", "file" : "${name}" } ], ` +
    `"timestamp" : 1 }\n`;
  writeFileSync(path(id, 'messages.jsonl'), raw);
  const output = ok(['messages', id]);
  assert.equal(output, raw);
  assert.ok(!output.includes(bytes.toString('base64')));
});

test('messages --follow keeps reading after clear truncates the log', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const history = path(id, 'messages.jsonl');
  const old = `${JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'old '.repeat(100) }], timestamp: 1 })}\n`;
  const next = `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'new' }], timestamp: 2 })}\n`;
  writeFileSync(history, old);
  const follower = viewer(t, env, 'messages', id, '--follow');
  await until(() => follower.text() === old);
  ok(['clear', id]);
  writeFileSync(history, next);
  await until(() => follower.text() === old + next);
  assert.equal(ok(['messages', id]), next);
  follower.child.kill();
});

test('events and messages followers drain records and exit after session deletion', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const eventLog = path(id, 'events.jsonl');
  const history = path(id, 'messages.jsonl');
  const events = [1, 2].map((seq) => `${JSON.stringify({ seq, type: 'user', text: `${seq}` })}\n`);
  const messages = [1, 2].map(
    (seq) =>
      `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: `${seq}` }], timestamp: seq })}\n`,
  );
  writeFileSync(eventLog, events[0]);
  writeFileSync(history, messages[0]);
  const rawEvents = viewer(t, env, 'events', id, '--follow');
  const rawMessages = viewer(t, env, 'messages', id, '--follow');
  await until(() => rawEvents.text() === events[0] && rawMessages.text() === messages[0]);
  appendFileSync(eventLog, events[1]);
  appendFileSync(history, messages[1]);
  rmSync(path(id), { recursive: true, force: true });
  await rawEvents.done();
  await rawMessages.done();
  assert.equal(rawEvents.text(), events[0] + events[1]);
  assert.equal(rawMessages.text(), messages[0] + messages[1]);
  assert.ok(!existsSync(path(id)));
});

test('TTY log output strips control and bidi characters while pipes stay byte-for-byte', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const raw = '\x1b[31mhello\x1b[0m\x07\x9b2J\u202e';
  const records = {
    events: `{"seq":1,"type":"user","text":"${raw}"}\n`,
    messages: `{"role":"user","content":[{"type":"text","text":"${raw}"}],"timestamp":1}\n`,
  };
  for (const [name, record] of Object.entries(records)) {
    writeFileSync(path(id, `${name}.jsonl`), record);
    assert.equal(ok([name, id]), record);
    const tty = scriptSync(
      `exec "$NODE" "$BIN" ${name} ${id}`,
      { ...env, NODE: process.execPath, BIN: bin },
      env.HOME,
    );
    if (tty.error) throw tty.error;
    assert.equal(tty.status, 0, tty.stderr || tty.stdout);
    const stdout = tty.stdout.replace(/\r/g, '');
    assert.equal(stdout, record.replace(raw, 'hello'));
  }
});
