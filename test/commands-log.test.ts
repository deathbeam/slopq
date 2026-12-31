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

import type { SessionEvent, TranscriptUpdate } from '../packages/cli/src/session.ts';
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

function updates(text: string): TranscriptUpdate[] {
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TranscriptUpdate);
}

function rawEvents(text: string): SessionEvent[] {
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SessionEvent);
}

function wrapEvents(events: SessionEvent[]) {
  return events.map((event) => `${JSON.stringify({ type: 'event', event })}\n`).join('');
}

test('logs --type takes one value per flag before or after the ID and accumulates repeats', async (t) => {
  const { ok, fail, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const event = { seq: 1, type: 'user', requestId: 'request-1' } as const;
  const message = {
    role: 'user',
    content: [{ type: 'text', text: 'hello' }],
    timestamp: 1,
  } as const;
  writeFileSync(path(id, 'events.jsonl'), `${JSON.stringify(event)}\n`);
  writeFileSync(path(id, 'messages.jsonl'), `${JSON.stringify(message)}\n`);
  const eventLine = `${JSON.stringify({ type: 'event', event })}\n`;
  const messageLine = `${JSON.stringify({ type: 'message', message })}\n`;
  assert.equal(ok(['logs', '--type', 'message', id]), messageLine);
  assert.equal(ok(['logs', id, '--type', 'message']), messageLine);
  assert.equal(
    ok(['logs', '--type', 'message', '--type', 'event', id]),
    `${eventLine}${messageLine}`,
  );
  assert.equal(
    ok(['logs', id, '--type', 'event', '--type', 'message']),
    `${eventLine}${messageLine}`,
  );
  assert.match(fail(['logs', id, '--type', 'bogus']), /Allowed choices are/);
});

test('logs --type event prints filtered NDJSON and follows without rewriting the log', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl');
  let seq = 0;
  function line(event: Partial<SessionEvent> & { text?: string }) {
    return `${JSON.stringify({ seq: ++seq, ...event })}\n`;
  }
  const replayEvents = [
    { seq: 1, type: 'user', text: '\x1b[31mhello\x1b[0m' } as unknown as SessionEvent,
    { seq: 2, type: 'text_delta', delta: 'one ' } as unknown as SessionEvent,
  ];
  const replay = replayEvents.map((event) => `${JSON.stringify(event)}\n`).join('');
  const next = Buffer.from(line({ type: 'text_delta', delta: '👋 two\x1b' }));
  const split = next.indexOf('👋') + 2;
  appendFileSync(log, replay);
  appendFileSync(log, next.subarray(0, split));
  assert.equal(ok(['logs', id, '--type', 'event']), wrapEvents(replayEvents));
  const raw = viewer(t, env, 'logs', id, '--type', 'event', '--watch');
  await until(() => raw.text() === wrapEvents(replayEvents));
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
  await until(() => raw.text() === wrapEvents(rawEvents(readFileSync(log, 'utf8'))));
  const marker =
    line({ type: 'tool_execution_start' }) +
    line({ type: 'tool_execution_end', isError: true }) +
    line({ type: 'error' });
  const committed = raw.text() + wrapEvents(rawEvents(marker));
  const beforeTorn = readFileSync(log);
  appendFileSync(log, `${marker}{"torn":"`);
  await until(() => raw.text() === committed);
  truncateSync(log, beforeTorn.length + Buffer.byteLength(marker));
  appendFileSync(log, line({ type: 'clear' }));
  await until(() => raw.text() === wrapEvents(rawEvents(readFileSync(log, 'utf8'))));
  raw.child.stdout.destroy();
  appendFileSync(log, line({ type: 'user', text: 'x'.repeat(100000) }));
  await raw.done();
  assert.equal(
    ok(['logs', id, '--type', 'event']),
    wrapEvents(rawEvents(readFileSync(log, 'utf8'))),
  );
});

test('logs prints message text by default and strips image data from NDJSON', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const name = `${'a'.repeat(64)}.png`;
  const bytes = Buffer.from('fake png bytes');
  const images = join(env.XDG_STATE_HOME, 'slopq/images');
  mkdirSync(images, { recursive: true });
  writeFileSync(join(images, name), bytes);
  const message = {
    role: 'user',
    requestId: 'req-1',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image', data: null, mimeType: 'image/png', file: name },
    ],
    timestamp: 1,
  };
  writeFileSync(path(id, 'messages.jsonl'), `${JSON.stringify(message)}\n`);
  assert.equal(ok(['logs', id]), '[user]\nlook\n\n');
  const output = ok(['logs', id, '--json']);
  assert.ok(!output.includes(bytes.toString('base64')));
  const [update] = updates(output);
  assert.equal(update?.type, 'message');
  if (update?.type !== 'message') assert.fail('missing message update');
  const image = (
    update.message.content as { type: string; data?: string | null; file?: string }[]
  ).find((block) => block.type === 'image');
  assert.ok(image);
  assert.equal(image.data, null);
  assert.equal(typeof image.file, 'string');
  const typed = ok(['logs', id, '--type', 'message']);
  assert.deepEqual(updates(typed), [update]);
  assert.equal(ok(['logs', id]), '[user]\nlook\n\n');
});

test('logs prints only user and assistant text, skipping tool results, images and empty messages', async (t) => {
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
    ok(['logs', id]),
    '[user]\nwhy did we drop the daemon?\n\n' +
      '[assistant]\nBecause each session runs in its own process.\n\n' +
      '[user]\nplain string prompt\n\n' +
      '[worker worker-1 stop]\nworker report\n\n' +
      '[parent]\nparent task\n\n' +
      '[worker worker-2 aborted]\n\n\n',
  );
});

test('logs --watch follows new message text and skips other messages', async (t) => {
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
  const follower = viewer(t, env, 'logs', id, '--watch');
  await until(() => follower.text() === '[user]\nfirst\n\n');
  const next = `${JSON.stringify({
    role: 'assistant',
    content: [{ type: 'text', text: 'second' }],
    timestamp: 3,
  })}\n`;
  appendFileSync(history, next);
  await until(() => follower.text() === '[user]\nfirst\n\n[assistant]\nsecond\n\n');
  assert.equal(ok(['logs', id]), '[user]\nfirst\n\n[assistant]\nsecond\n\n');
  follower.child.kill();
});

test('logs --json prints transcript updates, ends by default and watches with --watch', async (t) => {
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
  const output = ok(['logs', id, '--json']);
  assert.ok(!output.includes(bytes.toString('base64')));
  const list = updates(output);
  assert.equal(list.at(-1)?.type, 'state');
  assert.ok(list.some((update) => update.type === 'event'));
  const message = list.find((update) => update.type === 'message');
  assert.ok(message?.type === 'message');
  const image = (
    message.message.content as { type: string; data?: string | null; file?: string }[]
  ).find((block) => block.type === 'image');
  assert.ok(image);
  assert.equal(image.data, null);
  assert.equal(typeof image.file, 'string');

  const watcher = viewer(t, env, 'logs', id, '--json', '--watch');
  await until(() => watcher.text().trim().split('\n').length >= list.length);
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

test('logs --type filters updates, may repeat, and rejects unknown types', async (t) => {
  const { ok, fail, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(path(id, 'events.jsonl'), `${JSON.stringify({ seq: 1, type: 'user' })}\n`);
  writeFileSync(
    path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 })}\n`,
  );
  const messagesOnly = updates(ok(['logs', id, '--type', 'message']));
  assert.deepEqual(
    messagesOnly.map((update) => update.type),
    ['message'],
  );
  const both = updates(ok(['logs', id, '--type', 'event', '--type', 'message']));
  assert.deepEqual(
    both.map((update) => update.type),
    ['event', 'message'],
  );
  assert.deepEqual(updates(ok(['logs', id, '--type', 'state'])), [
    { type: 'state', state: 'idle' },
  ]);
  assert.deepEqual(updates(ok(['logs', id, '--type', 'queued'])), []);
  assert.deepEqual(updates(ok(['logs', id, '--type', 'live'])), []);
  assert.match(fail(['logs', id, '--type', 'bogus']), /bogus/);
});

test('logs --watch keeps reading after clear replaces the log', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const history = path(id, 'messages.jsonl');
  const old = `${JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'old' }], timestamp: 1 })}\n`;
  const next = `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'new '.repeat(200) }], timestamp: 2 })}\n`;
  writeFileSync(history, old);
  const follower = viewer(t, env, 'logs', id, '--watch');
  await until(() => follower.text() === '[assistant]\nold\n\n');
  ok(['clear', id]);
  writeFileSync(history, next);
  await until(() => follower.text() === `[assistant]\nold\n\n[user]\n${'new '.repeat(200)}\n\n`);
  assert.equal(ok(['logs', id]), `[user]\n${'new '.repeat(200)}\n\n`);
  follower.child.kill();
});

test('logs followers drain records and exit after session deletion', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const eventLog = path(id, 'events.jsonl');
  const history = path(id, 'messages.jsonl');
  const eventRecords = [1, 2].map(
    (seq) => ({ seq, type: 'user', text: `${seq}` }) as unknown as SessionEvent,
  );
  const messageRecords = [1, 2].map((seq) => ({
    role: 'user',
    content: [{ type: 'text', text: `${seq}` }],
    timestamp: seq,
  }));
  writeFileSync(eventLog, `${JSON.stringify(eventRecords[0])}\n`);
  writeFileSync(history, `${JSON.stringify(messageRecords[0])}\n`);
  const rawEvents = viewer(t, env, 'logs', id, '--type', 'event', '--watch');
  const rawMessages = viewer(t, env, 'logs', id, '--type', 'message', '--watch');
  await until(
    () =>
      rawEvents.text() === wrapEvents([eventRecords[0]!]) &&
      rawMessages.text() === `${JSON.stringify({ type: 'message', message: messageRecords[0] })}\n`,
  );
  appendFileSync(eventLog, `${JSON.stringify(eventRecords[1])}\n`);
  appendFileSync(history, `${JSON.stringify(messageRecords[1])}\n`);
  await until(
    () => updates(rawEvents.text()).length === 2 && updates(rawMessages.text()).length === 2,
  );
  rmSync(path(id), { recursive: true, force: true });
  await rawEvents.done();
  await rawMessages.done();
  assert.deepEqual(
    updates(rawEvents.text()).flatMap((update) => (update.type === 'event' ? [update.event] : [])),
    eventRecords,
  );
  assert.deepEqual(
    updates(rawMessages.text()).flatMap((update) =>
      update.type === 'message' ? [update.message] : [],
    ),
    messageRecords,
  );
  assert.ok(!existsSync(path(id)));
});

test('logs leaves a shared stdout open for the next shell command', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 })}\n`,
  );
  const child = spawn('bash', ['-c', `"$NODE" "$BIN" logs ${id}; echo after`], {
    env: { ...env, NODE: process.execPath, BIN: bin },
    cwd: env.HOME,
    stdio: 'pipe',
  });
  t.after(() => child.kill());
  let output = '';
  let errors = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    errors += chunk;
  });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(code, 0, errors);
  assert.equal(errors, '');
  assert.ok(output.endsWith('after\n'), JSON.stringify(output));
});

test('logs text output strips control and bidi characters on a TTY while pipes stay raw', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const raw = '\x1b[31mhello\x1b[0m\x07\x9b2J\u202e';
  writeFileSync(
    path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: raw }], timestamp: 1 })}\n`,
  );
  assert.equal(ok(['logs', id]), `[user]\n${raw}\n\n`);
  const textTty = scriptSync(
    `exec "$NODE" "$BIN" logs ${id}`,
    { ...env, NODE: process.execPath, BIN: bin },
    env.HOME,
  );
  if (textTty.error) throw textTty.error;
  assert.equal(textTty.status, 0, textTty.stderr || textTty.stdout);
  assert.equal(textTty.stdout.replace(/\r/g, ''), '[user]\nhello\n\n');
});
