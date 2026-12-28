import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters as plain } from 'node:util';

import type { JsonObject } from '@earendil-works/pi-ai';
import { getCapabilities, setCapabilities, Text, visibleWidth } from '@earendil-works/pi-tui';
import { slopq } from '@slopq/cli';

import { parseRecords } from '../../../packages/cli/src/log.ts';
import type { SessionEvent } from '../../../packages/cli/src/session.ts';
import { Panel, Transcript } from '../../../packages/extensions/tui/src/transcript.ts';
import { localHome, until } from '../../support/home.ts';
import {
  assistant,
  call,
  type EventFixture,
  end,
  lines,
  result,
  start,
  usage,
} from '../../support/transcript-fixture.ts';

// Replay intentionally incomplete log records, including legacy assistant_end text.
function replay(transcript: Transcript, ...events: EventFixture[]) {
  for (const event of parseRecords<SessionEvent>(Buffer.from(lines(...events))))
    transcript.event(event);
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

test('panel labels wrap like unstyled text', () => {
  const theme = new Transcript().theme;
  const label = '/1234 5678 9012 /abcdefghijklmnopqrstuvwxyz';
  const body = '\n\noutput words';
  const widths = [1, 4, 5, 8, 12, 20];
  for (const width of widths) {
    const expected = new Text(`${label} ${body}`, 1, 1).render(width).map(plain);
    assert.deepEqual(
      new Panel(theme.report, label, body).render(width).map(plain),
      expected,
      `width ${width}`,
    );
  }

  const worker = `[worker ${'a'.repeat(30)} stop]`;
  const transcript = new Transcript();
  replay(transcript, { type: 'user', text: `${worker} report` });
  transcript.toggle();
  for (const width of widths) {
    const expected = new Text(worker, 1, 1).render(width).map(plain);
    const rows = transcript.render(width).map(plain);
    assert.deepEqual(rows.slice(0, expected.length), expected, `worker width ${width}`);
  }
});

test('user panels keep their prefix when tinted', () => {
  const transcript = new Transcript();
  transcript.theme.apply({
    palette: Array.from({ length: 6 }, () => ({ r: 0, g: 0, b: 0 })),
    background: { r: 0, g: 0, b: 0 },
  });
  const panel = new Panel(transcript.theme.input, '>', 'question');
  for (const width of [1, 4, 8, 20]) {
    assert.deepEqual(
      panel.render(width).map(plain),
      new Text('> question', 1, 1).render(width).map(plain),
      `width ${width}`,
    );
  }
});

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
  function rows() {
    return transcript.render(50).map((line) => plain(line).trim());
  }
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

test('tool arguments omit empty values and expand as labeled lines', () => {
  const transcript = new Transcript();
  const command = 'echo "bash is working" && uname -a && pwd';
  const args: JsonObject[] = [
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
    replay(transcript, end(id));
    transcript.message(assistant(call(id, fields)));
    transcript.message(result(id, ''));
  }
  function rows() {
    return transcript
      .render(160)
      .map((line) => plain(line).slice(1).trimEnd())
      .filter(Boolean);
  }
  assert.deepEqual(rows(), [
    `sample ${command}`,
    'sample',
    'sample 0',
    'sample text two words  flag false  data {"a":[1,2]}  w multi…',
    'sample',
  ]);
  const collapsed = transcript.render(160).join('\n');
  assert.match(collapsed, /\x1b\[1mtext\x1b\[22m two words/);
  assert.match(collapsed, /\x1b\[1mflag\x1b\[22m false/);
  assert.doesNotMatch(collapsed, /\x1b\[1m(?:command|count)\x1b\[22m/);

  transcript.toggle();
  assert.equal(
    rows().join('\n'),
    [
      `sample\n${command}`,
      'sample',
      'sample\n0',
      'sample\ntext two words\nflag false\ndata {"a":[1,2]}\nw multi\nline',
      'sample',
    ].join('\n'),
  );
  const expanded = transcript.render(160).join('\n');
  assert.match(expanded, /\x1b\[1mw\x1b\[22m multi/);
  assert.doesNotMatch(expanded, /\x1b\[1m(?:command|count)\x1b\[22m/);
  const continuation = transcript.render(160).find((line) => plain(line).trim() === 'line');
  assert.ok(continuation && !continuation.includes('\x1b[1m'));
});

test('tool previews sanitize untrusted keys and multiline values', () => {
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
    if (width === 80) assert.equal(text[0], 'sample … key… ⚡ text…  other ok…');
  }
  transcript.toggle();
  for (const width of [80, 16, 4]) {
    const rows = transcript.render(width);
    assert.ok(rows.every((line) => visibleWidth(line) <= width));
    assert.doesNotMatch(rows.join(''), /\x1b\[3J|\u202e|\u2028|\r|\n/);
  }
});

test('incremental replay pairs parallel calls, late results and reused IDs across clear', async (t) => {
  const { ok, path } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl'),
    history = path(id, 'messages.jsonl');
  const transcript = new Transcript();
  function watchInto(target: Transcript) {
    const controller = new AbortController();
    const done = (async () => {
      for await (const update of slopq.watch(id, { signal: controller.signal })) {
        if (update.type === 'event') target.event(update.event);
        else if (update.type === 'message') target.message(update.message);
      }
    })();
    return async () => {
      controller.abort();
      await done;
    };
  }
  function render(target = transcript) {
    return plain(target.render(50).join('\n')).replace(/\s+/g, ' ');
  }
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
  const stop = watchInto(transcript);
  t.after(stop);
  await until(() => /sample .*one.*sample .*two/.test(render()));
  assert.doesNotMatch(render(), /discarded|Took/);
  assert.equal(readFileSync(history, 'utf8'), calls + results.slice(0, 50));
  appendFileSync(history, results.slice(50));
  await until(() => /one.*first Took 1.2s sample .*two.*second Took 0.0s/.test(render()));
  const settled = render();
  await sleep(150);
  assert.equal(render(), settled);
  appendFileSync(log, lines(start('a'), { ...end('a'), isError: true, error: 'failed\x07' }));
  appendFileSync(
    history,
    lines(assistant(call('a', { value: 'three' })), result('a', 'third', 350)),
  );
  await until(() => /sample failed.*three.*third/.test(render()));
  transcript.toggle();
  assert.match(render(), /one.*first.*two.*second.*sample failed.*three.*third/);
  assert.doesNotMatch(transcript.render(50).join(''), /private|\x07|\x1b\[3J/);

  writeFileSync(
    history,
    lines(assistant(call('a', { value: 'after' })), result('a', 'new result', 100)),
  );
  appendFileSync(log, lines({ type: 'clear' }, start('a'), end('a')));
  await until(() => /\[cleared\] sample .*after.*new result/.test(render()));
  assert.doesNotMatch(render(), /first|second|third/);
  const replay = new Transcript();
  const stopReplay = watchInto(replay);
  await until(() => render(replay).includes('new result'));
  await stopReplay();
  replay.toggle();
  assert.deepEqual(replay.render(50), transcript.render(50));
  await stop();
});

test('tool tones distinguish running, finished, failed, interrupted and cleared calls', () => {
  const transcript = new Transcript();
  function namedStart(id: string, toolName: string) {
    return { ...start(id), toolName };
  }
  function namedEnd(id: string, toolName: string) {
    return { ...end(id), toolName };
  }
  replay(
    transcript,
    namedStart('running', 'running'),
    namedStart('finished', 'finished'),
    namedEnd('finished', 'finished'),
    namedStart('failed', 'failed'),
    { ...namedEnd('failed', 'failed'), isError: true, error: 'boom' },
    namedStart('interrupted', 'interrupted'),
    { type: 'interrupt', runId: 'held' },
    { ...namedEnd('interrupted', 'interrupted'), isError: true, error: 'cancelled' },
  );
  function tone(label: string) {
    const line = transcript.render(100).find((line) => plain(line).trim() === label);
    assert.ok(line, label);
    return line.match(/\x1b\[38;5;(\d+)m/)?.[1];
  }
  assert.equal(tone('running …'), '3');
  assert.equal(tone('finished'), '2');
  assert.equal(tone('failed failed'), '1');
  assert.equal(tone('interrupted failed'), '1');

  replay(transcript, { type: 'clear' });
  assert.equal(tone('running'), '2');
  replay(transcript, namedStart('after', 'after-clear'));
  assert.equal(tone('after-clear …'), '3');
  replay(transcript, namedEnd('after', 'after-clear'));
  assert.equal(tone('after-clear'), '2');
});

test('crash errors fail running calls without affecting the next run', async (t) => {
  const { ok, path } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const transcript = new Transcript();
  const beforeCrash: EventFixture[] = [
    { ...start('a'), toolName: 'first' },
    { ...start('b'), toolName: 'second' },
    { type: 'error', message: 'ordinary error' },
  ];
  const crash: EventFixture = {
    type: 'error',
    runId: 'crashed',
    message: 'Previous run crashed',
  };
  const nextRun: EventFixture[] = [
    { type: 'run_start', runId: 'next' },
    { ...start('c'), toolName: 'next' },
  ];
  function tone(name: string) {
    const line = transcript.render(100).find((line) => plain(line).includes(name));
    assert.ok(line, name);
    return line.match(/\x1b\[38;5;(\d+)m/)?.[1];
  }

  replay(transcript, ...beforeCrash);
  assert.deepEqual([tone('first'), tone('second')], ['3', '3']);
  replay(transcript, crash);
  assert.deepEqual([tone('first'), tone('second')], ['1', '1']);
  assert.match(plain(transcript.render(100).join(' ')), /Error: Previous run crashed/);
  replay(transcript, ...nextRun);
  assert.equal(tone('next'), '3');

  writeFileSync(path(id, 'events.jsonl'), lines(...beforeCrash, crash, ...nextRun));
  const replayed = new Transcript();
  for await (const event of slopq.events(id)) replayed.event(event);
  assert.deepEqual(replayed.render(100), transcript.render(100));
});

test('crash errors include running calls whose results arrived first', () => {
  const transcript = new Transcript();
  replay(transcript, start('x'));
  transcript.message(result('x', 'saved'));
  replay(transcript, { type: 'error', runId: 'crash', message: 'crash' });
  const line = transcript.render(80).find((line) => plain(line).includes('sample'));
  assert.ok(line?.includes('\x1b[38;5;1m') && plain(line).includes('sample failed'), line);
});

test('usage replay sums cache tokens, ignores empty responses and resets on clear', () => {
  const transcript = new Transcript();
  replay(transcript, { type: 'assistant_end', stopReason: 'stop' });
  assert.deepEqual(transcript.usageStats, { context: undefined, cache: undefined, cacheTokens: 0 });

  replay(transcript, {
    type: 'assistant_end',
    stopReason: 'stop',
    contextWindow: 200000,
    usage: usage(100, 20, 0, 0),
  });
  assert.deepEqual(transcript.usageStats, {
    context: { tokens: 120, window: 200000 },
    cache: undefined,
    cacheTokens: 0,
  });
  replay(transcript, { type: 'clear' });

  replay(transcript, {
    type: 'assistant_end',
    stopReason: 'stop',
    contextWindow: 200000,
    usage: usage(0, 10000, 0, 50000),
  });
  assert.deepEqual(transcript.usageStats, {
    context: { tokens: 60000, window: 200000 },
    cache: 0,
    cacheTokens: 0,
  });

  replay(transcript, {
    type: 'assistant_end',
    stopReason: 'stop',
    contextWindow: 200000,
    usage: usage(1000, 24000, 99000, 0),
  });
  assert.deepEqual(transcript.usageStats, {
    context: { tokens: 124000, window: 200000 },
    cache: 0.66,
    cacheTokens: 99000,
  });

  const before = transcript.usageStats;
  replay(
    transcript,
    {
      type: 'assistant_end',
      stopReason: 'error',
      contextWindow: 200000,
      usage: usage(0, 500, 0, 0),
    },
    {
      type: 'assistant_end',
      stopReason: 'aborted',
      contextWindow: 200000,
      usage: usage(0, 0, 0, 0),
    },
  );
  assert.deepEqual(transcript.usageStats, before);

  replay(transcript, { type: 'clear' });
  assert.deepEqual(transcript.usageStats, { context: undefined, cache: undefined, cacheTokens: 0 });
  replay(transcript, { type: 'assistant_end', stopReason: 'stop' });
  assert.deepEqual(transcript.usageStats, { context: undefined, cache: undefined, cacheTokens: 0 });
});

test('notice blocks update in place with pending, report and failure tones', () => {
  function lineWith(transcript: Transcript, text: string) {
    const line = transcript.render(100).find((line) => plain(line).includes(text));
    assert.ok(line, text);
    return line;
  }
  function tone(line: string) {
    return line.match(/\x1b\[38;5;(\d+)m/)?.[1];
  }
  const running: EventFixture = {
    type: 'notice',
    title: 'Compaction',
    text: '~240k tokens',
    state: 'running',
  };

  const completed = new Transcript();
  replay(completed, running);
  assert.equal(tone(lineWith(completed, 'Compaction')), '3');
  assert.equal(plain(lineWith(completed, 'Compaction')).trim(), 'Compaction … ~240k tokens');
  replay(completed, {
    type: 'notice',
    title: 'Compaction',
    text: '~240k to ~40k tokens',
    state: 'done',
  });
  const doneRows = completed.render(100).map(plain);
  assert.equal(doneRows.filter((line) => line.includes('Compaction')).length, 1);
  assert.equal(tone(lineWith(completed, 'Compaction')), '5');
  assert.equal(plain(lineWith(completed, 'Compaction')).trim(), 'Compaction ~240k to ~40k tokens');
  assert.doesNotMatch(doneRows.join('\n'), /~240k tokens/);

  const reason = 'Model returned an empty compaction summary ' + 'boom '.repeat(20);
  const failed = new Transcript();
  replay(failed, running);
  replay(failed, {
    type: 'notice',
    title: 'Compaction',
    text: reason,
    state: 'failed',
  });
  assert.equal(failed.render(100).filter((line) => plain(line).includes('Compaction')).length, 1);
  assert.equal(tone(lineWith(failed, 'Compaction')), '1');
  assert.match(plain(lineWith(failed, 'Compaction')).trim(), /^Compaction failed .*…$/);
  assert.ok(!plain(failed.render(100).join('\n')).includes(reason.trim()));
  failed.toggle();
  assert.ok(plain(failed.render(100).join(' ')).replaceAll(/\s+/g, ' ').includes(reason.trim()));

  const standalone = new Transcript();
  replay(
    standalone,
    { type: 'notice', title: 'Solo done', text: 'first', state: 'done' },
    { type: 'notice', title: 'Solo two', text: 'second', state: 'failed' },
  );
  assert.equal(tone(lineWith(standalone, 'Solo done')), '5');
  assert.equal(tone(lineWith(standalone, 'Solo two')), '1');
  assert.equal(plain(lineWith(standalone, 'Solo done')).trim(), 'Solo done first');
  assert.equal(plain(lineWith(standalone, 'Solo two')).trim(), 'Solo two failed second');
});

test('interrupt, errors, clear and run start settle a running notice as failed', () => {
  const settleEvents: EventFixture[] = [
    { type: 'interrupt', runId: 'run' },
    { type: 'error', message: 'boom' },
    { type: 'assistant_end', stopReason: 'error' },
    { type: 'assistant_end', stopReason: 'aborted' },
    { type: 'clear' },
    { type: 'run_start', runId: 'next' },
  ];
  for (const settle of settleEvents) {
    const transcript = new Transcript();
    replay(
      transcript,
      { type: 'notice', title: 'Compaction', text: '~240k tokens', state: 'running' },
      settle,
    );
    const line = transcript.render(100).find((row) => plain(row).includes('Compaction'));
    assert.ok(line, settle.type);
    assert.equal(line.match(/\x1b\[38;5;(\d+)m/)?.[1], '1', settle.type);
    assert.match(plain(line), /Compaction failed/, settle.type);
    assert.doesNotMatch(plain(line), /…/, settle.type);
  }
});

test('a notice between text deltas keeps one streamed answer block', () => {
  const transcript = new Transcript();
  replay(
    transcript,
    { type: 'text_delta', delta: 'first ' },
    { type: 'notice', title: 'Compaction', text: '~240k tokens', state: 'running' },
    { type: 'text_delta', delta: 'second' },
  );
  assert.equal(transcript.children.length, 4);
  const output = plain(transcript.render(100).join('\n'));
  assert.match(output, /first second/);
  assert.match(output, /Compaction …/);
});

test('notice titles and text are sanitized', () => {
  const transcript = new Transcript();
  replay(transcript, {
    type: 'notice',
    title: 'Comp\x1b]52;c;secret\x07action\u202e',
    text: '~240k\x1b[3J tokens\u202e\x07',
    state: 'running',
  });
  const output = transcript.render(100).join('\n');
  assert.doesNotMatch(output, /secret|\x1b\]|\x1b\[3J|\u202e|\x07/);
  assert.match(plain(output), /Compaction …/);
  assert.match(plain(output), /~240k tokens/);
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
