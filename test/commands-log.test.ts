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

import type { SessionEvent } from '../packages/cli/src/session.ts';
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
  const raw = viewer(t, env, 'events', id, '--watch');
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

test('messages --text prints only user and assistant text, skipping tool results, images and empty messages', async (t) => {
  const { ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const history = [
    {
      role: 'user',
      content: [{ type: 'text', text: 'why did we drop the daemon?' }],
      timestamp: 1,
    },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'hidden thought' },
        { type: 'text', text: 'Because each session runs in its own process.' },
        { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } },
      ],
      timestamp: 2,
    },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'secret file list' }],
      isError: false,
      timestamp: 3,
    },
    {
      role: 'user',
      content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
      timestamp: 4,
    },
    {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'only thinking' }],
      timestamp: 5,
    },
    { role: 'user', content: 'plain string prompt', timestamp: 6 },
    {
      role: 'user',
      content: [{ type: 'text', text: 'worker report' }],
      sender: { id: 'worker-1', reason: 'stop' },
      timestamp: 7,
    },
    {
      role: 'user',
      content: [{ type: 'text', text: 'parent task' }],
      sender: { id: 'parent-1' },
      timestamp: 8,
    },
    {
      role: 'user',
      content: [{ type: 'text', text: '' }],
      sender: { id: 'worker-2', reason: 'aborted' },
      timestamp: 9,
    },
  ];
  writeFileSync(
    path(id, 'messages.jsonl'),
    history.map((message) => `${JSON.stringify(message)}\n`).join(''),
  );
  assert.equal(
    ok(['messages', id, '--text']),
    '[user]\nwhy did we drop the daemon?\n\n' +
      '[assistant]\nBecause each session runs in its own process.\n\n' +
      '[user]\nplain string prompt\n\n' +
      '[worker worker-1 stop]\nworker report\n\n' +
      '[parent]\nparent task\n\n' +
      '[worker worker-2 aborted]\n\n\n',
  );
});

test('messages --text --watch follows new message text and skips other messages', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const history = path(id, 'messages.jsonl');
  const first = `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'first' }], timestamp: 1 })}\n`;
  writeFileSync(
    history,
    `${first}${JSON.stringify({
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'tool output' }],
      isError: false,
      timestamp: 2,
    })}\n`,
  );
  const follower = viewer(t, env, 'messages', id, '--text', '--watch');
  await until(() => follower.text() === '[user]\nfirst\n\n');
  const next = `${JSON.stringify({
    role: 'assistant',
    content: [{ type: 'text', text: 'second' }],
    timestamp: 3,
  })}\n`;
  appendFileSync(history, next);
  await until(() => follower.text() === '[user]\nfirst\n\n[assistant]\nsecond\n\n');
  assert.equal(ok(['messages', id, '--text']), '[user]\nfirst\n\n[assistant]\nsecond\n\n');
  follower.child.kill();
});

test('transcript prints JSON updates, ends by default and watches with --watch', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bytes = Buffer.from('fake png bytes');
  const name = `${'c'.repeat(64)}.png`;
  const images = join(env.XDG_STATE_HOME, 'slopq/images');
  mkdirSync(images, { recursive: true });
  writeFileSync(join(images, name), bytes);
  writeFileSync(
    path(id, 'events.jsonl'),
    `${JSON.stringify({ seq: 1, type: 'user', text: 'hello' })}\n`,
  );
  writeFileSync(
    path(id, 'messages.jsonl'),
    `${JSON.stringify({
      role: 'user',
      requestId: 'req-1',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', data: null, mimeType: 'image/png', file: name },
      ],
      timestamp: 1,
    })}\n`,
  );
  const output = ok(['transcript', id]);
  assert.ok(!output.includes(bytes.toString('base64')));
  const updates = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
  assert.equal(updates.at(-1)?.type, 'state');
  assert.ok(updates.some((update) => update.type === 'event'));
  const message = updates.find((update) => update.type === 'message') as
    | { message: { content: { type: string; data?: string | null; file?: string }[] } }
    | undefined;
  const image = message?.message.content.find((block) => block.type === 'image');
  assert.ok(image);
  assert.equal(image.data, null);
  assert.equal(typeof image.file, 'string');

  const watcher = viewer(t, env, 'transcript', id, '--watch');
  await until(() => watcher.text().trim().split('\n').length >= updates.length);
  const before = watcher.text().trim().split('\n').length;
  appendFileSync(
    path(id, 'events.jsonl'),
    `${JSON.stringify({ seq: 2, type: 'text_delta', delta: 'live' })}\n`,
  );
  await until(() => watcher.text().includes('"delta":"live"'));
  assert.ok(watcher.text().trim().split('\n').length > before);
  assert.ok(!watcher.text().includes(bytes.toString('base64')));
  watcher.child.kill();
});

test('messages --watch keeps reading after clear replaces the log', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const history = path(id, 'messages.jsonl');
  const old = `${JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'old' }], timestamp: 1 })}\n`;
  const next = `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'new '.repeat(200) }], timestamp: 2 })}\n`;
  writeFileSync(history, old);
  const follower = viewer(t, env, 'messages', id, '--watch');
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
  const rawEvents = viewer(t, env, 'events', id, '--watch');
  const rawMessages = viewer(t, env, 'messages', id, '--watch');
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
  writeFileSync(
    path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: raw }], timestamp: 1 })}\n`,
  );
  assert.equal(ok(['messages', id, '--text']), `[user]\n${raw}\n\n`);
  const textTty = scriptSync(
    `exec "$NODE" "$BIN" messages ${id} --text`,
    {
      ...env,
      NODE: process.execPath,
      BIN: bin,
    },
    env.HOME,
  );
  if (textTty.error) throw textTty.error;
  assert.equal(textTty.status, 0, textTty.stderr || textTty.stdout);
  assert.equal(textTty.stdout.replace(/\r/g, ''), '[user]\nhello\n\n');
});
