import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { visibleWidth } from '@earendil-works/pi-tui';
import { slopq } from '@slopq/cli';

import {
  attached,
  fullRedraw,
  holdReasoning,
  plain,
  tty,
  userTexts,
} from '../../../../test/support/attach-helpers.ts';
import { holdRunnerLock, home, localHome, until } from '../../../../test/support/home.ts';
import {
  assistant,
  call,
  end,
  lines,
  result,
  start,
} from '../../../../test/support/transcript-fixture.ts';
import { writeJsonAtomic } from '../../../cli/src/session.ts';

test('PTY EOF detaches without cancelling an active tool or its runner', async (t) => {
  const { env, ok, json, idle } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const gate = join(env.HOME, 'tool');
  const screen = tty(t, env, id);
  env.NODE_OPTIONS = `--import=${new URL('../../../../test/support/runner-fixture.ts', import.meta.url)}`;
  writeFileSync(gate, '');
  try {
    ok(['send', id, 'tool']);
    await until(
      () => existsSync(join(env.HOME, 'tool-ready')) && plain(screen.text()).includes('gate'),
    );
    screen.type('\x04');
    await screen.done();
    assert.equal(json(id, 'status').state, 'running');
  } finally {
    rmSync(gate);
  }
  await idle(id);
  assert.ok(!existsSync(join(env.HOME, 'aborted')));
  assert.equal(ok(['result', id]), 'result\n');
});

test('PTY command output is replaced, survives model output, and clears when empty', async (t) => {
  const h = home(t);
  const { env, fake, ok, idle } = h;
  fake();
  h.extension(
    'output.mjs',
    `import { writeFileSync } from 'node:fs';
     export default api => {
       api.registerCommand('output', (command, ctx) => {
         command.option('--value <value>').action(options => ctx.print('note-' + options.value));
       });
       api.registerCommand('empty', command => command.action(() => {
         setImmediate(() => writeFileSync(process.env.HOME + '/empty-done', ''));
       }));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/output --value First\r', 'note-First');
  await screen.resize(10, 71);
  const outputRows = screen.frame().split('\n');
  const title = outputRows.findIndex((row) => row.includes('/output --value First'));
  assert.ok(title >= 0);
  assert.match(outputRows[title + 1] ?? '', /note-First/);
  assert.ok(screen.rawFrame().includes('\x1b[38;5;5m\x1b[1m/output --value First\x1b[22m'));
  assert.ok(screen.frame().indexOf('note-First') < screen.frame().indexOf('─'));

  await screen.shows('/output --value second\r', 'note-second');
  await screen.resize(10, 70);
  assert.match(screen.frame(), /note-second/);
  assert.doesNotMatch(screen.frame(), /note-First/);
  assert.doesNotMatch(screen.frame(), /\/output --value First/);

  ok(['send', id, 'outside']);
  await idle(id);
  await screen.resize(10, 71);
  await until(() => screen.frame().includes('outside'));
  assert.match(screen.frame(), /note-second/);
  assert.match(screen.frame(), /outside/);

  screen.type('/empty\r');
  await until(() => existsSync(join(env.HOME, 'empty-done')));
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /note-second/);
  assert.doesNotMatch(screen.frame(), /\/output --value second|\/empty/);
  screen.type('\x03');
  await screen.done();
});

test('PTY shows a pending command while it runs, replaces it, and clears it when empty', async (t) => {
  const h = home(t);
  const { env, fake, ok, extension } = h;
  fake();
  const gate = join(env.HOME, 'command-gate');
  const done = join(env.HOME, 'command-done');
  env.COMMAND_GATE = gate;
  env.COMMAND_DONE = done;
  extension(
    'slow.mjs',
    `import { existsSync, writeFileSync } from 'node:fs';
     export default api => {
       async function wait() {
         while (existsSync(process.env.COMMAND_GATE))
           await new Promise(resolve => setTimeout(resolve, 10));
       }
       api.registerCommand('fast', (command, ctx) => {
         command.action(() => ctx.print('fast-output'));
       });
       api.registerCommand('slow', (command, ctx) => {
         command.action(async () => {
           await wait();
           ctx.print('slow-output');
         });
       });
       api.registerCommand('slowfail', command => {
         command.action(async () => {
           await wait();
           throw new Error('slow-failure');
         });
       });
       api.registerCommand('quiet', command => {
         command.action(async () => {
           await wait();
           writeFileSync(process.env.COMMAND_DONE, '');
         });
       });
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  function text() {
    return plain(screen.text());
  }

  const fast = text().length;
  screen.type('/fast\r');
  await until(() => text().slice(fast).includes('fast-output'));
  assert.doesNotMatch(text().slice(fast), /… \/fast/);

  writeFileSync(gate, '');
  const slow = text().length;
  screen.type('/slow\r');
  await until(() => /[◐◓◑◒] \/slow/.test(text().slice(slow)));
  assert.doesNotMatch(text().slice(slow), /slow-output/);
  rmSync(gate);
  await until(() => text().slice(slow).includes('slow-output'));
  await screen.resize(10, 71);
  assert.match(screen.frame(), /slow-output/);
  assert.doesNotMatch(screen.frame(), /[◐◓◑◒] \/slow/);

  writeFileSync(gate, '');
  const failed = text().length;
  screen.type('/slowfail\r');
  await until(() => /[◐◓◑◒] \/slowfail/.test(text().slice(failed)));
  rmSync(gate);
  await until(() => text().slice(failed).includes('slow-failure'));
  await screen.resize(10, 70);
  assert.match(screen.frame(), /✗ error/);
  assert.match(screen.frame(), /slow-failure/);
  assert.doesNotMatch(screen.frame(), /[◐◓◑◒] \/slowfail/);

  writeFileSync(gate, '');
  const quiet = text().length;
  screen.type('/quiet\r');
  await until(() => /[◐◓◑◒] \/quiet/.test(text().slice(quiet)));
  rmSync(gate);
  await until(() => existsSync(done));
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /[◐◓◑◒] \/quiet|\/quiet/);

  writeFileSync(gate, '');
  const escaped = text().length;
  screen.type('/slow\r');
  await until(() => /[◐◓◑◒] \/slow/.test(text().slice(escaped)));
  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /[◐◓◑◒] \/slow/);
  rmSync(gate);
  const afterEscape = text().length;
  await until(() => text().slice(afterEscape).includes('slow-output'));
  await screen.resize(10, 71);
  assert.match(screen.frame(), /slow-output/);
  assert.doesNotMatch(screen.frame(), /[◐◓◑◒] \/slow/);

  screen.type('\x03');
  await screen.done();
});

test('PTY sending plain, literal slash, and unknown slash prompts clears command output', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages, idle } = h;
  fake();
  h.extension(
    'output.mjs',
    `export default api => api.registerCommand('output', (command, ctx) => {
       command.argument('<value>').action(value => ctx.print('note-' + value));
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  const cases = [
    ['plain message', 'plain message', 'plain'],
    ['//literal', '/literal', 'literal'],
    ['/unknown', '/unknown', 'unknown'],
  ] as const;
  for (const [index, [input, sent, note]] of cases.entries()) {
    await screen.shows(`/output ${note}\r`, `note-${note}`);
    screen.type(`${input}\r`);
    await until(() => userTexts(messages(id)).includes(sent));
    await idle(id);
    await screen.resize(10, index % 2 ? 70 : 71);
    assert.doesNotMatch(screen.frame(), new RegExp(`note-${note}`));
    assert.doesNotMatch(screen.frame(), new RegExp(`/output ${note}`));
  }
  screen.type('\x03');
  await screen.done();
});

test('PTY Esc closes autocomplete before clearing command output', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  extension(
    'output.mjs',
    `export default api => api.registerCommand('output', (command, ctx) => {
       command.action(() => ctx.print('escape-note'));
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/output\r', 'escape-note');
  await screen.shows('/pla', 'plans');
  await screen.pressEscape();
  await screen.resize(10, 71);
  assert.match(screen.frame(), /escape-note/);
  assert.doesNotMatch(screen.frame(), /plans/);

  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /escape-note/);
  assert.doesNotMatch(screen.frame(), /\/output/);
  screen.type('\x03');
  await screen.done();
});

test('PTY command output and thrown errors share a transient error-styled panel', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  extension(
    'failure.mjs',
    `export default api => api.registerCommand('fail', (command, ctx) => {
       command.action(() => {
         ctx.print('printed-before-failure');
         throw new Error('panel boom');
       });
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/fail\r', 'printed-before-failure');
  await screen.resize(10, 71);
  const frame = screen.frame().replace(/\s+/g, ' ');
  assert.match(frame, /printed-before-failure/);
  assert.match(frame, /✗ error.*panel boom/);
  assert.match(screen.rawFrame(), /\x1b\[38;5;1m.*error/);

  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /printed-before-failure|panel boom/);
  screen.type('\x03');
  await screen.done();
});

test('PTY failed sends replace the panel with an error row until cleared', async (t) => {
  const h = localHome(t);
  const { env, ok, path } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const metaPath = path(id, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  delete meta.model;
  writeFileSync(metaPath, JSON.stringify(meta));
  h.extension(
    'output.mjs',
    `export default api => api.registerCommand('output', (command, ctx) => {
       command.action(() => ctx.print('before-failed-send'));
     });`,
  );
  const screen = await attached(t, env, id);
  await screen.shows('/output\r', 'before-failed-send');
  const before = screen.text().length;
  screen.type('cannot send\r');
  await until(() => screen.text().slice(before).includes('Session has no model'));
  await screen.resize(10, 71);
  assert.match(screen.frame(), /Session has no model/);
  assert.doesNotMatch(screen.frame(), /before-failed-send/);

  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /Session has no model/);
  screen.type('\x03');
  await screen.done();
});

test('PTY trailing ANSI text does not add a pinned row', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  const boundary = `${Array.from({ length: 5 }, (_, i) => `boundary-${i + 1}`).join('\n')}\n\x1b[31m`;
  extension(
    'output.mjs',
    `import { writeFileSync } from 'node:fs';
     export default api => {
       api.registerCommand('boundary', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(boundary)})));
       api.registerCommand('ansi-empty', (command, ctx) => command.action(() => {
         ctx.print(' \\n\\x1b[31m');
         setImmediate(() => writeFileSync(process.env.HOME + '/empty-done', ''));
       }));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/boundary\r', 'boundary-5');
  await screen.resize(10, 71);
  for (let i = 1; i <= 5; i++) assert.match(screen.frame(), new RegExp(`boundary-${i}`));
  const pinnedRows = screen.frame().split('\n');
  const editor = pinnedRows.findIndex((row) => row.includes('─'));
  assert.equal(pinnedRows[editor - 1]?.trim(), '');

  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /boundary-[1-5]/);
  assert.equal(
    screen
      .frame()
      .split('\n')
      .findIndex((row) => row.includes('─')),
    0,
  );

  await screen.shows('/boundary\r', 'boundary-5');
  screen.type('/ansi-empty\r');
  await until(() => existsSync(join(env.HOME, 'empty-done')));
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /boundary-[1-5]/);
  assert.equal(
    screen
      .frame()
      .split('\n')
      .findIndex((row) => row.includes('─')),
    0,
  );
  screen.type('\x03');
  await screen.done();
});

test('PTY output taller than the terminal stays pinned and Esc restores the editor', async (t) => {
  const { env, fake, ok, path, extension } = home(t);
  fake();
  const tall = Array.from({ length: 20 }, (_, i) => `tall-${i + 1}`).join('\n');
  extension(
    'output.mjs',
    `export default api => {
       api.registerCommand('tall', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(tall)})));
       api.registerCommand('short', (command, ctx) => command.action(() => ctx.print('short-output')));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl');
  const screen = await attached(t, env, id);
  await screen.shows('/tall\r', 'tall-20');
  await screen.resize(10, 71);
  let rows = screen.frame().trimEnd().split('\n');
  assert.match(screen.frame(), /tall-20/);
  assert.match(rows.at(-2) ?? '', /─/);
  assert.match(rows.at(-1) ?? '', /default · faux\/faux-1/);

  const before = screen.text().length;
  appendFileSync(log, lines({ type: 'text_start', id: 'm1:0' }));
  appendFileSync(
    path(id, 'messages.jsonl'),
    lines({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'text', text: 'streamed-while-pinned' }],
      stopReason: 'stop',
      timestamp: 0,
    }),
  );
  await until(() => screen.text().slice(before).includes('streamed-while-pinned'));
  await screen.resize(10, 72);
  rows = screen.frame().trimEnd().split('\n');
  assert.match(screen.frame(), /tall-20/);
  assert.match(screen.frame(), /streamed-while-pinned/);
  assert.match(rows.at(-2) ?? '', /─/);
  assert.match(rows.at(-1) ?? '', /default · faux\/faux-1/);

  await screen.pressEscape();
  await screen.resize(10, 73);
  rows = screen.frame().trimEnd().split('\n');
  assert.doesNotMatch(screen.frame(), /tall-[\d]+/);
  assert.doesNotMatch(screen.frame(), /\/tall/);
  assert.match(screen.frame(), /streamed-while-pinned/);
  assert.match(rows.at(-2) ?? '', /─/);
  assert.match(rows.at(-1) ?? '', /default · faux\/faux-1/);
  await screen.shows('/short\r', 'short-output');
  screen.type('\x03');
  await screen.done();
});

test('PTY command output and error stay pinned until Esc', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  const five = Array.from({ length: 5 }, (_, i) => `five-${i + 1}`).join('\n');
  extension(
    'output.mjs',
    `export default api => {
       api.registerCommand('five', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(five)})));
       api.registerCommand('error', command => command.action(() => { throw new Error('combined-error'); }));
       api.registerCommand('both', (command, ctx) => command.action(() => {
         ctx.print(${JSON.stringify(five)});
         throw new Error('combined-error');
       }));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);

  await screen.shows('/five\r', 'five-5');
  await screen.pressEscape();
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /five-[1-5]/);

  await screen.shows('/error\r', 'combined-error');
  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /combined-error/);

  await screen.shows('/both\r', 'combined-error');
  await screen.resize(10, 71);
  assert.match(screen.frame(), /five-5/);
  assert.match(screen.frame().replace(/\s+/g, ' '), /combined-error/);
  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /five-5|combined-error/);
  screen.type('\x03');
  await screen.done();
});

test('PTY collapsed tool rows follow the terminal width on resize', async (t) => {
  const h = localHome(t);
  const { env } = h;
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const command = `echo ${'x'.repeat(500)}`;
  appendFileSync(
    h.path(id, 'events.jsonl'),
    lines({ type: 'user', requestId: 'r', text: 'run' }, start('call'), end('call')),
  );
  appendFileSync(
    h.path(id, 'messages.jsonl'),
    lines(
      assistant(call('call', { description: 'Run the long command', command })),
      result('call', 'ok', 1200),
    ),
  );
  const screen = await attached(t, env, id);
  function toolLine() {
    const line = screen
      .frame()
      .split('\n')
      .find((row) => row.includes('sample') && row.includes('1.2s'))
      ?.trimEnd();
    assert.ok(line, screen.frame());
    assert.match(line, /1\.2s\s+▸$/);
    assert.equal(line.match(/…/g)?.length, 1);
    assert.doesNotMatch(line, /……/);
    return line;
  }
  await until(() => screen.frame().includes('Run the long command'));
  assert.ok(!toolLine().includes('x'.repeat(100)));
  await screen.resize(12, 160);
  await until(() => screen.frame().includes('x'.repeat(100)));
  assert.ok(visibleWidth(toolLine()) <= 160);
  screen.type('\x03');
  await screen.done();
});

test('PTY command output rerenders after the terminal shrinks', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  const wrapped = `resize-${'x'.repeat(150)}-end`;
  extension(
    'output.mjs',
    `import { writeFileSync } from 'node:fs';
     export default api => {
       api.registerCommand('wrap', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(wrapped)})));
       api.registerCommand('empty', command => command.action(() => {
         setImmediate(() => writeFileSync(process.env.HOME + '/empty-done', ''));
       }));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/wrap\r', 'resize-');
  await screen.resize(4, 20);
  assert.ok(screen.frame().replace(/[│\s]/g, '').includes(wrapped));
  assert.doesNotMatch(screen.frame(), /Rendered line|exceeds terminal width/);

  screen.type('/empty\r');
  await until(() => existsSync(join(env.HOME, 'empty-done')));
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /resize-/);
  screen.type('\x03');
  await screen.done();
});

for (const [scheme, background, foreground, high, low, reportInk] of [
  ['dark', '#101010', '#f0f0f0', 54, 22, '224;144;224'],
  ['light', '#f0f0f0', '#101010', 234, 202, '112;32;112'],
] as const) {
  test(`PTY applies a late ${scheme} palette to existing blocks without changing the draft`, async (t) => {
    const { env, fake, ok, path, messages, idle, extension } = home(t);
    fake();
    const id = ok(['new', '--model', 'faux/faux-1']).trim();
    extension(
      'output.mjs',
      `export default api => api.registerCommand('output', (command, ctx) => {
         command.action(() => ctx.print('command-output'));
       });`,
    );
    const release = holdReasoning(t, path, id, 'pinned-reasoning');
    writeFileSync(path(id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
    appendFileSync(
      path(id, 'events.jsonl'),
      lines(
        { type: 'user', requestId: 'question' },
        { ...start('running'), toolName: 'running' },
        { type: 'user', requestId: 'report' },
        end('x'),
        { ...end('y'), isError: true },
        { type: 'error', message: 'oops' },
        { type: 'text_start', id: 'm2:0' },
      ),
    );
    appendFileSync(
      path(id, 'messages.jsonl'),
      lines(
        {
          role: 'user',
          requestId: 'question',
          content: [{ type: 'text', text: 'question' }],
          timestamp: 0,
        },
        {
          role: 'user',
          requestId: 'report',
          content: [{ type: 'text', text: 'report' }],
          timestamp: 0,
          sender: { id: '123', reason: 'stop' },
        },
        {
          role: 'assistant',
          id: 'm2',
          content: [{ type: 'text', text: '`inline`' }],
          stopReason: 'stop',
          timestamp: 0,
        },
      ),
    );
    const screen = tty(t, { ...env, PI_TRUE_COLOR: '1' }, id);
    await until(() => screen.text().includes('inline'));
    screen.type('/output\r');
    await until(
      () => screen.text().includes('command-output') && screen.text().includes('pinned-reasoning'),
    );
    const fallback = screen.text();
    function hasColoredLine(output: string, text: string, color: string) {
      return output.split('\n').some((line) => plain(line).includes(text) && line.includes(color));
    }
    assert.ok(plain(fallback).includes('question'));
    assert.ok(plain(fallback).includes('worker'));
    assert.match(fallback, /\x1b\]11;\?\x07/);
    assert.match(fallback, /\x1b\]4;15;\?\x07/);
    assert.ok(hasColoredLine(fallback, 'sample', '\x1b[38;5;2m'));
    assert.ok(hasColoredLine(fallback, 'running', '\x1b[38;5;3m'));
    assert.ok(hasColoredLine(fallback, '✗ sample', '\x1b[38;5;1m'));
    assert.ok(hasColoredLine(fallback, 'queued', '\x1b[38;5;3m'));
    assert.ok(hasColoredLine(fallback, 'error', '\x1b[38;5;1m'));
    assert.match(fallback, /\x1b\[38;5;3minline/);
    assert.doesNotMatch(fallback, /\x1b\[38;2;/);

    screen.type('draft');
    await until(() => screen.text().includes('draft'));
    await screen.resize(40, 100);
    const before = screen.text().length;
    const palette = ['#000000', '#d03030', '#30d030', '#d0d030', '#3030d0', '#d030d0'];
    const replies = Array.from(
      { length: 16 },
      (_, i) => `\x1b]4;${i};${palette[i] ?? foreground}\x07`,
    );
    screen.type(
      `\x1b[?1;2c\x1b]10;${foreground}\x07\x1b]11;${background}\x07${replies.join('')}\x1b[?1;2c`,
    );
    await until(() => /inline[^]*\x1b\[\?2026l/.test(screen.text().slice(before)));
    const redraw = screen.text().slice(before);
    function tint(r: number, g: number, b: number) {
      return `\x1b[48;2;${r};${g};${b}m`;
    }
    assert.ok(hasColoredLine(redraw, 'question', tint(low, low, high)));
    assert.ok(hasColoredLine(redraw, 'worker', tint(high, low, high)));
    assert.ok(plain(redraw).includes('command-output'));
    assert.ok(plain(redraw).includes('oops'));
    for (const [text, color] of [
      ['sample', '\x1b[38;2;'],
      ['running', '\x1b[38;2;'],
      ['✗ sample', '\x1b[38;2;'],
      ['queued', '\x1b[38;2;'],
    ]) {
      const row = redraw.split('\n').find((line) => plain(line).includes(text));
      assert.ok(row?.includes(color), text);
      assert.doesNotMatch(row ?? '', /\x1b\[38;5;/);
    }
    assert.match(redraw, /\x1b\[38;2;\d+;\d+;\d+minline/);
    assert.doesNotMatch(redraw, /\x1b\[38;5;/);
    const commandTitle = redraw.split('\n').find((line) => line.includes('/output'));
    assert.ok(commandTitle?.includes(`\x1b[38;2;${reportInk}m\x1b[1m/output`), commandTitle);
    assert.doesNotMatch(commandTitle ?? '', /\x1b\[48;/);
    const reasoning = redraw.split('\n').find((line) => line.includes('pinned-reasoning'));
    const quiet = scheme === 'dark' ? '200;200;200' : '56;56;56';
    assert.ok(reasoning?.includes(`\x1b[38;2;${quiet}m`), reasoning);
    assert.doesNotMatch(reasoning ?? '', /\x1b\[(?:2|48);/);

    release();
    writeJsonAtomic(path(id), 'status.json', { state: 'idle' });
    rmSync(path(id, 'live.json'));
    rmSync(path(id, 'inbox/queued'));
    appendFileSync(path(id, 'events.jsonl'), lines({ ...end('running'), toolName: 'running' }));
    screen.type(' intact\r');
    await until(() => userTexts(messages(id)).includes('draft intact'));
    await idle(id);
    assert.equal(userTexts(messages(id)).at(-1), 'draft intact');
    screen.type('\x04');
    await screen.done();
  });
}

test('PTY streams while editing, expands offscreen details, and detaches without stopping work', async (t) => {
  const { ok, path, env, messages, idle, json } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl');
  appendFileSync(log, lines(start('x'), end('x'), { type: 'user', requestId: 'many' }));
  appendFileSync(
    path(id, 'messages.jsonl'),
    lines(
      {
        role: 'user',
        requestId: 'many',
        content: [{ type: 'text', text: 'many rows\n'.repeat(15) }],
        timestamp: 0,
      },
      assistant(call('x', { value: 'args' })),
      result('x', '1\n2\n3\n4\n5\nhidden detail', 2500),
    ),
  );
  env.NODE_OPTIONS = `--import=${new URL('../../../../test/support/runner-fixture.ts', import.meta.url)}`;
  const screen = tty(t, env, id);
  await until(() => screen.text().includes('2.5s'));
  assert.ok(!screen.text().includes('hidden detail'));
  const before = screen.text().length;
  screen.type('draft\x04\x0f');
  await until(() => screen.text().includes('hidden detail'));
  assert.ok(screen.text().slice(before).includes(fullRedraw));
  appendFileSync(log, lines({ type: 'text_start', id: 'm2:0' }));
  appendFileSync(
    path(id, 'messages.jsonl'),
    lines({
      role: 'assistant',
      id: 'm2',
      content: [{ type: 'text', text: '**streaming** [link](file:///tmp/demo)' }],
      stopReason: 'stop',
      timestamp: 0,
    }),
  );
  await until(() => screen.text().includes('\x1b[1mstreaming'));
  screen.type('\nsecond line\r');
  await until(() => userTexts(messages(id)).includes('draft\nsecond line'));
  await idle(id);
  assert.equal(userTexts(messages(id)).at(-1), 'draft\nsecond line');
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

test('PTY reasoning wraps without extra styled rows', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const thinking = '1234 5678 9012';
  const release = holdReasoning(t, path, id, thinking);
  const screen = tty(t, env, id);
  await until(() => plain(screen.text()).includes('9012'));
  await screen.resize(10, 20);
  assert.match(plain(screen.frame()), /thinking 123/);
  await screen.resize(10, 4);
  const rows = screen.frame().replaceAll('\r', '').split('\n');
  assert.ok(
    rows.every((row) => visibleWidth(row) <= 4),
    screen.frame(),
  );
  assert.match(plain(screen.frame()), /[◐◓◑◒]/);
  release();
  screen.type('\x03');
  await screen.done();
});

test('PTY shows all live thinking above the editor until the answer starts', async (t) => {
  const h = home(t);
  const { env, ok, path, idle } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `--import=${new URL('../../../../test/support/runner-fixture.ts', import.meta.url).href}`;
  function gate(name: string) {
    return join(env.HOME, name);
  }
  writeFileSync(gate('hold-thinking_end-0'), '');
  writeFileSync(gate('hold-text_start-1'), '');
  ok(['send', id, 'live-lines']);
  await until(() => existsSync(gate('thinking_end-0-ready')));
  await until(() => existsSync(path(id, 'live.json')));

  const screen = tty(t, env, id);
  function text() {
    return plain(screen.text());
  }
  await until(
    () =>
      text().includes('THOUGHT-1.') && text().includes('thinking') && text().includes('running'),
  );
  const raw = screen.text();
  const frame = plain(raw.slice(Math.max(0, raw.lastIndexOf(fullRedraw))));
  const rows = frame.split('\n');
  assert.equal(rows.filter((row) => row.includes('THOUGHT-')).length, 1, frame);
  assert.match(frame, /[✻◐◓◑◒] thinking/);
  const thoughtRow = rows.findIndex((row) => row.includes('THOUGHT-'));
  assert.ok(
    rows.findIndex((row, index) => index > thoughtRow && row.includes('─')) > thoughtRow,
    frame,
  );

  const opened = screen.text().length;
  screen.type('\x0f');
  await until(() => plain(screen.text().slice(opened)).includes('THOUGHT-12.'));
  screen.type('\x0f');

  const before = screen.text().length;
  rmSync(gate('hold-thinking_end-0'));
  await until(() => existsSync(gate('text_start-1-ready')));
  await until(() => plain(screen.text().slice(before)).includes('running'));
  rmSync(gate('hold-text_start-1'));
  await until(() => text().includes('answer'));
  await idle(id);
  assert.doesNotMatch(readFileSync(path(id, 'events.jsonl'), 'utf8'), /THOUGHT-/);
  screen.type('\x03');
  await screen.done();

  writeJsonAtomic(path(id), 'status.json', { state: 'running', runId: 'stale', pid: 999999 });
  writeFileSync(
    path(id, 'live.json'),
    JSON.stringify({ runId: 'stale', blocks: [{ id: 'm1:0', text: 'THOUGHT-STALE' }] }),
  );
  holdRunnerLock(t, path(id, 'lock'));
  const reattached = tty(t, env, id);
  function replay() {
    return plain(reattached.text());
  }
  await until(() => replay().includes('running'));
  assert.ok(!replay().includes('THOUGHT-STALE'), replay());
  reattached.type('\x03');
  await reattached.done();
});

test('PTY restores terminal settings on SIGTERM', async (t) => {
  const { ok, env } = home(t);
  const screen = tty(t, env, ok(['new', '--model', 'faux/faux-1']).trim());
  await until(() => screen.text().includes(' · '));
  process.kill(Number(readFileSync(join(env.HOME, 'pid'), 'utf8')), 'SIGTERM');
  await screen.done();
});

test('PTY restores terminal settings after log errors', async (t) => {
  const { ok, env, path, pending } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const metaPath = path(id, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  delete meta.model;
  writeFileSync(metaPath, JSON.stringify(meta));
  await assert.rejects(slopq.send(id, 'direct'), /Session has no model/);
  assert.deepEqual(pending(id), []);
  assert.ok(!existsSync(path(id, 'lock')));
  assert.ok(!existsSync(path(id, 'runner.log')));
  const screen = tty(t, env, id);
  await until(() => screen.text().includes(' · '));
  const log = path(id, 'events.jsonl');
  appendFileSync(log, lines({ type: 'text_start', id: 'm1:0' }));
  appendFileSync(
    path(id, 'messages.jsonl'),
    lines({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'text', text: '**first' }],
      stopReason: 'stop',
      timestamp: 0,
    }),
  );
  await until(() => screen.text().includes('first'));
  screen.type('no model\r');
  await until(() => screen.text().includes('Session has no model'));
  appendFileSync(
    path(id, 'messages.jsonl'),
    lines({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'text', text: '**first answer**' }],
      stopReason: 'stop',
      timestamp: 0,
    }),
  );
  await until(() => screen.text().includes('\x1b[1mfirst answer'));
  assert.deepEqual(pending(id), []);
  assert.ok(!existsSync(path(id, 'lock')));
  assert.ok(!existsSync(path(id, 'runner.log')));
  appendFileSync(log, 'not JSON\n');
  await screen.done(1);
});
