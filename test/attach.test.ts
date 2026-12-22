import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters as plain } from 'node:util';
import { slopq } from 'slopq';
import type { SessionMessage } from '../src/session.ts';
import { authPath, readAuth } from './auth-fixture.ts';
import { bin, home, localHome, until, writeAgent, writeAgents, writeSkill } from './home.ts';
import { emptyPlan, writePlan } from './plan-fixture.ts';
import { assistant, call, end, lines, result, start } from './transcript-fixture.ts';

const fullRedraw = '\x1b[2J\x1b[H\x1b[3J';

function firstUserText(messages: SessionMessage[]) {
  const block = messages.find((m) => m.role === 'user')?.content[0];
  assert.ok(block && typeof block !== 'string' && block.type === 'text');
  return block.text;
}

function userTexts(messages: SessionMessage[]) {
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => firstUserText([message]));
}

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

async function attached(t: TestContext, env: ReturnType<typeof home>['env'], id: string) {
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  const shows = async (input: string, output: string) => {
    const before = text().length;
    screen.type(input);
    await until(() => text().slice(before).includes(output), 5000);
  };
  await shows('', 'Ctrl+C detach');
  return { ...screen, text, shows };
}

function attachFixture(h: ReturnType<typeof home>) {
  const fixture = new URL('./attach-fixture.ts', import.meta.url).href;
  h.env.NODE_OPTIONS = `${h.env.NODE_OPTIONS ?? ''} --import=${fixture}`.trim();
  h.env.TUI_FETCH_LOG = join(h.env.HOME, 'fetch-log');
  h.env.TUI_FETCH_MODE = join(h.env.HOME, 'fetch-mode');
  h.env.MISTRAL_API_KEY = 'fake-mistral-secret';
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
test('PTY shows all live thinking above the editor until the answer starts', async (t) => {
  const h = home(t);
  const { env, ok, path, idle } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `--import=${new URL('./runner-fixture.ts', import.meta.url).href}`;
  const gate = (name: string) => join(env.HOME, name);
  writeFileSync(gate('hold-thinking_end-0'), '');
  writeFileSync(gate('hold-text_start-1'), '');
  ok(['send', id, 'live-lines']);
  await until(() => existsSync(gate('thinking_end-0-ready')));
  await until(() => existsSync(path(id, 'thinking.json')));

  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('THOUGHT-12.') && text().includes('running'));
  const raw = screen.text();
  const frame = plain(raw.slice(Math.max(0, raw.lastIndexOf(fullRedraw))));
  const rows = frame.split('\n');
  // Twelve lines on a ten-row terminal.
  for (let i = 1; i <= 12; i++) assert.ok(frame.includes(`THOUGHT-${i}.`), frame);
  const last = rows.findIndex((row) => row.includes('THOUGHT-12.'));
  assert.ok(rows.findIndex((row, index) => index > last && row.includes('─')) > last, frame);

  const before = screen.text().length;
  rmSync(gate('hold-thinking_end-0'));
  await until(() => existsSync(gate('text_start-1-ready')));
  await until(() => plain(screen.text().slice(before)).includes('running'));
  const redraw = plain(screen.text().slice(before));
  assert.ok(!redraw.includes('THOUGHT-'), redraw);
  rmSync(gate('hold-text_start-1'));
  await until(() => text().includes('answer'));
  await idle(id);
  assert.doesNotMatch(readFileSync(path(id, 'events.jsonl'), 'utf8'), /THOUGHT-/);
  screen.type('\x03');
  await screen.done();

  writeFileSync(
    path(id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  writeFileSync(
    path(id, 'thinking.json'),
    JSON.stringify({ runId: 'stale', text: 'THOUGHT-STALE' }),
  );
  const reattached = tty(t, env, id);
  const replay = () => plain(reattached.text());
  await until(() => replay().includes('running'));
  assert.ok(!replay().includes('THOUGHT-'), replay());
  reattached.type('\x03');
  await reattached.done();
});

test('PTY restores terminal settings on SIGTERM', async (t) => {
  const { ok, env } = home(t);
  const screen = tty(t, env, ok(['new', '--model', 'faux/faux-1']).trim());
  await until(() => screen.text().includes('Ctrl+C detach'));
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

test('PTY commands reuse CLI operations and preserve literal slash prompts', async (t) => {
  const h = home(t);
  const { env, ok, messages, events, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  ok(['send', id, 'final-answer']);
  await idle(id);
  assert.equal(ok(['attach', other], '/clear\n/login fake --api-key\n'), '');
  assert.deepEqual(messages(other), []);
  assert.deepEqual(events(other), []);
  assert.ok(!existsSync(authPath(env)));

  const fetchMode = join(env.HOME, 'fetch-mode');
  const fetchLog = join(env.HOME, 'fetch-log');
  writeFileSync(fetchMode, 'fail');
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('Ctrl+C detach'));
  let before = text().length;
  screen.type('/models mistral --refresh\r');
  await until(() => text().slice(before).includes('HTTP 401'));
  assert.doesNotMatch(screen.text(), /fake-mistral-secret|401 body echoes/);

  before = text().length;
  writeFileSync(fetchMode, 'ok');
  screen.type('/models mistral --refresh\r');
  await until(() => text().slice(before).includes('mistral/pty-new'));
  assert.equal(readFileSync(fetchLog, 'utf8').trim().split('\n').length, 2);

  before = text().length;
  screen.type('/last\r');
  await until(() => text().slice(before).includes('final-answer'));
  before = text().length;
  screen.type('/ls\r');
  await until(() => {
    const output = text().slice(before);
    return output.includes(id) && output.includes(other);
  });
  before = text().length;
  screen.type('/last one two\r');
  await until(() => text().slice(before).includes('too many arguments'));

  screen.type('/unknown literal\r/constructor\r/toString\rafter\r');
  await until(() => {
    const prompts = userTexts(messages(id));
    return prompts.includes('/unknown literal') && prompts.includes('after');
  });
  screen.type('//ls\r');
  await until(() => userTexts(messages(id)).includes('/ls'));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), [
    'final-answer',
    '/unknown literal',
    '/constructor',
    '/toString',
    'after',
    '/ls',
  ]);
  const saved =
    readFileSync(h.path(id, 'events.jsonl'), 'utf8') +
    readFileSync(h.path(id, 'messages.jsonl'), 'utf8');
  assert.doesNotMatch(
    saved,
    /\/models|\/last one two|too many arguments|HTTP 401|fake-mistral-secret/,
  );

  before = text().length;
  screen.type('\x1b[A');
  await until(() => text().slice(before).includes('//ls'));
  assert.doesNotMatch(text().slice(before), /\/models|\/last/);
  before = text().length;
  screen.type('\x1b[A');
  await until(() => text().slice(before).includes('after'));
  screen.type('\x03');
  await screen.done();
});

test('PTY plan commands survive a broken extension', async (t) => {
  const h = home(t);
  const { env, ok, messages } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  writePlan(env.HOME, emptyPlan);
  h.extension('pty-broken.mjs', `export default () => { throw new Error('pty broken'); };`);
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(
    () =>
      text().includes('Ctrl+C detach') &&
      text().includes('Error:') &&
      text().includes('pty broken'),
  );
  const before = text().length;
  screen.type('/plan ls\r');
  await until(() => text().slice(before).includes('demo Demo plan 0/0'));
  assert.deepEqual(userTexts(messages(id)), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY attach survives subcommand help and argument errors', async (t) => {
  const h = home(t);
  const { env, ok, messages } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('Ctrl+C detach'));
  for (const [input, output] of [
    ['/plan get', "missing required argument 'id'"],
    ['/plan get --help', 'Usage: slopq plan get'],
    ['/plan nope', "unknown command 'nope'"],
  ]) {
    const before = text().length;
    screen.type(`${input}\r`);
    await until(() => text().slice(before).includes(output), 3000);
  }
  await sleep(100);
  assert.deepEqual(userTexts(messages(id)), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY lists project files, completes commands and keeps // literal', async (t) => {
  const h = home(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const cwd = join(env.HOME, 'project');
  mkdirSync(join(cwd, '.agents/skills/tidy'), { recursive: true });
  writeFileSync(join(cwd, 'AGENTS.md'), 'Rules');
  writeFileSync(
    join(cwd, '.agents/skills/tidy/SKILL.md'),
    '---\nname: tidy\ndescription: Tidy up\n---\nTidy.',
  );
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('Ctrl+C detach'));
  const shows = async (input: string, output: string) => {
    const before = text().length;
    screen.type(input);
    await until(() => text().slice(before).includes(output), 3000);
  };
  await shows('/agents\r', 'orchestrator');
  await shows('/skills\r', 'tidy/SKILL.md');
  await shows('/instructions\r', 'project/AGENTS.md');
  await shows('/pla', 'List and read plans');
  await shows('\t', '/plan ');
  await shows('ls\r', 'No plans in');
  await shows('/instr', 'List AGENTS.md files');
  await shows('\r', 'project/AGENTS.md');
  assert.deepEqual(userTexts(messages(id)), []);

  screen.type('//ls');
  await sleep(200);
  screen.type('\r');
  await until(() => userTexts(messages(id)).length === 1);
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['/ls']);
  screen.type('\x03');
  await screen.done();
});

test('PTY rebuilds extension commands and contains callback failures', async (t) => {
  const h = home(t);
  const { env, ok, messages } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  h.extension(
    'state.mjs',
    `export default api => {
       api.registerCommand('state', (command, ctx) => {
         command.option('--value <value>').option('--hold <ms>').action(async options => {
           const value = options.value ?? 'unset';
           const hold = Number(options.hold ?? 0);
           if (hold) await new Promise(resolve => setTimeout(resolve, hold));
           ctx.print('now-' + value);
           if (!hold) setTimeout(() => ctx.print('late-' + value), 100);
         });
       });
       let calls = 0;
       api.registerCommand('explode', (command, ctx) => {
         calls++;
         if (calls === 2) throw new Error('attach callback boom');
         command.action(() => ctx.print('must not run'));
       });
     }`,
  );
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('Ctrl+C detach'));
  let before = text().length;
  screen.type('/state --value first\r');
  await until(() => text().slice(before).includes('now-first'));
  before = text().length;
  screen.type('/state --value second\r');
  await until(() => text().slice(before).includes('now-second'));
  before = text().length;
  screen.type('/state --hold 200\r');
  await until(() => text().slice(before).includes('now-'));
  const isolated = text().slice(before);
  assert.match(isolated, /now-unset/);
  assert.doesNotMatch(isolated, /late-first|late-second|now-second/);
  before = text().length;
  screen.type('/explode\r');
  await sleep(100);
  assert.match(text().slice(before), /attach\s+callback boom/);
  assert.deepEqual(userTexts(messages(id)), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY isolates extension callback failures to the requested command', async (t) => {
  const h = home(t);
  const { env, ok, messages } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  h.extension(
    'a-bad.mjs',
    `export default api => api.registerCommand('bad', (command, ctx) => {
       if (ctx.session?.id) throw new Error('bad attach callback');
       command.action(() => ctx.print('bad action'));
     });`,
  );
  h.extension(
    'z-good.mjs',
    `export default api => api.registerCommand('good', (command, ctx) => {
       command.action(() => ctx.print('good ' + ctx.session?.id));
     });`,
  );
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('Ctrl+C detach'));
  let before = text().length;
  screen.type('/bad\r');
  await until(() => /bad\s+attach\s+callback/.test(text().slice(before)));
  before = text().length;
  screen.type('/ls\r');
  await until(() => text().slice(before).includes(id), 2000);
  assert.match(text().slice(before), /default/);
  before = text().length;
  screen.type('/good\r');
  await until(() => text().slice(before).includes(`good ${id}`), 2000);
  assert.deepEqual(userTexts(messages(id)), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY sends commands that failed CLI installation as literal prompts', async (t) => {
  const h = home(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  h.extension(
    'bad.mjs',
    `export default api => api.registerCommand('bad', () => {
       throw new Error('CLI callback boom');
     });`,
  );
  const screen = tty(t, env, id);
  await until(() => plain(screen.text()).includes('Ctrl+C detach'));
  screen.type('/bad\r');
  await until(() => userTexts(messages(id)).includes('/bad'));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['/bad']);
  screen.type('\x03');
  await screen.done();
});

test('PTY login failures and cancellation are ephemeral and restore the editor', async (t) => {
  const h = home(t);
  const { env, ok, path, messages, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('Ctrl+C detach'));
  screen.type('before\r');
  await idle(id);

  let before = text().length;
  screen.type('/login fake --api-key\r');
  await until(() => text().slice(before).includes('Enter fake API key'));
  screen.type('FAIL-SECRET\r');
  await until(() => text().slice(before).includes('Fake login rejected [redacted]'));
  assert.doesNotMatch(screen.text(), /FAIL-SECRET/);

  before = text().length;
  screen.type('/login fake --api-key\r');
  await until(() => text().slice(before).includes('Enter fake API key'));
  screen.type('SUCCESS-SECRET\r');
  await until(() => text().slice(before).includes('Logged in to fake'));
  assert.deepEqual(readAuth(env), {
    fake: { type: 'api_key', key: 'SUCCESS-SECRET' },
  });
  before = text().length;
  screen.type('/logout fake\r');
  await until(() => text().slice(before).includes('Logged out of fake'));
  assert.deepEqual(readAuth(env), {});

  before = text().length;
  screen.type('/login fake --api-key\r');
  await until(() => text().slice(before).includes('Enter fake API key'));
  screen.type('CANCEL-SECRET');
  await sleep(50);
  screen.type('\x03');
  await until(() => text().slice(before).includes('Login cancelled'));
  await until(() => text().slice(before).includes('Ctrl+C detach'));
  assert.doesNotMatch(screen.text(), /CANCEL-SECRET|SUCCESS-SECRET/);
  assert.deepEqual(readAuth(env), {});

  screen.type('after\r');
  await until(() => userTexts(messages(id)).includes('after'));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['before', 'after']);
  const saved = ['events.jsonl', 'messages.jsonl', 'runner.log']
    .map((name) => (existsSync(path(id, name)) ? readFileSync(path(id, name), 'utf8') : ''))
    .join('\n');
  assert.doesNotMatch(saved, /\/login|\/logout|SECRET|Fake login rejected/);

  before = text().length;
  screen.type('\x1b[A');
  await until(() => text().slice(before).includes('after'));
  before = text().length;
  screen.type('\x1b[A');
  await until(() => text().slice(before).includes('before'));
  assert.doesNotMatch(text().slice(before), /\/login|\/logout|SECRET/);
  assert.doesNotMatch(screen.text(), /\x1b\[3J/);
  screen.type('\x03');
  await screen.done();
});

test('PTY login discards command typeahead without leaking it into the editor', async (t) => {
  const h = home(t);
  const { env, ok, path, messages, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('Ctrl+C detach'));

  const typeahead = 'PTY-FAKE-SECRET';
  const visible = 'VISIBLE-FAKE-SECRET';
  screen.type(`/login fake --api-key\r${typeahead}\r`);
  await until(() => text().includes('Enter fake API key'));
  await sleep(50);
  assert.doesNotMatch(text(), /PTY-FAKE-SECRET|Logged in to fake/);
  assert.ok(!existsSync(authPath(env)));

  const resumed = text().length;
  screen.type(`${visible}\r`);
  await until(() => {
    const output = text().slice(resumed);
    return output.includes('Logged in to fake') && output.includes('Ctrl+C detach');
  });
  assert.deepEqual(readAuth(env), {
    fake: { type: 'api_key', key: visible },
  });
  assert.doesNotMatch(screen.text(), /PTY-FAKE-SECRET|VISIBLE-FAKE-SECRET/);

  screen.type('after\r');
  await until(() => userTexts(messages(id)).length === 1);
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['after']);
  const saved = ['events.jsonl', 'messages.jsonl', 'runner.log']
    .map((name) => (existsSync(path(id, name)) ? readFileSync(path(id, name), 'utf8') : ''))
    .join('\n');
  assert.doesNotMatch(saved, /\/login|PTY-FAKE-SECRET|VISIBLE-FAKE-SECRET/);

  const before = text().length;
  screen.type('\x1b[A');
  await until(() => text().slice(before).includes('after'));
  assert.doesNotMatch(screen.text(), /PTY-FAKE-SECRET|VISIBLE-FAKE-SECRET/);
  screen.type('\x03');
  await screen.done();
});

test('PTY interrupt and clear use the attached session without entering chat', async (t) => {
  const h = home(t);
  const { env, ok, path, messages, events, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `${env.NODE_OPTIONS} --import=${new URL('./runner-fixture.ts', import.meta.url).href}`;
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  const screen = tty(t, env, id);
  const text = () => plain(screen.text());
  await until(() => text().includes('Ctrl+C detach'));
  screen.type('tool\r');
  await until(() => existsSync(join(env.HOME, 'tool-ready')));
  screen.type('/interrupt\r');
  await until(() => existsSync(join(env.HOME, 'aborted')));
  assert.deepEqual(userTexts(messages(id)), ['tool']);
  rmSync(gate);
  await idle(id);

  screen.type('/clear\r');
  await until(() => events(id).some((event) => event.type === 'clear'));
  await idle(id);
  assert.deepEqual(messages(id), []);
  const prompts = events(id).flatMap((event) => (event.type === 'user' ? [event.text] : []));
  assert.deepEqual(prompts, ['tool']);
  assert.doesNotMatch(readFileSync(path(id, 'events.jsonl'), 'utf8'), /\/interrupt|\/clear/);
  screen.type('\x03');
  await screen.done();
});

test('PTY switches sessions while the first keeps working and leaks no listeners', async (t) => {
  const { env, ok, path, messages, idle, json } = home(t);
  env.NODE_OPTIONS = `--import=${new URL('./runner-fixture.ts', import.meta.url)}`;
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/faux-1']).trim();
  appendFileSync(path(second, 'events.jsonl'), lines({ type: 'user', text: 'second log' }));
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  const screen = await attached(t, env, first);
  try {
    screen.type('tool\r');
    await until(() => existsSync(join(env.HOME, 'tool-ready')));
    await screen.shows(`/attach ${first.replace(/^.{8}/, '00000000')}\r`, 'Unknown session');
    await screen.shows(`/attach ${second}\r`, 'second log');
    assert.equal(json(first, 'status').state, 'running');
    await screen.shows('hello\r', ' hello');
    await idle(second);
  } finally {
    rmSync(gate);
  }
  await idle(first);
  assert.ok(!existsSync(join(env.HOME, 'aborted')));
  assert.deepEqual(userTexts(messages(first)), ['tool']);
  assert.deepEqual(userTexts(messages(second)), ['hello']);
  // More switches than Node's default limit of ten listeners per event.
  for (let i = 0; i < 6; i++) {
    await screen.shows(`/attach ${first}\r`, 'Took');
    await screen.shows(`/attach ${second}\r`, 'second log');
  }
  assert.doesNotMatch(screen.text(), /MaxListeners/);
  process.kill(Number(readFileSync(join(env.HOME, 'pid'), 'utf8')), 'SIGTERM');
  await screen.done();
});

test('PTY new inherits the session settings and lets options win', async (t) => {
  const { env, fake, ok, path, json, messages, idle } = home(t);
  fake();
  const cwd = join(env.HOME, 'project');
  const extra = join(env.HOME, 'extra');
  mkdirSync(cwd);
  mkdirSync(extra);
  writeAgent(env.HOME, 'one', '---\nmodel: faux/faux-1:low\n---\nOne.');
  writeAgent(env.HOME, 'two', '---\nmodel: faux/faux-1:medium\n---\nTwo.');
  writeAgent(env.HOME, 'bare', 'Bare.');
  const options = ['--agent', 'one', '--model', 'faux/faux-2:high'];
  const id = ok(['new', ...options, '--cwd', cwd, '--dir', extra]).trim();
  const original = json(id, 'meta');
  const parentId = ok(['new', ...options]).trim();
  writeFileSync(path(id, 'meta.json'), JSON.stringify({ ...original, parentId }));
  const known = new Set([id, parentId]);
  const created = () => {
    const [created] = ok(['ls'])
      .split('\n')
      .map((row) => row.split('\t')[0])
      .filter((id) => id && !known.has(id));
    known.add(created);
    return created;
  };
  const screen = await attached(t, env, id);
  await until(() => screen.text().includes('faux/faux-2:high'));

  await screen.shows('/new\r', 'Ctrl+C detach');
  const copy = created();
  assert.deepEqual(json(copy, 'meta'), original);
  screen.type('hello\r');
  await until(() => messages(copy).some((message) => message.role === 'assistant'));
  await idle(copy);
  assert.deepEqual(messages(id), []);

  await screen.shows('/new --agent bare\r', 'Select a model');
  const beforeOff = screen.text().length;
  await screen.shows('/new --model faux/faux-2\r', 'Ctrl+C detach');
  const offFrame = screen.text().slice(beforeOff);
  assert.ok(offFrame.includes('faux/faux-2'));
  assert.ok(!offFrame.includes('faux/faux-2:off'));
  assert.deepEqual(json(created(), 'meta'), { ...original, thinking: 'off' });
  await screen.shows('/new --agent two\r', 'faux/faux-1:medium');
  const { agent, dirs, cwd: newCwd } = json(created(), 'meta');
  assert.deepEqual({ agent, dirs, newCwd }, { agent: 'two', dirs: [extra], newCwd: cwd });
  // Naming the current agent still selects that agent's own model.
  await screen.shows(`/attach ${id}\r`, 'faux/faux-2:high');
  await screen.shows('/new --agent one\r', 'faux/faux-1:low');

  const beforeHelp = screen.text().length;
  await screen.shows('/new --help\r', '--model <provider/model[:thinking]>');
  assert.doesNotMatch(screen.text().slice(beforeHelp), /--thinking/);
  screen.type('\x03');
  await screen.done();
});

test('PTY rm deletes other sessions and exits when the attached one is gone', async (t) => {
  const { env, fake, ok, path, json } = home(t);
  fake();
  const [other, parent, worker, last] = Array.from({ length: 4 }, () =>
    ok(['new', '--model', 'faux/faux-1']).trim(),
  );
  const meta = { ...json(worker, 'meta'), parentId: parent };
  writeFileSync(path(worker, 'meta.json'), JSON.stringify(meta));
  let screen = await attached(t, env, worker);
  await screen.shows('/rm\r', "missing required argument 'id'");
  screen.type(`/rm ${other}\r`);
  await until(() => !existsSync(path(other)));
  await screen.shows('/ls\r', worker);
  screen.type(`/rm ${parent}\r`);
  await screen.done();
  assert.ok(screen.text().includes(`Session deleted: ${worker}`));
  assert.doesNotMatch(screen.text(), /ENOENT/);
  assert.ok(!existsSync(path(parent)) && !existsSync(path(worker)));

  screen = await attached(t, env, last);
  screen.type(`/rm ${last} ${other}\r`);
  await screen.done();
  assert.ok(screen.text().includes(`Unknown session: ${other}`));
  assert.ok(screen.text().includes(`Session deleted: ${last}`));
});

test('PTY shell-only commands show an error instead of reaching the model', async (t) => {
  const { env, fake, ok, messages, events } = home(t);
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  for (const name of ['send', 'wait', 'events', 'exec', 'run'])
    await screen.shows(`/${name} ${id} text\r`, `/${name} only works in the shell`);
  await sleep(100);
  assert.deepEqual(messages(id), []);
  assert.deepEqual(events(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY completes arguments without changing what Enter runs', async (t) => {
  const h = home(t);
  const { env, ok, path, messages, events, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  ok(['send', other, 'other subject']);
  await idle(other);
  const cleared = (session: string) =>
    events(session).filter((event) => event.type === 'clear').length;
  const screen = await attached(t, env, id);
  const erase = async () => {
    // Escape closes the menu, Ctrl+U clears the line.
    for (const key of ['\x1b', '\x15']) {
      screen.type(key);
      await sleep(50);
    }
  };

  for (const name of ['login', 'logout', 'models']) {
    await screen.shows(`/${name} fak`, 'Fake');
    await screen.shows('\t', `/${name} fake`);
    await erase();
  }
  await screen.shows('/plan ', 'Read a plan overview');
  await erase();
  await screen.shows('/plan l', 'List plans');
  // The argument is complete, so one Enter runs it.
  screen.type('s');
  await sleep(100);
  await screen.shows('\r', 'No plans in');

  // An optional ID stays the attached session until the user types one.
  await screen.shows('/clea', 'Clear model history');
  await screen.shows('\t', '/clear ');
  screen.type('\t');
  await sleep(100);
  screen.type('\r');
  await until(() => cleared(id) === 1);
  await screen.shows('/clear', 'Clear model history');
  screen.type(' ');
  await sleep(100);
  screen.type('\r');
  await until(() => cleared(id) === 2);
  assert.equal(cleared(other), 0);

  await screen.shows('/att', 'Switch to another session');
  await screen.shows('\t', '/attach ');
  await screen.shows('\t', 'other subject');
  await erase();
  for (const name of ['clear', 'interrupt', 'last', 'rm', 'attach']) {
    await screen.shows(`/${name} ${other.slice(0, 8)}`, 'other subject');
    await screen.shows('\t', other);
    if (name !== 'attach') await erase();
  }
  await sleep(100);
  await screen.shows('\r', ' other subject');
  assert.ok(!existsSync(join(env.HOME, 'fetch-log')));
  assert.ok(!existsSync(authPath(env)));
  assert.deepEqual(messages(id), []);

  // An unreadable session must not end attach.
  writeFileSync(path(id, 'meta.json'), 'broken');
  screen.type('/attach 0');
  await sleep(100);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter prefers the fully typed name', async (t) => {
  const { env, fake, ok, extension, messages } = home(t);
  fake();
  extension(
    'names.mjs',
    `export default api => {
       for (const name of ['applepie', 'apple', 'pear', 'peartree', 'runner'])
         api.registerCommand(name, (command, ctx) => {
           command.description('about ' + name + '.').action(() => ctx.print('ran ' + name + '.'));
         });
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  for (const name of ['apple', 'pear']) {
    await screen.shows(`/${name}`, `about ${name}.`);
    await screen.shows('\r', `ran ${name}.`);
  }
  await screen.shows('/appl', 'about applepie.');
  await screen.shows('\r', 'ran applepie.');
  screen.type('/run');
  await sleep(100);
  await screen.shows('\r', '/run only works in the shell');
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter keeps input that is newer than the open menu', async (t) => {
  const { env, fake, ok, messages, events } = home(t);
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/r', 'Delete sessions');
  await screen.shows('un\r', '/run only works in the shell');
  await screen.shows('/plan ', 'List plans');
  screen.type('l\r');
  await sleep(100);
  await screen.shows('s\r', 'No plans in');
  await screen.shows('/i', 'Interrupt the active run');
  screen.type('nterrupt\r');
  await sleep(100);
  await screen.shows('/c', 'Clear model history');
  screen.type('x\r');
  await until(() => userTexts(messages(id)).length === 1, 3000);
  assert.deepEqual(userTexts(messages(id)), ['/cx']);
  assert.ok(!events(id).some((event) => event.type === 'clear'));
  screen.type('\x03');
  await screen.done();
});

test('PTY switches and detaches without waiting for the next log poll', async (t) => {
  const { env, fake, ok, path, preload, messages } = home(t);
  fake();
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/faux-1']).trim();
  appendFileSync(path(second, 'events.jsonl'), lines({ type: 'user', text: 'second log' }));
  // Attach drops input until the poll ends, so a poll that never ends makes the loss certain.
  preload(`import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { setTimeout } = timers;
    if (process.argv[2] === 'attach')
      timers.setTimeout = (ms, ...args) => setTimeout(ms === 50 ? 60000 : ms, ...args);
    syncBuiltinESMExports();`);
  const screen = await attached(t, env, first);
  await screen.shows(`/attach ${second}\r`, 'second log');
  screen.type('do not delete files\r');
  await until(() => userTexts(messages(second)).length === 1);
  assert.deepEqual(userTexts(messages(second)), ['do not delete files']);
  screen.type('\x03');
  await screen.done();
});

test('PTY resolves relative paths from the session directory', async (t) => {
  const { env, fake, ok, json } = home(t);
  fake();
  const cwd = join(env.HOME, 'project');
  const sub = join(cwd, 'sub');
  mkdirSync(join(cwd, 'extra'), { recursive: true });
  writeAgents(sub, 'Rules');
  writeAgent(sub, 'local', 'Local.');
  writeSkill(sub, 'tidy', '---\nname: tidy\ndescription: Tidy up\n---\nTidy.');
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/ls --cwd .\r', id);
  await screen.shows('/agents --cwd sub\r', 'sub/.agents/agents/local.md');
  await screen.shows('/skills --cwd sub\r', 'sub/.agents/skills/tidy/SKILL.md');
  await screen.shows('/instructions --cwd sub\r', 'sub/AGENTS.md');
  await screen.shows('/new --cwd sub --dir extra --dir .\r', 'Ctrl+C detach');
  screen.type('\x03');
  await screen.done();
  const [created] = ok(['ls', '--cwd', sub]).split('\t');
  assert.deepEqual(json(created, 'meta').dirs, [join(cwd, 'extra'), cwd]);
});

test('PTY help lists the attach commands', async (t) => {
  const { env, fake, ok, extension, messages } = home(t);
  fake();
  extension(
    'greet.mjs',
    `export default api => api.registerCommand('greet', (command) => {
       command.description('Print a greeting').argument('<name>').action(() => {});
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/hel', 'List commands');
  const before = screen.text().length;
  await screen.shows('\r', '//text');
  const help = screen.text().slice(before);
  assert.match(help, /\/attach <id> +Switch to another session/);
  assert.match(help, /\/login \[options\] <provider> +Sign in to a provider/);
  assert.match(help, /\/greet <name> +Print a greeting/);
  assert.match(help, /\/\/text +Send \/text/);
  assert.doesNotMatch(help, /only works in the shell|\/send/);
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});
