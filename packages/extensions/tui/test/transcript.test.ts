import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { stripVTControlCharacters as plain } from 'node:util';

import { getCapabilities, setCapabilities, visibleWidth } from '@earendil-works/pi-tui';
import { slopq } from '@slopq/cli';

import { localHome, until } from '../../../../test/support/home.ts';
import { readEvents } from '../../../../test/support/logs.ts';
import { lines, type EventFixture, usage } from '../../../../test/support/transcript-fixture.ts';
import { parseRecords } from '../../../cli/src/log.ts';
import type { Sender, SessionEvent, SessionMessage } from '../../../cli/src/session.ts';
import { Transcript } from '../src/transcript.ts';

function updateMessage(value: unknown) {
  return { type: 'message' as const, message: value as any };
}

function replay(transcript: Transcript, ...items: (EventFixture | Partial<SessionMessage>)[]) {
  for (const item of items) {
    if ('role' in item) transcript.apply(updateMessage(item));
    else
      for (const event of parseRecords<SessionEvent>(Buffer.from(lines(item))))
        transcript.apply({ type: 'event', event });
  }
}

function live(transcript: Transcript, id: string, text: string) {
  transcript.apply({ type: 'live', blocks: [{ id, text }] });
}

function answer(transcript: Transcript, id: string, text: string) {
  replay(transcript, { type: 'text_start', id });
  live(transcript, id, text);
}

let nextUser = 1;

function user(text: string, sender?: Sender): (EventFixture | Partial<SessionMessage>)[] {
  const requestId = `request-${nextUser++}`;
  return [
    { type: 'user', requestId },
    { role: 'user', requestId, content: [{ type: 'text', text }], timestamp: 0, sender },
  ];
}

function send(transcript: Transcript, message: Record<string, unknown>) {
  transcript.apply(updateMessage(message));
}

function rows(transcript: Transcript, width = 100) {
  return transcript.render(width).map(plain);
}

function output(transcript: Transcript, width = 100) {
  return transcript.render(width).join('\n');
}

function lineWith(transcript: Transcript, text: string, width = 100) {
  const line = transcript.render(width).find((item) => plain(item).includes(text));
  assert.ok(
    line,
    `missing line with ${JSON.stringify(text)} in:\n${rows(transcript, width).join('\n')}`,
  );
  return line;
}

function tone(line: string) {
  return line.match(/\x1b\[38;5;(\d+)m/)?.[1];
}

test('theme names the five color categories', () => {
  const theme = new Transcript().theme;
  for (const [tone, index] of [
    [theme.input, 4],
    [theme.report, 5],
    [theme.pending, 3],
    [theme.success, 2],
    [theme.failure, 1],
  ] as const)
    assert.ok(tone.fg('x').startsWith(`\x1b[38;5;${index}m`));
});

test('background tints use 0.2 in truecolor and 256-color fallback', async (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  const transcript = new Transcript();
  const palette = Array.from({ length: 6 }, () => ({ r: 0, g: 0, b: 0 }));
  palette[4] = { r: 124, g: 175, b: 194 };
  palette[5] = { r: 186, g: 139, b: 175 };
  transcript.theme.apply({ palette, background: { r: 24, g: 24, b: 24 } });
  for (const [trueColor, blue, magenta] of [
    [false, '\x1b[48;5;23m', '\x1b[48;5;236m'],
    [true, '\x1b[48;2;44;54;58m', '\x1b[48;2;56;47;54m'],
  ] as const) {
    setCapabilities({ ...capabilities, trueColor });
    assert.equal(transcript.theme.input.bg('x'), `${blue}x\x1b[49m`);
    assert.equal(transcript.theme.report.bg('x'), `${magenta}x\x1b[49m`);
  }
});

test('messages have a bold lowercase sender above a tinted block with empty tinted edges', () => {
  const transcript = new Transcript();
  transcript.theme.apply({
    palette: Array.from({ length: 6 }, () => ({ r: 0, g: 0, b: 0 })),
    background: { r: 0, g: 0, b: 0 },
  });
  replay(transcript, ...user('hello\nworld'));
  const raw = transcript.render(40);
  const text = raw.map(plain);
  assert.equal(text[0], ' '.repeat(40));
  assert.match(text[1], /^ you\s+$/);
  assert.match(raw[1], /\x1b\[48;[25];/);
  assert.match(raw[1], /\x1b\[1myou\x1b\[22m/);
  assert.match(text[2], /^ hello\s+$/);
  assert.match(text[3], /^ world\s+$/);
  assert.equal(text[4], ' '.repeat(40));
  assert.ok(raw.every((line) => visibleWidth(line) <= 40));
});

test('senders show their session agent name while pasted prefixes stay user text', () => {
  const transcript = new Transcript((id) =>
    id === 'worker-1' ? 'reviewer' : id === 'parent-1' ? 'orchestrator' : undefined,
  );
  replay(
    transcript,
    ...user('[worker 1234-5678 stop] pasted'),
    ...user('report', { id: 'worker-1', reason: 'stop' }),
    ...user('instruction', { id: 'parent-1' }),
  );
  const raw = transcript.render(100);
  const text = raw.map(plain);
  assert.ok(text.some((line) => line.trim() === 'you'));
  assert.ok(text.some((line) => line.trim() === 'reviewer'));
  assert.ok(text.some((line) => line.trim() === 'orchestrator'));
  assert.ok(text.some((line) => line.includes('[worker 1234-5678 stop] pasted')));
  assert.ok(text.some((line) => line.includes('instruction')));
  assert.ok(tone(lineWith(transcript, 'reviewer')) === '5');
  assert.ok(tone(lineWith(transcript, 'you')) === '4');
  assert.match(lineWith(transcript, 'reviewer'), /\x1b\[1mreviewer\x1b\[22m/);
  assert.doesNotMatch(output(transcript), /^ *> /m);
});

test('sender messages render Markdown in their tone while typed messages keep literal stars', () => {
  const transcript = new Transcript((id) =>
    id === 'parent-1' ? 'orchestrator' : id === 'worker-1' ? 'reviewer' : undefined,
  );
  const palette = Array.from({ length: 6 }, () => ({ r: 0, g: 0, b: 0 }));
  palette[4] = { r: 124, g: 175, b: 194 };
  palette[5] = { r: 186, g: 139, b: 175 };
  transcript.theme.apply({ palette, background: { r: 24, g: 24, b: 24 } });
  function background(value: string) {
    return /^\x1b\[48;[0-9;]+m/.exec(value)![0];
  }
  const inputBg = background(transcript.theme.input.bg('x'));
  const reportBg = background(transcript.theme.report.bg('x'));
  assert.notEqual(inputBg, reportBg);
  replay(
    transcript,
    ...user('**stars** parent', { id: 'parent-1' }),
    ...user('**stars** report', { id: 'worker-1', reason: 'stop' }),
    ...user('**stars**'),
  );
  const parent = lineWith(transcript, 'stars parent');
  assert.ok(parent.includes('\x1b[1mstars\x1b[22m'));
  assert.ok(parent.includes(inputBg));
  const report = lineWith(transcript, 'stars report');
  assert.ok(report.includes('\x1b[1mstars\x1b[22m'));
  assert.ok(report.includes(reportBg));
  const typed = lineWith(transcript, '**stars**');
  assert.ok(typed.includes('**stars**'));
  assert.ok(typed.includes(inputBg));
});

test('streamed Markdown, ANSI labels and errors are safe at narrow widths', () => {
  const transcript = new Transcript();
  replay(transcript, ...user('⚡ question\x1b]52;c;secret\x07'), {
    type: 'text_start',
    id: 'm1:0',
  });
  live(transcript, 'm1:0', '**first');
  assert.match(plain(output(transcript, 55)), /first/);
  live(transcript, 'm1:0', '**first answer** [link](file:///tmp/demo)\x1b[3J\u202e');
  replay(
    transcript,
    { type: 'assistant_end', text: 'private' },
    ...user('1\n2\n3\n4\n5\nlast line', { id: '1234-5678', reason: 'stop' }),
  );
  const raw = output(transcript, 55);
  assert.match(raw, /\x1b\[1mfirst answer/);
  assert.doesNotMatch(raw, /secret|private|\x1b\]|\x1b\[3J|\u202e/);
  assert.match(plain(output(transcript, 55)), /last line/);
  transcript.toggle();
  for (const width of [4, 9, 21, 40]) {
    assert.ok(
      transcript.render(width).every((line) => visibleWidth(line) <= width),
      `width ${width}`,
    );
  }
});

test('spacing is one empty line between items and none between two closed rows', () => {
  const transcript = new Transcript();
  answer(transcript, 'm1:0', 'first\n\nsecond\n\n');
  replay(transcript, { type: 'tool_execution_end', toolCallId: 'x', toolName: 'sample' });
  send(transcript, {
    role: 'toolResult',
    toolCallId: 'x',
    content: [{ type: 'text', text: 'ok' }],
    durationMs: 1,
  });
  replay(transcript, { type: 'tool_execution_end', toolCallId: 'y', toolName: 'other' });
  answer(transcript, 'm2:0', 'last');
  const text = rows(transcript, 50);
  const trimmed = text.map((line) => line.trim());
  const first = trimmed.indexOf('first');
  const second = trimmed.indexOf('second');
  const sample = trimmed.findIndex((line) => line.includes('✓ sample'));
  const other = trimmed.findIndex((line) => line.includes('✓ other'));
  const last = trimmed.indexOf('last');
  assert.ok(first >= 0 && second > first && sample > second && other > sample && last > other);
  assert.equal(trimmed.slice(first, second).filter((line) => line === '').length, 1);
  assert.equal(trimmed.slice(second, sample).filter((line) => line === '').length, 1);
  assert.equal(trimmed.slice(sample + 1, other).filter((line) => line === '').length, 0);
  assert.equal(trimmed.slice(other, last).filter((line) => line === '').length, 1);
  transcript.toggle();
  assert.match(plain(output(transcript, 50)), /output/);
});

test('rows put the icon in column one, text in column three, the time before the arrow', () => {
  const transcript = new Transcript();
  replay(
    transcript,
    { type: 'tool_execution_end', toolCallId: 'a', toolName: 'BashTool' },
    { type: 'notice', title: 'Compaction', text: 'smaller', state: 'done' },
  );
  transcript.apply({ type: 'queued', prompts: [{ id: 'q', text: 'later' }] });
  transcript.apply({
    type: 'event',
    event: { seq: 1, type: 'thinking_start', id: 'm1:0', time: 1000 },
  });
  transcript.apply({ type: 'live', blocks: [{ id: 'm1:0', text: 'hmm' }] });
  transcript.apply({
    type: 'event',
    event: { seq: 2, type: 'thinking_end', id: 'm1:0', time: 1200 },
  });
  send(transcript, {
    role: 'toolResult',
    toolCallId: 'a',
    content: [{ type: 'text', text: 'ok' }],
    durationMs: 12,
  });
  const raw = transcript.render(80);
  const text = raw.map(plain);
  const tool = raw.find((line) => plain(line).includes('BashTool'))!;
  assert.equal(plain(tool).indexOf('✓'), 1);
  assert.equal(plain(tool).indexOf('BashTool'), 3);
  assert.match(plain(tool), /12ms ▸$/);
  assert.equal(visibleWidth(plain(tool)), 79);
  assert.ok(tool.includes('\x1b[38;5;2m'));
  const notice = raw.find((line) => plain(line).includes('compaction'))!;
  assert.equal(plain(notice).indexOf('i'), 1);
  assert.equal(plain(notice).indexOf('compaction'), 3);
  assert.match(notice, /\x1b\[38;5;5mi\x1b\[39m/);
  assert.match(notice, /\x1b\[38;5;5m\x1b\[1mcompaction\x1b\[22m\x1b\[39m/);
  const thinking = raw.find((line) => plain(line).includes('thinking'))!;
  assert.equal(plain(thinking).indexOf('✻'), 1);
  assert.match(plain(thinking), /✻ thinking hmm\s+200ms ▸$/);
  assert.match(thinking, /\x1b\[2m✻\x1b\[22m/);
  assert.match(thinking, /\x1b\[2m\x1b\[1mthinking\x1b\[22m\x1b\[22m/);
  assert.ok(!thinking.includes('\x1b[38;5;5m'));
  const queued = raw.find((line) => plain(line).includes('you') && plain(line).includes('○'))!;
  assert.equal(plain(queued).indexOf('you'), 3);
  assert.doesNotMatch(plain(queued), /[◐◓◑◒]|\d+(?:ms|\.\ds)/);
  assert.ok(text.some((line) => line.includes('later')));
  transcript.toggle();
  assert.match(plain(output(transcript, 80)), / │ hmm/);
});

test('a toolcall row renders arguments and an elapsed timer before execution starts', () => {
  const transcript = new Transcript();
  replay(transcript, ...user('go'));
  transcript.apply({
    type: 'event',
    event: {
      seq: 1,
      type: 'toolcall_start',
      id: 'm1:0',
      toolCallId: 't1',
      toolName: 'bash',
      time: Date.now(),
    },
  });
  transcript.apply({
    type: 'live',
    blocks: [{ id: 'm1:0', name: 'bash', arguments: { command: 'echo hi' } }],
  });
  const tool = lineWith(transcript, 'bash', 80);
  assert.match(plain(tool), /[◐◓◑◒] bash echo hi/);
  assert.match(plain(tool), /\d+(?:ms|\.\ds)/);
  transcript.toggle();
  assert.match(plain(output(transcript, 80)), / │ echo hi/);
});

test('tool arguments omit empty values and open without an arguments heading', () => {
  const transcript = new Transcript();
  transcript.theme.apply({
    palette: Array.from({ length: 6 }, () => ({ r: 128, g: 128, b: 128 })),
    background: { r: 0, g: 0, b: 0 },
    foreground: { r: 255, g: 255, b: 255 },
  });
  const command = 'echo "bash is working" && uname -a && pwd';
  const args: Record<string, unknown>[] = [
    { command, empty: '', whitespace: ' ', nil: null, list: [], object: {} },
    {},
    { count: 0, nil: null },
    {
      text: 'two words',
      flag: false,
      n: null,
      data: { a: [1, 2] },
      w: 'multi\nline',
      empty: '',
      list: [],
      object: {},
    },
    { empty: '', whitespace: '\t', nil: null, list: [], object: {} },
  ];
  for (const [index, fields] of args.entries()) {
    const id = String(index);
    replay(transcript, { type: 'tool_execution_end', toolCallId: id, toolName: 'sample' });
    send(transcript, {
      role: 'assistant',
      content: [{ type: 'toolCall', id, name: 'sample', arguments: fields }],
    });
    send(transcript, {
      role: 'toolResult',
      toolCallId: id,
      content: [{ type: 'text', text: '' }],
    });
  }
  const closed = rows(transcript, 160)
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(closed.some((line) => line.includes('sample') && line.includes(command)));
  assert.ok(closed.filter((line) => line.includes('sample')).length === 5);
  assert.ok(!closed.some((line) => line.includes('arguments')));
  transcript.toggle();
  const open = rows(transcript, 160).map((line) => line.trimEnd());
  assert.ok(!open.some((line) => line.trim() === 'arguments'));
  assert.ok(open.some((line) => line === ` │ ${command}`));
  assert.ok(open.some((line) => line === ' │ 0'));
  assert.ok(open.some((line) => line === ' │ text  two words'));
  assert.ok(open.some((line) => line === ' │ flag  false'));
  assert.ok(open.some((line) => line === ' │ data'));
  assert.ok(open.some((line) => line === ' │ w'));
  assert.ok(open.some((line) => line === ' │ multi'));
  assert.ok(open.some((line) => line === ' │ line'));
  const openRaw = output(transcript, 160);
  assert.ok(openRaw.includes(`\x1b[1mtext\x1b[22m`));
  assert.ok(openRaw.includes(transcript.theme.quiet('two words')));
  assert.doesNotMatch(openRaw, /\x1b\[2m/);
});

test('row bodies handle none, one and several arguments, output headings and failed red output', () => {
  const transcript = new Transcript();
  transcript.theme.apply({
    palette: Array.from({ length: 6 }, () => ({ r: 128, g: 128, b: 128 })),
    background: { r: 0, g: 0, b: 0 },
    foreground: { r: 255, g: 255, b: 255 },
  });
  function add(id: string, args: Record<string, unknown>, result: string, failed = false) {
    send(transcript, {
      role: 'assistant',
      content: [{ type: 'toolCall', id, name: 'sample', arguments: args }],
    });
    send(transcript, {
      role: 'toolResult',
      toolCallId: id,
      content: [{ type: 'text', text: result }],
      ...(failed ? { isError: true } : {}),
    });
  }
  add('none', {}, 'only output');
  add('one', { command: 'ls --help' }, 'help text');
  add(
    'many',
    {
      id: 'w-1',
      note: 'short',
      path: 'packages/extensions/tui/src/transcript.ts',
      task: 'first\nsecond',
    },
    'done',
  );
  add('failed', { command: 'false' }, 'boom', true);
  transcript.toggle();
  const lines = rows(transcript, 80).map((line) => line.trimEnd());
  // No arguments: output heading directly under the title, with no empty pipe line.
  const onlyOutput = lines.findIndex((line) => line === ' │ only output');
  assert.ok(onlyOutput > 0);
  assert.equal(lines[onlyOutput - 1], ' │ output');
  assert.ok(lines[onlyOutput - 2].includes('✓ sample'));
  assert.ok(!lines.slice(0, onlyOutput).some((line) => line.trim() === '│'));
  // One argument: no name, value directly under the title, output heading directly after it.
  const oneValue = lines.findIndex((line) => line === ' │ ls --help');
  assert.ok(oneValue > 0);
  assert.ok(lines[oneValue - 1].includes('✓ sample'));
  assert.equal(lines[oneValue + 1], ' │ output');
  assert.equal(lines[oneValue + 2], ' │ help text');
  assert.ok(!lines.some((line) => line.includes('command')));
  // Several arguments: one-line values align; multi-line and too-long values drop below names.
  const idLine = lines.find((line) => line.includes('w-1'))!;
  const noteLine = lines.find((line) => line.includes('short'))!;
  const pathLine = lines.find((line) =>
    line.includes('packages/extensions/tui/src/transcript.ts'),
  )!;
  assert.equal(idLine.indexOf('w-1'), 9);
  assert.equal(noteLine.indexOf('short'), 9);
  assert.equal(pathLine.indexOf('packages/extensions/tui/src/transcript.ts'), 9);
  const taskKey = lines.findIndex((line) => line === ' │ task');
  assert.ok(taskKey >= 0);
  assert.equal(lines[taskKey + 1], ' │ first');
  assert.equal(lines[taskKey + 2], ' │ second');
  // Narrow width drops a one-line value that no longer fits beside its name.
  const narrow = rows(transcript, 40).map((line) => line.trimEnd());
  const narrowPath = narrow.findIndex((line) => line === ' │ path');
  assert.ok(narrowPath > 0);
  assert.match(narrow[narrowPath + 1]!, /^ │ packages\/extensions\/tui\/src\/transcri/);
  assert.ok(!narrow.some((line) => line.includes(' │ path  packages')));
  const raw = transcript.render(80);
  assert.ok(raw.some((line) => line.includes(transcript.theme.failure.fg('boom'))));
  const boom = lines.findIndex((line) => line.includes('boom'));
  assert.equal(lines[boom - 1], ' │ output');
});

test('turn names start each agent turn without repeating, and skip commands and queued rows', () => {
  const transcript = new Transcript(undefined, 'Orchestrator');
  answer(transcript, 'm1:0', 'start');
  replay(transcript, { type: 'tool_execution_end', toolCallId: 't', toolName: 'sample' });
  replay(transcript, ...user('question'));
  answer(transcript, 'm2:0', 'answer two');
  replay(transcript, ...user('worker report', { id: 'w', reason: 'stop' }));
  answer(transcript, 'm3:0', 'after worker');
  replay(transcript, { type: 'cancel' });
  answer(transcript, 'm4:0', 'after divider');
  const text = rows(transcript, 60).map((line) => line.trimEnd());
  const names = text
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.trim() === 'orchestrator');
  assert.equal(names.length, 4);
  assert.equal(text[0], ' orchestrator');
  assert.equal(text[1], ' start');
  for (const { index } of names.slice(1)) {
    assert.equal(text[index - 1], '');
    assert.match(text[index + 1]!, /^ (answer two|after worker|after divider|\[cancelled\])/);
  }
  assert.equal(text.filter((line) => line.trim() === 'orchestrator').length, 4);
  const queued = new Transcript(undefined, 'Orchestrator');
  queued.apply({ type: 'queued', prompts: [{ id: 'q', text: 'later' }] });
  assert.doesNotMatch(plain(output(queued, 60)), /orchestrator/);
  const commands = new Transcript(undefined, 'Orchestrator');
  commands.commandPending('/new --cwd ~/Work');
  const commandText = plain(output(commands, 60));
  assert.match(commandText, /[◐◓◑◒] \/new --cwd ~\/Work/);
  assert.doesNotMatch(commandText, /^ orchestrator$/m);
});

test('messages, answers and dividers start in column one while rows keep columns one and three', () => {
  const transcript = new Transcript();
  transcript.theme.apply({
    palette: Array.from({ length: 6 }, () => ({ r: 0, g: 0, b: 0 })),
    background: { r: 0, g: 0, b: 0 },
  });
  replay(transcript, ...user('hello'), { type: 'text_start', id: 'm1:0' });
  live(transcript, 'm1:0', 'answer text');
  const raw = transcript.render(60);
  const text = raw.map(plain);
  const you = text.find((line) => line.trim() === 'you')!;
  assert.equal(you.indexOf('you'), 1);
  const hello = text.find((line) => line.trim() === 'hello')!;
  assert.equal(hello.indexOf('hello'), 1);
  const answer = text.find((line) => line.includes('answer text'))!;
  assert.equal(answer.indexOf('answer text'), 1);
  assert.ok(!raw.find((line) => plain(line).includes('answer text'))!.includes('\x1b[48;'));
  live(transcript, 'm1:0', 'answer text more');
  const streamed = rows(transcript, 60);
  assert.equal(streamed[0], text[0]);
  assert.ok(streamed.some((line) => line.includes('answer text more')));
  replay(
    transcript,
    { type: 'tool_execution_end', toolCallId: 'a', toolName: 'sample' },
    { type: 'cancel' },
  );
  send(transcript, {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'a', name: 'sample', arguments: { command: 'ls' } }],
  });
  send(transcript, {
    role: 'toolResult',
    toolCallId: 'a',
    content: [{ type: 'text', text: 'ok' }],
  });
  const after = rows(transcript, 60);
  const divider = after.find((line) => line.includes('[cancelled]'))!;
  assert.equal(divider.indexOf('[cancelled]'), 1);
  const tool = after.find((line) => line.includes('✓ sample'))!;
  assert.equal(tool.indexOf('✓'), 1);
  assert.equal(tool.indexOf('sample'), 3);
  transcript.toggle();
  const open = rows(transcript, 60).map((line) => line.trimEnd());
  const body = open.find((line) => line.includes('ls'))!;
  assert.equal(body.indexOf('ls'), 3);
  assert.equal(open[open.indexOf(body) + 1]?.trim(), '│ output');
  assert.ok(rows(transcript, 60).every((line) => visibleWidth(line) <= 60));
});

test('theme mixes one quiet shade from terminal colors and invalidates cached views', () => {
  const transcript = new Transcript();
  assert.equal(transcript.theme.quiet('x'), '\x1b[2mx\x1b[22m');
  answer(transcript, 'm1:0', 'answer');
  replay(transcript, ...user('hello'));
  replay(transcript, { type: 'cancel' });
  assert.ok(output(transcript, 40).includes('\x1b[2m'));
  transcript.theme.apply({
    palette: Array.from({ length: 6 }, () => ({ r: 128, g: 128, b: 128 })),
    background: { r: 0, g: 0, b: 0 },
    foreground: { r: 255, g: 255, b: 255 },
  });
  transcript.invalidate();
  const raw = output(transcript, 40);
  assert.doesNotMatch(raw, /\x1b\[2m/);
  assert.ok(raw.includes(transcript.theme.quiet('[cancelled]')));
  assert.ok(transcript.theme.quiet('x').startsWith('\x1b[38;'));
});

test('parallel tools, late results and reused IDs across clear keep separate rows', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { ok, path } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl'),
    history = path(id, 'messages.jsonl');
  const transcript = new Transcript();
  function watchInto(target: Transcript) {
    const controller = new AbortController();
    const done = (async () => {
      for await (const update of slopq.logs(id, { watch: true, signal: controller.signal }))
        target.apply(update);
    })();
    return async () => {
      controller.abort();
      await done;
    };
  }
  function render(target = transcript) {
    return plain(target.render(50).join('\n')).replace(/\s+/g, ' ');
  }
  appendFileSync(log, lines(startEvent('a'), startEvent('b'), endEvent('b'), endEvent('a')));
  const calls = lines(
    {
      role: 'assistant',
      stopReason: 'aborted',
      content: [{ type: 'toolCall', id: 'a', name: 'sample', arguments: { value: 'discarded' } }],
    },
    {
      role: 'assistant',
      stopReason: 'error',
      content: [{ type: 'toolCall', id: 'b', name: 'sample', arguments: { value: 'discarded' } }],
    },
    {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [
        { type: 'toolCall', id: 'a', name: 'sample', arguments: { value: 'one' } },
        { type: 'toolCall', id: 'b', name: 'sample', arguments: { value: 'two' } },
      ],
    },
  );
  const results = lines(toolResult('a', 'first\x1b[3J', 1230), toolResult('b', 'second', 0));
  writeFileSync(history, calls + results.slice(0, 50));
  const stop = watchInto(transcript);
  t.after(stop);
  await until(() => /sample one.*sample two/.test(render()));
  assert.doesNotMatch(render(), /discarded/);
  assert.equal(readFileSync(history, 'utf8'), calls + results.slice(0, 50));
  appendFileSync(history, results.slice(50));
  await until(() => /1\.2s/.test(render()) && /1ms/.test(render()));
  const settled = render();
  t.mock.timers.tick(1000);
  assert.equal(render(), settled);
  assert.doesNotMatch(settled, /discarded|Took|private|\x07|\x1b\[3J/);
  transcript.toggle();
  const open = render();
  assert.match(open, /✓ sample 1\.2s ▾ │ one │ output │ first/);
  assert.match(open, /✓ sample 1ms ▾ │ two │ output │ second/);

  appendFileSync(
    log,
    lines(
      { ...startEvent('a'), toolName: 'sample' },
      { ...endEvent('a'), toolName: 'sample', isError: true, error: 'failed\x07' },
    ),
  );
  appendFileSync(
    history,
    lines(
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'a', name: 'sample', arguments: { value: 'three' } }],
      },
      toolResult('a', 'third', 350),
    ),
  );
  await until(() =>
    transcript.state.items.some(
      (item) =>
        item.kind === 'row' &&
        item.status === 'failed' &&
        item.body?.args?.some((part) => part.text.includes('three')),
    ),
  );
  const failed = render();
  assert.match(failed, /✗ sample/);
  assert.match(failed, /three/);
  assert.match(failed, /third/);
  assert.doesNotMatch(transcript.render(50).join(''), /private|\x07|\x1b\[3J/);

  writeFileSync(
    history,
    lines(
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'a', name: 'sample', arguments: { value: 'after' } }],
      },
      toolResult('a', 'new result', 100),
    ),
  );
  appendFileSync(log, lines({ type: 'clear' }, startEvent('a'), endEvent('a')));
  await until(() =>
    transcript.state.items.some(
      (item) =>
        item.kind === 'row' &&
        item.name === 'sample' &&
        item.body?.output === 'new result' &&
        item.body?.args?.some((part) => part.text === 'after'),
    ),
  );
  const cleared = render();
  assert.match(cleared, /\[cleared\]/);
  assert.equal(
    transcript.state.items.filter((item) => item.kind === 'divider').at(-1)?.text,
    '[cleared]',
  );
  const rowsAfterClear = transcript.state.items.filter((item) => item.kind === 'row');
  assert.ok(rowsAfterClear.length >= 3);
  assert.notEqual(rowsAfterClear.at(-1)?.id, rowsAfterClear[0]?.id);
  await stop();
});

function startEvent(id: string) {
  return { type: 'tool_execution_start' as const, toolCallId: id, toolName: 'sample' };
}

function endEvent(id: string) {
  return { type: 'tool_execution_end' as const, toolCallId: id, toolName: 'sample' };
}

function toolResult(toolCallId: string, text: string, durationMs?: number) {
  return {
    role: 'toolResult' as const,
    toolCallId,
    content: [{ type: 'text' as const, text }],
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

test('row tones and icons distinguish running, finished, failed, cancelled and cleared calls', () => {
  const transcript = new Transcript();
  function namedStart(id: string, toolName: string) {
    return { ...startEvent(id), toolName };
  }
  function namedEnd(id: string, toolName: string) {
    return { ...endEvent(id), toolName };
  }
  replay(
    transcript,
    namedStart('running', 'running'),
    namedStart('finished', 'finished'),
    namedEnd('finished', 'finished'),
    namedStart('failed', 'failed'),
    { ...namedEnd('failed', 'failed'), isError: true, error: 'boom' },
    namedStart('cancelled', 'cancelled'),
    { type: 'cancel', runId: 'held' },
    { ...namedEnd('cancelled', 'cancelled'), isError: true, error: 'cancelled' },
  );
  assert.equal(tone(lineWith(transcript, 'running')), '3');
  assert.match(plain(lineWith(transcript, 'running')), /[◐◓◑◒]/);
  assert.equal(tone(lineWith(transcript, 'finished')), '2');
  assert.match(plain(lineWith(transcript, 'finished')), /✓/);
  assert.equal(tone(lineWith(transcript, 'failed')), '1');
  assert.match(plain(lineWith(transcript, 'failed')), /✗/);
  assert.match(plain(output(transcript)).replace(/\s+/g, ' '), /\[cancelled\]/);

  replay(transcript, { type: 'clear' });
  assert.equal(tone(lineWith(transcript, 'running')), '2');
  replay(transcript, namedStart('after', 'after-clear'));
  assert.equal(tone(lineWith(transcript, 'after-clear')), '3');
  replay(transcript, namedEnd('after', 'after-clear'));
  assert.equal(tone(lineWith(transcript, 'after-clear')), '2');
});

test('killed-run errors fail running calls and show an error row with the name error', async (t) => {
  const { ok, path } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const transcript = new Transcript();
  const beforeKill: EventFixture[] = [
    { ...startEvent('a'), toolName: 'first' },
    { ...startEvent('b'), toolName: 'second' },
    { type: 'error', message: 'ordinary error' },
  ];
  const killed: EventFixture = {
    type: 'error',
    runId: 'killed',
    message: 'Previous run was killed',
  };
  const nextRun: EventFixture[] = [
    { type: 'run_start', runId: 'next' },
    { ...startEvent('c'), toolName: 'next' },
  ];
  replay(transcript, ...beforeKill);
  assert.deepEqual(
    [tone(lineWith(transcript, 'first')), tone(lineWith(transcript, 'second'))],
    ['3', '3'],
  );
  replay(transcript, killed);
  assert.deepEqual(
    [tone(lineWith(transcript, 'first')), tone(lineWith(transcript, 'second'))],
    ['1', '1'],
  );
  const errorLine = plain(lineWith(transcript, 'error'));
  assert.match(errorLine, /✗ error/);
  assert.match(plain(output(transcript)).replace(/\s+/g, ' '), /Previous run was killed/);
  replay(transcript, ...nextRun);
  assert.equal(tone(lineWith(transcript, 'next')), '3');

  writeFileSync(path(id, 'events.jsonl'), lines(...beforeKill, killed, ...nextRun));
  const replayed = new Transcript();
  for (const event of await readEvents(slopq, id)) replayed.apply({ type: 'event', event });
  assert.deepEqual(replayed.render(100), transcript.render(100));
});

test('killed-run errors keep a tool whose result was already saved', () => {
  const transcript = new Transcript();
  replay(transcript, startEvent('x'));
  send(transcript, toolResult('x', 'saved'));
  replay(transcript, { type: 'error', runId: 'kill', message: 'killed' });
  const line = lineWith(transcript, 'sample');
  assert.match(line, /\x1b\[38;5;2m/);
  assert.match(plain(line), /✓ sample/);
  transcript.toggle();
  assert.match(plain(output(transcript)).replace(/\s+/g, ' '), /saved/);
});

test('usage replay maps usageStats and ignores error responses', () => {
  const transcript = new Transcript();
  function assistantEnd(value: any, contextWindow?: number) {
    replay(transcript, {
      type: 'assistant_end',
      stopReason: 'stop',
      ...(value === undefined ? {} : { usage: value }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    });
  }
  assistantEnd(undefined);
  assert.deepEqual(transcript.usageStats, { context: undefined, cache: undefined, cacheTokens: 0 });
  assistantEnd(usage(1000, 24000, 99000, 0), 200000);
  assert.deepEqual(transcript.usageStats, {
    context: { tokens: 124000, window: 200000 },
    cache: 0.99,
    cacheTokens: 99000,
  });
  const before = transcript.usageStats;
  replay(transcript, {
    type: 'assistant_end',
    stopReason: 'error',
    contextWindow: 200000,
    usage: usage(0, 500, 0, 0),
  });
  assert.deepEqual(transcript.usageStats, before);
});

test('old session events without times or ids render without times', () => {
  const transcript = new Transcript();
  replay(
    transcript,
    ...user('old question'),
    { type: 'tool_execution_start', toolCallId: 'old', toolName: 'bash' },
    { type: 'tool_execution_end', toolCallId: 'old', toolName: 'bash' },
  );
  send(transcript, toolResult('old', 'old output'));
  answer(transcript, 'm1:0', 'old answer');
  replay(transcript, { type: 'assistant_end', stopReason: 'stop' });
  const text = plain(output(transcript));
  assert.match(text, /old question/);
  assert.match(text, /bash/);
  assert.match(text, /old answer/);
  assert.doesNotMatch(text, /old output/);
  assert.doesNotMatch(text, /\d+(?:ms|\.\ds)/);
  transcript.toggle();
  assert.match(plain(output(transcript)), /old output/);
});

test('notice rows update in place with spinner, notice and failure icons and open failed rows', () => {
  const running: EventFixture = {
    type: 'notice',
    id: 'compact-1',
    title: 'Compaction',
    text: '~240k tokens',
    state: 'running',
  };
  const completed = new Transcript();
  replay(completed, running);
  assert.equal(tone(lineWith(completed, 'compaction')), '3');
  assert.match(plain(lineWith(completed, 'compaction')), /[◐◓◑◒] compaction ~240k tokens/);
  replay(completed, {
    type: 'notice',
    id: 'compact-1',
    title: 'Compaction',
    text: '~240k to ~40k tokens',
    state: 'done',
  });
  assert.equal(rows(completed).filter((line) => line.includes('compaction')).length, 1);
  assert.equal(tone(lineWith(completed, 'compaction')), '5');
  assert.match(plain(lineWith(completed, 'compaction')), /i compaction ~240k to ~40k tokens/);
  assert.doesNotMatch(plain(output(completed)), /~240k tokens/);

  const reason = 'Model returned an empty compaction summary ' + 'boom '.repeat(20);
  const failed = new Transcript();
  replay(failed, running);
  replay(failed, {
    type: 'notice',
    id: 'compact-1',
    title: 'Compaction',
    text: reason,
    state: 'failed',
  });
  assert.equal(
    rows(failed).filter((line) => /(?:^|\s)[✗◐◓◑◒✓i] compaction\b/.test(line)).length,
    1,
  );
  assert.equal(tone(lineWith(failed, 'compaction')), '1');
  const failedText = plain(output(failed)).replace(/\s+/g, ' ');
  assert.match(failedText, /✗ compaction/);
  assert.match(failedText, /Model returned an empty compaction summary/);
});

test('command rows keep capitals and open with their output', () => {
  const transcript = new Transcript();
  transcript.commandPending('/new --cwd ~/Work');
  let text = plain(output(transcript));
  assert.match(text, /[◐◓◑◒] \/new --cwd ~\/Work/);
  assert.doesNotMatch(text, /~\/work/);
  transcript.commandOutput('/new --cwd ~/Work', 'Created ~/Work/Notes');
  text = plain(output(transcript));
  assert.match(text, /\/new --cwd ~\/Work/);
  assert.match(text, /Created ~\/Work\/Notes/);
  assert.doesNotMatch(text, /~\/work/);
  assert.doesNotMatch(text, /[◐◓◑◒]/);
});

test('queued messages use their sender as the name with a static marker and no time', () => {
  const transcript = new Transcript((id) =>
    id === 'parent-1' ? 'Orchestrator' : id === 'worker-1' ? 'Reviewer' : undefined,
  );
  transcript.apply({
    type: 'queued',
    prompts: [
      { id: 'q1', text: 'from you' },
      { id: 'q2', text: 'from parent', sender: { id: 'parent-1' } },
      { id: 'q3', text: 'from worker', sender: { id: 'worker-1', reason: 'stop' } },
    ],
  });
  const raw = transcript.render(80);
  const text = raw.map(plain);
  for (const [sender, preview] of [
    ['you', 'from you'],
    ['orchestrator', 'from parent'],
    ['reviewer', 'from worker'],
  ] as const) {
    const line = text.find((row) => row.includes(preview))!;
    assert.ok(line, preview);
    assert.equal(line.indexOf(sender), 3, line);
    assert.match(line, /○/);
    assert.doesNotMatch(line, /[◐◓◑◒]|\d+(?:ms|\.\ds)/);
    assert.match(line, /▸$/);
  }
  transcript.toggle();
  const open = plain(output(transcript));
  assert.match(open, / │ from you/);
  assert.match(open, / │ from parent/);
  assert.match(open, / │ from worker/);
});

test('clear and cancel keep ordering and missing tool names use the plain attach defaults', () => {
  const transcript = new Transcript();
  replay(
    transcript,
    { type: 'tool_execution_start' },
    { type: 'tool_execution_end', isError: true },
    { type: 'error' },
  );
  const text = plain(output(transcript)).replace(/\s+/g, ' ');
  assert.match(text, /✗ tool/);
  assert.match(text, /Tool failed/);
  assert.match(text, /✗ error/);
  assert.match(text, /Unknown error/);
});

test('narrow terminals keep rows within width, keep the time readable and cut wide characters cleanly', () => {
  const transcript = new Transcript();
  const wide = '日本語のプレビューと终端界面' + 'x'.repeat(80);
  replay(
    transcript,
    ...user(wide),
    { type: 'tool_execution_end', toolCallId: 'w', toolName: 'bash' },
    { type: 'text_start', id: 'm1:0' },
  );
  live(transcript, 'm1:0', wide);
  send(transcript, {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'w', name: 'bash', arguments: { text: wide } }],
  });
  send(transcript, {
    role: 'toolResult',
    toolCallId: 'w',
    content: [{ type: 'text', text: wide }],
    durationMs: 1200,
  });
  for (const width of [4, 9, 20, 40, 80]) {
    const linesRaw = transcript.render(width);
    assert.ok(
      linesRaw.every((line) => visibleWidth(line) <= width),
      `width ${width}`,
    );
  }
  for (const width of [8, 10, 20, 40]) {
    const line = rows(transcript, width).find((item) => item.includes('1.2s'));
    assert.ok(line, `time at width ${width}`);
    assert.match(line, /1\.2s/, `time at width ${width}: ${line}`);
    assert.ok(visibleWidth(line) <= width - 1, `right margin at width ${width}`);
  }
  assert.match(plain(lineWith(transcript, 'bash', 20)), /…/);
  const initial = transcript.render(80);
  const narrow = transcript.render(40);
  assert.notDeepEqual(initial, narrow);
  transcript.render(80);
  assert.deepEqual(transcript.render(80), initial);
});

test('collapsed rows fill wide terminals and keep one ellipsis, the time and the arrow', () => {
  const transcript = new Transcript();
  const command = `echo ${'x'.repeat(700)}`;
  replay(transcript, { type: 'tool_execution_end', toolCallId: 'call', toolName: 'bash' });
  send(transcript, {
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 'call',
        name: 'bash',
        arguments: { description: 'Run the long command', command },
      },
    ],
  });
  send(transcript, {
    role: 'toolResult',
    toolCallId: 'call',
    content: [{ type: 'text', text: 'ok' }],
    durationMs: 1200,
  });
  const narrow = plain(lineWith(transcript, 'bash', 80));
  const wide = plain(lineWith(transcript, 'bash', 250));
  for (const line of [narrow, wide]) {
    assert.ok(visibleWidth(line) <= 250);
    assert.match(line, /1\.2s\s+▸$/);
    assert.equal(line.match(/…/g)?.length, 1);
    assert.doesNotMatch(line, /……/);
  }
  assert.ok(visibleWidth(narrow) <= 80);
  assert.ok(wide.includes(`x`.repeat(200)));
  assert.ok(!narrow.includes(`x`.repeat(70)));
});

test('Ctrl+O opens all rows, opens failed rows by default and closes all when all are open', () => {
  const transcript = new Transcript();
  replay(
    transcript,
    { type: 'tool_execution_start', toolCallId: 'ok', toolName: 'done' },
    { type: 'tool_execution_end', toolCallId: 'ok', toolName: 'done' },
    { type: 'tool_execution_start', toolCallId: 'bad', toolName: 'bad' },
    {
      type: 'tool_execution_end',
      toolCallId: 'bad',
      toolName: 'bad',
      isError: true,
      error: 'boom',
    },
    ...user('go'),
  );
  send(transcript, toolResult('ok', 'ok output'));
  let raw = transcript.render(80);
  assert.equal(raw.filter((line) => plain(line).includes('▾')).length, 1);
  assert.match(plain(lineWith(transcript, 'bad')), /▾/);
  assert.match(plain(lineWith(transcript, 'done')), /▸/);
  assert.doesNotMatch(plain(output(transcript)), /ok output/);
  transcript.toggle();
  raw = transcript.render(80);
  assert.equal(raw.filter((line) => plain(line).includes('▾')).length, 2);
  assert.match(plain(output(transcript)), /ok output/);
  assert.match(plain(output(transcript)), /boom/);
  transcript.toggle();
  raw = transcript.render(80);
  assert.equal(raw.filter((line) => plain(line).includes('▾')).length, 0);
  assert.doesNotMatch(plain(output(transcript)), /ok output|boom/);
});

test('the timer runs only while an unfinished row is visible and one empty line separates open rows', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const transcript = new Transcript();
  let changes = 0;
  transcript.onChange = () => changes++;
  t.after(() => transcript.stop());
  const now = Date.now();
  replay(transcript, {
    type: 'tool_execution_start',
    toolCallId: 't',
    toolName: 'bash',
    time: now - 1000,
  } as EventFixture);
  let linesRaw = transcript.render(80);
  transcript.setViewport(linesRaw.length, 24);
  t.mock.timers.tick(160);
  assert.ok(changes > 0);
  const first = plain(linesRaw.find((line) => line.includes('bash'))!);
  assert.match(first, /[◐◓◑◒]/);
  assert.match(first, /\d+(?:ms|\.\ds)/);
  transcript.setViewport(linesRaw.length + 100, 24);
  const settled = changes;
  t.mock.timers.tick(220);
  assert.equal(changes, settled);
  transcript.setViewport(linesRaw.length, 24);
  t.mock.timers.tick(160);
  assert.ok(changes > settled);
  replay(transcript, {
    type: 'tool_execution_end',
    toolCallId: 't',
    toolName: 'bash',
    time: Date.now(),
  } as EventFixture);
  linesRaw = transcript.render(80);
  transcript.setViewport(linesRaw.length, 24);
  const stopped = changes;
  t.mock.timers.tick(450);
  assert.equal(changes, stopped);
  assert.match(plain(linesRaw.find((line) => line.includes('bash'))!), /✓/);
});

test('a running row above the screen is not ticked and updates once when it finishes', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const transcript = new Transcript();
  let changes = 0;
  transcript.onChange = () => changes++;
  t.after(() => transcript.stop());
  replay(transcript, {
    type: 'tool_execution_start',
    toolCallId: 'above',
    toolName: 'bash',
    time: 1000,
  } as EventFixture);
  for (let i = 0; i < 20; i++)
    replay(transcript, {
      type: 'tool_execution_end',
      toolCallId: `row-${i}`,
      toolName: 'done',
      time: 2000,
    } as EventFixture);
  function linesAt() {
    return transcript.render(80);
  }
  const before = linesAt();
  assert.match(plain(before[0]!), /[◐◓◑◒] bash/);
  transcript.setViewport(before.length, 5);
  t.mock.timers.tick(250);
  assert.equal(changes, 0);
  assert.deepEqual(linesAt(), before);
  replay(transcript, {
    type: 'tool_execution_end',
    toolCallId: 'above',
    toolName: 'bash',
    time: 2500,
  } as EventFixture);
  const after = linesAt();
  assert.match(plain(after[0]!), /✓ bash/);
  assert.match(plain(after[0]!), /1\.5s/);
  transcript.setViewport(after.length, 5);
  t.mock.timers.tick(250);
  assert.equal(changes, 0);
  assert.deepEqual(linesAt(), after);
});

test('a queued row in an error session does not start the timer', async (t) => {
  const setInterval = t.mock.method(globalThis, 'setInterval');
  const transcript = new Transcript();
  t.after(() => transcript.stop());
  transcript.apply({ type: 'state', state: 'error' });
  transcript.apply({ type: 'queued', prompts: [{ id: 'q', text: 'waiting' }] });
  const lines = transcript.render(80);
  assert.match(plain(lines.find((line) => line.includes('waiting'))!), /○ you/);
  transcript.setViewport(lines.length, 24);
  assert.equal(setInterval.mock.callCount(), 0);
});

test('all session text is sanitized before it reaches the terminal', () => {
  const transcript = new Transcript((id) =>
    id === 'w' ? 'evil\x1b]52;c;secret\x07agent' : undefined,
  );
  const unsafe = 'text\x1b[3J\x1b]52;c;secret\x07\u202e\u2028\r\nsecond';
  replay(
    transcript,
    ...user(unsafe, { id: 'w', reason: 'stop' }),
    { type: 'tool_execution_start', toolCallId: 't', toolName: `\x1b[3Jtool${unsafe}` },
    {
      type: 'notice',
      id: 'n',
      title: `\x1b]52;c;secret\x07Notice${unsafe}`,
      text: unsafe,
      state: 'running',
    },
    { type: 'text_start', id: 'm2:0' },
  );
  live(transcript, 'm2:0', `**${unsafe}**`);
  transcript.apply({
    type: 'event',
    event: { seq: 99, type: 'thinking_start', id: 'm1:0', time: 1 },
  });
  transcript.apply({ type: 'live', blocks: [{ id: 'm1:0', text: unsafe }] });
  send(transcript, {
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 't',
        name: `\x1b[3Jtool${unsafe}`,
        arguments: { [`key${unsafe}`]: unsafe, other: unsafe },
      },
    ],
  });
  send(transcript, {
    role: 'toolResult',
    toolCallId: 't',
    content: [{ type: 'text', text: unsafe }],
  });
  transcript.apply({ type: 'queued', prompts: [{ id: 'q', text: unsafe, sender: { id: 'w' } }] });
  for (const open of [false, true]) {
    if (open) transcript.toggle();
    const raw = transcript.render(60).join('\n');
    assert.doesNotMatch(raw, /secret|\x1b\]|\x1b\[3J|\u202e|\u2028|\x07/);
  }
  const text = plain(transcript.render(60).join('\n'));
  assert.ok(text.includes('second'));
});
