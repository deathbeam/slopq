import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import {
  attached,
  fullRedraw,
  holdReasoning,
  plain,
  tty,
  userTexts,
} from '../../../../test/support/attach-helpers.ts';
import { home, localHome, until } from '../../../../test/support/home.ts';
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

test('PTY command output replaces, survives model output, clears, and shows pending and errors', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages, idle, extension } = h;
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
       api.registerCommand('output', (command, ctx) => {
         command.option('--value <value>').action(options => ctx.print('note-' + options.value));
       });
       api.registerCommand('empty', command => command.action(() => {
         setImmediate(() => writeFileSync(process.env.HOME + '/empty-done', ''));
       }));
       api.registerCommand('fast', (command, ctx) => {
         command.action(() => ctx.print('fast-output'));
       });
       api.registerCommand('slow', (command, ctx) => {
         command.action(async () => {
           await wait();
           ctx.print('slow-output');
         });
       });
       api.registerCommand('slowfail', (command, ctx) => {
         command.action(async () => {
           await wait();
           ctx.print('printed-before-failure');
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
  await screen.shows('/output --value First\r', 'note-First');
  await screen.resize(10, 71);
  assert.ok(screen.rawFrame().includes('\x1b[38;5;5m\x1b[1m/output --value First\x1b[22m'));
  await screen.shows('/output --value second\r', 'note-second');
  await screen.resize(10, 70);
  assert.match(screen.frame(), /note-second/);
  assert.doesNotMatch(screen.frame(), /note-First|\/output --value First/);

  ok(['send', id, 'outside']);
  await idle(id);
  await until(() => screen.frame().includes('outside'));
  assert.match(screen.frame(), /note-second/);

  screen.type('/empty\r');
  await until(() => existsSync(join(env.HOME, 'empty-done')));
  await screen.ready();
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /note-second|\/output --value second|\/empty/);

  await screen.shows('/output --value third\r', 'note-third');
  screen.type('plain message\r');
  await until(() => userTexts(messages(id)).includes('plain message'));
  await idle(id);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /note-third|\/output --value Third/);

  const fast = await screen.shows('/fast\r', 'fast-output');
  assert.doesNotMatch(fast, /… \/fast/);

  writeFileSync(gate, '');
  const slow = await screen.shows('/slow\r', /[◐◓◑◒] \/slow/);
  assert.doesNotMatch(slow, /slow-output/);
  await screen.after(() => rmSync(gate), 'slow-output');
  await screen.resize(10, 71);
  assert.match(screen.frame(), /slow-output/);
  assert.doesNotMatch(screen.frame(), /[◐◓◑◒] \/slow/);

  writeFileSync(gate, '');
  await screen.shows('/slowfail\r', /[◐◓◑◒] \/slowfail/);
  const failed = await screen.after(() => rmSync(gate), 'slow-failure');
  assert.match(failed, /printed-before-failure/);
  await screen.resize(10, 70);
  assert.match(screen.frame(), /✗ error/);
  assert.match(screen.frame().replace(/\s+/g, ' '), /printed-before-failure.*slow-failure/);
  assert.doesNotMatch(screen.frame(), /[◐◓◑◒] \/slowfail/);

  writeFileSync(gate, '');
  await screen.shows('/quiet\r', /[◐◓◑◒] \/quiet/);
  rmSync(gate);
  await until(() => existsSync(done));
  await screen.ready();
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /[◐◓◑◒] \/quiet|\/quiet/);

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

test('PTY command output rerenders after the terminal shrinks', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  const wrapped = `resize-${'x'.repeat(150)}-end`;
  extension(
    'output.mjs',
    `export default api => {
       api.registerCommand('wrap', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(wrapped)})));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/wrap\r', 'resize-');
  await screen.resize(4, 20);
  assert.ok(screen.frame().replace(/[│\s]/g, '').includes(wrapped));
  assert.doesNotMatch(screen.frame(), /Rendered line|exceeds terminal width/);
  screen.type('\x03');
  await screen.done();
});

test('PTY applies a late palette to existing blocks without changing the draft', async (t) => {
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
  assert.match(fallback, /\x1b\]11;\?\x07/);
  assert.match(fallback, /\x1b\]4;15;\?\x07/);
  assert.ok(hasColoredLine(fallback, 'sample', '\x1b[38;5;2m'));
  assert.match(fallback, /\x1b\[38;5;3minline/);
  assert.doesNotMatch(fallback, /\x1b\[38;2;/);

  screen.type('draft');
  await until(() => screen.text().includes('draft'));
  await screen.resize(40, 100);
  const before = screen.text().length;
  const palette = ['#000000', '#d03030', '#30d030', '#d0d030', '#3030d0', '#d030d0'];
  const replies = Array.from(
    { length: 16 },
    (_, i) => `\x1b]4;${i};${palette[i] ?? '#f0f0f0'}\x07`,
  );
  screen.type(`\x1b[?1;2c\x1b]10;#f0f0f0\x07\x1b]11;#101010\x07${replies.join('')}\x1b[?1;2c`);
  await until(() => /inline[^]*\x1b\[\?2026l/.test(screen.text().slice(before)));
  const redraw = screen.text().slice(before);
  assert.ok(hasColoredLine(redraw, 'question', '\x1b[48;2;22;22;54m'));
  assert.ok(hasColoredLine(redraw, 'worker', '\x1b[48;2;54;22;54m'));
  assert.ok(hasColoredLine(redraw, 'sample', '\x1b[38;2;'));
  assert.match(redraw, /\x1b\[38;2;\d+;\d+;\d+minline/);
  const commandTitle = redraw.split('\n').find((line) => line.includes('/output'));
  assert.ok(commandTitle?.includes('\x1b[38;2;224;144;224m\x1b[1m/output'), commandTitle);
  const reasoning = redraw.split('\n').find((line) => line.includes('pinned-reasoning'));
  assert.ok(reasoning?.includes('\x1b[38;2;200;200;200m'), reasoning);
  assert.doesNotMatch(redraw, /\x1b\[38;5;/);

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

test('PTY restores terminal settings on SIGTERM', async (t) => {
  const { ok, env } = home(t);
  const screen = tty(t, env, ok(['new', '--model', 'faux/faux-1']).trim());
  await until(() => screen.text().includes(' · '));
  process.kill(Number(readFileSync(join(env.HOME, 'pid'), 'utf8')), 'SIGTERM');
  await screen.done();
});
test('PTY restores terminal settings on SIGHUP', async (t) => {
  const { ok, env } = home(t);
  const screen = tty(t, env, ok(['new', '--model', 'faux/faux-1']).trim());
  await until(() => screen.text().includes(' · '));
  process.kill(Number(readFileSync(join(env.HOME, 'pid'), 'utf8')), 'SIGHUP');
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
