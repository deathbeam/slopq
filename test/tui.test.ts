import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { stripVTControlCharacters as plain } from 'node:util';
import type {
  AssistantMessage,
  JsonObject,
  ToolCall,
  ToolResultMessage,
} from '@earendil-works/pi-ai';
import { visibleWidth } from '@earendil-works/pi-tui';
import { slopq } from 'slopq';
import { records, type SessionEvent, type SessionMessage } from '../src/session.ts';
import { Transcript } from '../src/tui.ts';
import { bin, home, until, withEnv } from './home.ts';

const fullRedraw = '\x1b[2J\x1b[H\x1b[3J';
type EventFixture = Partial<SessionEvent> & { type: SessionEvent['type']; text?: string };
const lines = (...items: (EventFixture | Partial<SessionMessage>)[]) =>
  items.map((item) => `${JSON.stringify(item)}\n`).join('');

// Replay intentionally incomplete log records, including legacy assistant_end text.
function replay(transcript: Transcript, ...events: EventFixture[]) {
  for (const event of records<SessionEvent>(Buffer.from(lines(...events)))) transcript.event(event);
}

const start = (id: string) =>
  ({ type: 'tool_execution_start', toolCallId: id, toolName: 'sample' }) as const;
const end = (id: string) => ({ ...start(id), type: 'tool_execution_end' }) as const;
const call = (id: string, args: JsonObject): ToolCall => ({
  type: 'toolCall',
  id,
  name: 'sample',
  arguments: args,
});
const assistant = (...content: ToolCall[]) => ({ role: 'assistant', content }) as AssistantMessage;
const result = (toolCallId: string, text: string, durationMs?: number): ToolResultMessage => ({
  role: 'toolResult',
  toolCallId,
  toolName: 'sample',
  timestamp: 0,
  isError: false,
  durationMs,
  details: { private: true },
  content: [
    { type: 'image', data: 'private', mimeType: 'image/png' },
    { type: 'text', text },
  ],
});

function firstUserText(messages: SessionMessage[]) {
  const block = messages.find((m) => m.role === 'user')?.content[0];
  assert.ok(block && typeof block !== 'string' && block.type === 'text');
  return block.text;
}

test('streamed Markdown, ANSI labels and expandable reports are safe at narrow widths', () => {
  const transcript = new Transcript();
  replay(
    transcript,
    { type: 'user', text: '⚡ question\x1b]52;c;secret\x07' },
    { type: 'text_delta', delta: '**first' },
  );
  assert.match(plain(transcript.render(55).join('')), /first/);
  replay(
    transcript,
    { type: 'text_delta', delta: ' answer** [link](file:///tmp/demo)\x1b' },
    { type: 'text_delta', delta: '[3J\u202e' },
    { type: 'assistant_end', text: 'private' },
    { type: 'user', text: '[worker 1234-5678 stop] 1\n2\n3\n4\n5\nlast line' },
  );
  const output = transcript.render(55).join('\n');
  assert.match(output, /\x1b\[38;5;4m.*>.*\x1b\[39m ⚡ question/);
  assert.match(output, /\x1b\[38;5;5m.*worker/);
  assert.doesNotMatch(output, /\x1b\[48;/);
  assert.match(output, /\x1b\[1mfirst answer/);
  assert.doesNotMatch(output, /secret|private|last line|\x1b\]|\x1b\[3J|\u202e/);
  transcript.toggle();
  assert.match(plain(transcript.render(55).join('')), /last line/);
  for (const width of [4, 9, 21, 40]) {
    assert.ok(transcript.render(width).every((line) => visibleWidth(line) <= width));
  }
});

test('streamed paragraphs and tool output keep only the intended row gaps', () => {
  const transcript = new Transcript();
  const rows = () => transcript.render(50).map((line) => plain(line).trim());
  replay(transcript, { type: 'text_delta', delta: 'first\n\n' });
  assert.deepEqual(rows(), ['first', '']);
  replay(transcript, { type: 'text_delta', delta: 'second\n\n' }, end('x'));
  transcript.message(result('x', '1\n2\n3\n4\n5\n', 0));
  const expected = [
    'first',
    '',
    'second',
    '',
    '',
    'sample',
    '',
    '1',
    '2',
    '3',
    '4',
    '5',
    '',
    'Took 0.0s',
    '',
    '',
  ];
  assert.deepEqual(rows(), expected);
  transcript.toggle();
  assert.deepEqual(rows(), expected);
});

test('collapsed tools show readable arguments and expand to the original JSON', () => {
  const transcript = new Transcript();
  const command = 'echo "bash is working" && uname -a && pwd';
  const args: JsonObject[] = [
    { command },
    {},
    { count: 0 },
    { text: 'two words', flag: false, n: null, data: { a: [1, 2] } },
  ];
  for (const [index, fields] of args.entries()) {
    const id = String(index);
    replay(transcript, end(id));
    transcript.message(assistant(call(id, fields)));
    transcript.message(result(id, ''));
  }
  const rows = () =>
    transcript
      .render(90)
      .map((line) => plain(line).slice(1).trimEnd())
      .filter(Boolean);
  assert.deepEqual(rows(), [
    `sample ${command}`,
    'sample',
    'sample count=0',
    'sample text=two words  flag=false  n=null  data={"a":[1,2]}',
  ]);
  transcript.toggle();
  assert.equal(
    rows().join('\n'),
    args.map((fields) => `sample\n${JSON.stringify(fields, null, 2)}`).join('\n'),
  );
});

test('tool previews keep untrusted keys and multiline values on one row', () => {
  const transcript = new Transcript();
  replay(transcript, start('x'));
  const args = { 'key\nextra': '⚡\ttext\r\nhidden', other: '\x1b[3Jok\u202e\u2028more' };
  transcript.message(assistant(call('x', args)));
  for (const width of [80, 16, 4]) {
    const rows = transcript.render(width);
    assert.ok(rows.every((line) => visibleWidth(line) <= width));
    assert.doesNotMatch(rows.join(''), /\x1b\[3J|\u202e|\u2028|\r|\n/);
    const text = rows.map((line) => plain(line).trim()).filter(Boolean);
    assert.equal(text.length, 1);
    if (width === 80) assert.equal(text[0], 'sample … key…=⚡ text…  other=ok…');
  }
});

test('incremental replay pairs parallel calls, late results and reused IDs across clear', async (t) => {
  const { ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl'),
    history = path(id, 'messages.jsonl');
  const transcript = new Transcript();
  const refresh = () => transcript.refresh(path(id));
  const render = () => plain(transcript.render(50).join('\n')).replace(/\s+/g, ' ');
  appendFileSync(log, lines(start('a'), start('b'), end('b'), end('a')));
  const calls = lines(
    { role: 'assistant', stopReason: 'aborted', content: [call('a', { value: 'discarded' })] },
    { role: 'assistant', stopReason: 'error', content: [call('b', { value: 'discarded' })] },
    {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [call('a', { value: 'one' }), call('b', { value: 'two' })],
    },
  );
  const results = lines(result('a', 'first\x1b[3J', 1230), result('b', 'second', 0));
  writeFileSync(history, calls + results.slice(0, 50));
  await refresh();
  assert.match(render(), /sample .*one.*sample .*two/);
  assert.doesNotMatch(render(), /discarded|Took/);
  assert.equal(readFileSync(history, 'utf8'), calls + results.slice(0, 50));
  appendFileSync(history, results.slice(50));
  await refresh();
  assert.match(render(), /one.*first Took 1.2s sample .*two.*second Took 0.0s/);
  assert.equal(await refresh(), false);
  appendFileSync(log, lines(start('a'), { ...end('a'), isError: true, error: 'failed\x07' }));
  appendFileSync(
    history,
    lines(assistant(call('a', { value: 'three' })), result('a', 'third', 350)),
  );
  await refresh();
  transcript.toggle();
  assert.match(render(), /one.*first.*two.*second.*sample failed.*three.*third/);
  assert.doesNotMatch(transcript.render(50).join(''), /private|\x07|\x1b\[3J/);

  writeFileSync(
    history,
    lines(assistant(call('a', { value: 'after' })), result('a', 'new result', 100)),
  );
  appendFileSync(log, lines({ type: 'clear' }, start('a'), end('a')));
  await refresh();
  assert.match(render(), /\[cleared\] sample .*after.*new result/);
  assert.doesNotMatch(render(), /first|second|third/);
  const replay = new Transcript();
  await replay.refresh(path(id));
  replay.toggle();
  assert.deepEqual(replay.render(50), transcript.render(50));
  assert.equal(
    ok(['attach', id]),
    '[sample started]\n[sample started]\n[sample done]\n[sample done]\n' +
      '[sample started]\n[sample failed: failed]\n[cleared]\n[sample started]\n[sample done]\n',
  );
});

test('missing tool names and errors use the same defaults as plain attach', () => {
  const transcript = new Transcript();
  replay(
    transcript,
    { type: 'tool_execution_start' },
    { type: 'tool_execution_end', isError: true },
    { type: 'error' },
  );
  assert.match(
    plain(transcript.render(50).join(' ')),
    /tool failed\s+unknown error\s+Error: unknown error/,
  );
});

function tty(t: TestContext, env: ReturnType<typeof home>['env'], id: string, redirect = false) {
  const command = `stty rows 10 cols 70; before=$(stty -g)
    sh -c 'echo $$ > pid; exec "$NODE" "$BIN" attach ${id}'${redirect ? ' >out' : ''}; code=$?
    test "$(stty -g)" = "$before" || exit 99; exit "$code"`;
  const child = spawn('script', ['-qec', command, '/dev/null'], {
    env: { ...env, NODE: process.execPath, BIN: bin, PI_HYPERLINKS: '1' },
    cwd: env.HOME,
    timeout: 15000,
  });
  const closed = once(child, 'close');
  t.after(() => child.kill());
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  return {
    text: () => output,
    type: (text: string) => child.stdin.write(text),
    async done(code = 0) {
      assert.deepEqual(await closed, [code, null], output);
      if (redirect) return;
      assert.match(output, /\x1b\[\?25h/);
      assert.match(output, /\x1b\[\?2004l/);
      assert.doesNotMatch(
        output.replaceAll(fullRedraw, ''),
        /\x1b\[3J|\x1b\[\?1049h|\x1b\]8;;[^\x07]/,
      );
    },
  };
}

test('plain attach sends only terminal input with redirected stdout', async (t) => {
  const { env, fake, ok, idle, messages } = home(t);
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  assert.equal(ok(['attach', id], 'piped\n'), '');
  await idle(id);
  assert.deepEqual(messages(id), []);

  const screen = tty(t, env, id, true);
  const output = join(env.HOME, 'out');
  screen.type('typed\r');
  await until(() => existsSync(output) && readFileSync(output, 'utf8') === '> typed\ntyped\n');
  screen.type('\x04');
  await screen.done();
  await idle(id);
});

for (const [scheme, background, foreground, high, low] of [
  ['dark', '#101010', '#f0f0f0', 40, 20],
  ['light', '#f0f0f0', '#101010', 236, 216],
] as const) {
  test(`PTY applies a late ${scheme} palette to existing blocks without changing the draft`, async (t) => {
    const { env, fake, ok, path, messages, idle } = home(t);
    fake();
    const id = ok(['new', '--model', 'faux/faux-1']).trim();
    appendFileSync(
      path(id, 'events.jsonl'),
      lines(
        { type: 'user', text: 'question' },
        { type: 'user', text: '[worker 123 stop] report' },
        end('x'),
        { ...end('y'), isError: true },
        { type: 'error', message: 'oops' },
        { type: 'text_delta', delta: '`inline`' },
      ),
    );
    const screen = tty(t, { ...env, PI_TRUE_COLOR: '1' }, id);
    await until(() => screen.text().includes('inline'));
    const fallback = screen.text();
    assert.ok(plain(fallback).includes(' > question'));
    assert.match(fallback, /\x1b\]11;\?\x07/);
    assert.match(fallback, /\x1b\]4;15;\?\x07/);
    assert.match(fallback, /\x1b\[38;5;2m.*sample done/);
    assert.match(fallback, /\x1b\[38;5;1m.*Error:/);
    assert.match(fallback, /\x1b\[38;5;3minline/);
    assert.doesNotMatch(fallback, /\x1b\[48;|\x1b\[38;2;/);

    screen.type('draft');
    await until(() => screen.text().includes('draft'));
    const before = screen.text().length;
    const palette = ['#000000', '#d03030', '#30d030', '#d0d030', '#3030d0', '#d030d0'];
    const replies = Array.from(
      { length: 16 },
      (_, i) => `\x1b]4;${i};${palette[i] ?? foreground}\x07`,
    );
    screen.type(
      `\x1b[?1;2c\x1b]10;${foreground}\x07\x1b]11;${background}\x07${replies.join('')}\x1b[?1;2c`,
    );
    await until(() => screen.text().slice(before).includes('inline'));
    const redraw = screen.text().slice(before);
    const tint = (r: number, g: number, b: number) => `\x1b[48;2;${r};${g};${b}m`;
    assert.ok(redraw.includes(`${tint(low, low, high)} question`));
    for (const [text, color] of [
      ['question', tint(low, low, high)],
      ['worker', tint(high, low, high)],
      ['sample done', tint(low, high, low)],
      ['sample failed', tint(high, low, low)],
      ['oops', tint(high, low, low)],
    ])
      assert.ok(
        redraw.split('\n').some((line) => line.includes(text) && line.includes(color)),
        text,
      );
    assert.match(redraw, /\x1b\[38;2;\d+;\d+;\d+minline/);
    assert.doesNotMatch(redraw, /\x1b\[38;5;/);

    screen.type(' intact\r');
    await until(() => messages(id).some((m) => m.role === 'user'));
    await idle(id);
    assert.equal(firstUserText(messages(id)), 'draft intact');
    screen.type('\x04');
    await screen.done();
  });
}

test('PTY streams while editing, expands offscreen details, and detaches without stopping work', async (t) => {
  const { ok, path, env, messages, idle, json } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl');
  appendFileSync(
    log,
    lines(start('x'), end('x'), { type: 'user', text: 'many rows\n'.repeat(15) }),
  );
  appendFileSync(
    path(id, 'messages.jsonl'),
    lines(
      assistant(call('x', { value: 'args' })),
      result('x', '1\n2\n3\n4\n5\nhidden detail', 2500),
    ),
  );
  env.NODE_OPTIONS = `--import=${new URL('./runner-fixture.ts', import.meta.url)}`;
  const screen = tty(t, env, id);
  await until(() => screen.text().includes('Took 2.5s'));
  assert.ok(!screen.text().includes('hidden detail'));
  const before = screen.text().length;
  screen.type('draft\x04\x0f');
  await until(() => screen.text().includes('hidden detail'));
  assert.ok(screen.text().slice(before).includes(fullRedraw));
  appendFileSync(
    log,
    lines({ type: 'text_delta', delta: '**streaming** [link](file:///tmp/demo)' }),
  );
  await until(() => screen.text().includes('\x1b[1mstreaming'));
  screen.type('\nsecond line\r');
  await until(() => messages(id).some((m) => m.role === 'user'));
  await idle(id);
  assert.equal(firstUserText(messages(id)), 'draft\nsecond line');
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  try {
    screen.type('tool\r');
    await until(() => existsSync(join(env.HOME, 'tool-ready')) && screen.text().includes('gate'));
    screen.type('\x04');
    await screen.done();
    assert.equal(json(id, 'status').state, 'running');
  } finally {
    rmSync(gate);
  }
  await idle(id);
  assert.ok(!existsSync(join(env.HOME, 'aborted')));
});

test('PTY restores terminal settings on SIGTERM', async (t) => {
  const { ok, env } = home(t);
  const screen = tty(t, env, ok(['new', '--model', 'faux/faux-1']).trim());
  await until(() => screen.text().includes('Ctrl+C detach'));
  process.kill(Number(readFileSync(join(env.HOME, 'pid'), 'utf8')), 'SIGTERM');
  await screen.done();
});

test('PTY restores terminal settings after log errors', async (t) => {
  const { ok, env, path, pending } = home(t);
  withEnv(t, env);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const metaPath = path(id, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  delete meta.model;
  writeFileSync(metaPath, JSON.stringify(meta));
  await assert.rejects(slopq.send(id, 'direct'), /Select a model/);
  assert.deepEqual(pending(id), []);
  assert.ok(!existsSync(path(id, 'lock')));
  assert.ok(!existsSync(path(id, 'runner.log')));
  const screen = tty(t, env, id);
  await until(() => screen.text().includes('Ctrl+C detach'));
  const log = path(id, 'events.jsonl');
  appendFileSync(log, lines({ type: 'text_delta', delta: '**first' }));
  await until(() => screen.text().includes('first'));
  screen.type('no model\r');
  await until(() => screen.text().includes('Select a model'));
  appendFileSync(log, lines({ type: 'text_delta', delta: ' answer**' }));
  await until(() => screen.text().includes('\x1b[1mfirst answer'));
  assert.deepEqual(pending(id), []);
  assert.ok(!existsSync(path(id, 'lock')));
  assert.ok(!existsSync(path(id, 'runner.log')));
  appendFileSync(log, 'not JSON\n');
  await screen.done(1);
});
