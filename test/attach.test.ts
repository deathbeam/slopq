import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters as plain } from 'node:util';

import { visibleWidth } from '@earendil-works/pi-tui';
import { Command } from 'commander';
import { slopq } from 'slopq';

import { createSlopq } from '../src/api.ts';
import { builtinCommands, installCommand } from '../src/commands.ts';
import {
  createSession,
  type Session,
  type SessionMessage,
  type SessionState,
} from '../src/session.ts';
import { sessionSubject } from '../src/text.ts';
import { PendingInputs, renderFooter, tokenize } from '../src/tui/attach.ts';
import { Transcript } from '../src/tui/transcript.ts';
import { authPath, readAuth } from './auth-fixture.ts';
import {
  bin,
  holdRunnerLock,
  home,
  localHome,
  until,
  writeAgent,
  writeAgents,
  writeSkill,
} from './home.ts';
import { emptyPlan, writePlan } from './plan-fixture.ts';
import { assistant, call, end, lines, result, start, usage } from './transcript-fixture.ts';

const fullRedraw = '\x1b[2J\x1b[H\x1b[3J';

type EditorInputEvent = {
  key: string;
  text: string;
  line: number;
  col: number;
  token: number;
  menu: boolean;
};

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
    frame: () => {
      const start = output.lastIndexOf(fullRedraw);
      return plain(output.slice(start < 0 ? 0 : start + fullRedraw.length));
    },
    rawFrame: () => {
      const start = output.lastIndexOf(fullRedraw);
      return output.slice(start < 0 ? 0 : start + fullRedraw.length);
    },
    type: (text: string) => child.stdin.write(text),
    async resize(rows: number, columns: number) {
      const before = output.length;
      const pid = Number(readFileSync(join(env.HOME, 'pid'), 'utf8'));
      const terminal = execFileSync('ps', ['-o', 'tty=', '-p', String(pid)], {
        encoding: 'utf8',
      }).trim();
      execFileSync('stty', [
        '-F',
        `/dev/${terminal}`,
        'rows',
        String(rows),
        'cols',
        String(columns),
      ]);
      process.kill(pid, 'SIGWINCH');
      await until(() => {
        const redraw = output.slice(before);
        const start = redraw.indexOf(fullRedraw);
        return start >= 0 && redraw.slice(start + fullRedraw.length).includes('\x1b[?2026l');
      }, 5000);
    },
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

function holdDirectoryGate(t: TestContext, dir: string, cwd: string) {
  const gate = join(cwd, 'directory-gate');
  const ready = join(cwd, 'directory-gate-ready');
  writeFileSync(gate, '');
  const child = spawn(
    'flock',
    [
      '-x',
      dir,
      'sh',
      '-c',
      'printf "" > "$1"; while test -e "$2"; do sleep 0.02; done',
      'sh',
      ready,
      gate,
    ],
    { cwd, stdio: 'ignore' },
  );
  const closed = once(child, 'close');
  t.after(() => {
    rmSync(gate, { force: true });
    child.kill();
  });
  return {
    ready,
    async release() {
      rmSync(gate, { force: true });
      await closed;
    },
  };
}

function wrapFlock(h: ReturnType<typeof home>, name: string, probe: string) {
  const dir = join(h.env.HOME, `${name}-bin`);
  mkdirSync(dir);
  const real = execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'flock'), `#!/bin/sh\n${probe}\nexec ${JSON.stringify(real)} "$@"\n`, {
    mode: 0o755,
  });
  h.env.PATH = `${dir}:${h.env.PATH}`;
}

function recordEditorInput(h: ReturnType<typeof home>) {
  const path = join(h.env.HOME, 'editor-input.jsonl');
  h.env.EDITOR_INPUT_LOG = path;
  function events(): EditorInputEvent[] {
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .split('\n')
          .filter((line) => line.endsWith('}'))
          .map((line) => JSON.parse(line) as EditorInputEvent)
      : [];
  }
  return {
    source: `const originalHandleInput = Editor.prototype.handleInput;
    Editor.prototype.handleInput = function (data) {
      const result = originalHandleInput.call(this, data);
      appendFileSync(process.env.EDITOR_INPUT_LOG, JSON.stringify({
        key: data,
        text: this.getText(),
        line: this.state.cursorLine,
        col: this.state.cursorCol,
        token: this.autocompleteStartToken,
        menu: this.isShowingAutocomplete(),
      }) + '\\n');
      return result;
    };`,
    async waitFor(predicate: (event: EditorInputEvent) => boolean) {
      let match: EditorInputEvent | undefined;
      await until(() => {
        match = events().find(predicate);
        return match !== undefined;
      }, 5000);
      if (!match) throw new Error('Missing editor input event');
      return match;
    },
  };
}

function holdEditorRefresh(h: ReturnType<typeof home>, match: { text?: string; line?: number }) {
  const input = recordEditorInput(h);
  const gate = join(h.env.HOME, 'editor-refresh-gate');
  const ready = join(h.env.HOME, 'editor-refresh-ready');
  const arm = join(h.env.HOME, 'editor-refresh-arm');
  h.env.EDITOR_REFRESH_GATE = gate;
  h.env.EDITOR_REFRESH_READY = ready;
  h.env.EDITOR_REFRESH_ARM = arm;
  h.env.EDITOR_REFRESH_TEXT = match.text ?? '';
  h.env.EDITOR_REFRESH_LINE = String(match.line ?? -1);
  h.env.EDITOR_REFRESH_TUI = new URL(
    '../node_modules/@earendil-works/pi-tui/dist/index.js',
    import.meta.url,
  ).href;
  writeFileSync(gate, '');
  h.preload(`import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    const { Editor } = await import(process.env.EDITOR_REFRESH_TUI);
    ${input.source}
    const original = Editor.prototype.runAutocompleteRequest;
    Editor.prototype.runAutocompleteRequest = async function (
      requestId, controller, snapshotText, snapshotLine, snapshotCol, options
    ) {
      const matches = process.env.EDITOR_REFRESH_TEXT
        ? snapshotText === process.env.EDITOR_REFRESH_TEXT
        : snapshotLine === Number(process.env.EDITOR_REFRESH_LINE) && snapshotCol === 0;
      if (matches && existsSync(process.env.EDITOR_REFRESH_ARM)) {
        writeFileSync(process.env.EDITOR_REFRESH_READY, '');
        while (existsSync(process.env.EDITOR_REFRESH_GATE)) await sleep(10);
      }
      return original.call(this, requestId, controller, snapshotText, snapshotLine, snapshotCol, options);
    };`);
  return { gate, ready, arm, input };
}

function holdRefreshOutcome(h: ReturnType<typeof home>, outcome: 'fail' | 'abort' | 'null') {
  const input = recordEditorInput(h);
  const outcomeGate = join(h.env.HOME, 'outcome-gate');
  const refreshGate = join(h.env.HOME, 'outcome-refresh-gate');
  const outcomeArm = join(h.env.HOME, 'outcome-arm');
  const refreshArm = join(h.env.HOME, 'outcome-refresh-arm');
  const outcomeReady = join(h.env.HOME, 'outcome-ready');
  const refreshReady = join(h.env.HOME, 'outcome-refresh-ready');
  Object.assign(h.env, {
    OUTCOME: outcome,
    OUTCOME_GATE: outcomeGate,
    OUTCOME_REFRESH_GATE: refreshGate,
    OUTCOME_ARM: outcomeArm,
    OUTCOME_REFRESH_ARM: refreshArm,
    OUTCOME_READY: outcomeReady,
    OUTCOME_REFRESH_READY: refreshReady,
    OUTCOME_TUI: new URL('../node_modules/@earendil-works/pi-tui/dist/index.js', import.meta.url)
      .href,
  });
  writeFileSync(outcomeGate, '');
  writeFileSync(refreshGate, '');
  h.preload(`import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    const { Editor, CombinedAutocompleteProvider } = await import(process.env.OUTCOME_TUI);
    ${input.source}
    const originalRequest = Editor.prototype.runAutocompleteRequest;
    Editor.prototype.runAutocompleteRequest = async function (
      requestId, controller, snapshotText, snapshotLine, snapshotCol, options
    ) {
      if (snapshotText === '/ab' && existsSync(process.env.OUTCOME_REFRESH_ARM)) {
        writeFileSync(process.env.OUTCOME_REFRESH_READY, '');
        while (existsSync(process.env.OUTCOME_REFRESH_GATE)) await sleep(10);
      }
      return originalRequest.call(this, requestId, controller, snapshotText, snapshotLine, snapshotCol, options);
    };
    const originalSuggestions = CombinedAutocompleteProvider.prototype.getSuggestions;
    CombinedAutocompleteProvider.prototype.getSuggestions = async function (lines, row, column, options) {
      if (lines[row].slice(0, column) === '/ab' && existsSync(process.env.OUTCOME_ARM)) {
        writeFileSync(process.env.OUTCOME_READY, '');
        if (process.env.OUTCOME === 'abort') {
          while (!options.signal.aborted) await sleep(10);
          return null;
        }
        while (existsSync(process.env.OUTCOME_GATE)) await sleep(10);
        if (process.env.OUTCOME === 'fail') throw new Error('refresh failed');
        return null;
      }
      return originalSuggestions.call(this, lines, row, column, options);
    };`);
  return { outcomeGate, refreshGate, outcomeArm, refreshArm, outcomeReady, refreshReady, input };
}

async function attached(t: TestContext, env: ReturnType<typeof home>['env'], id: string) {
  const screen = tty(t, env, id);
  function text() {
    return plain(screen.text());
  }
  async function shows(input: string, output: string) {
    const before = text().length;
    screen.type(input);
    await until(() => text().slice(before).includes(output), 5000);
  }
  await shows('', 'Ctrl+C detach');
  return { ...screen, text, shows };
}

async function waitFooter(
  screen: Awaited<ReturnType<typeof attached>>,
  state: SessionState,
  before: number,
) {
  const footer = `${state} · default · faux/faux-1`;
  await until(() => screen.text().slice(before).includes(footer), 5000);
}

test('footer percentage colours use the rounded value at every threshold', () => {
  const theme = new Transcript().theme;
  const cases = [
    ['context', 69, 69, 2],
    ['context', 70, 70, 2],
    ['context', 70.49, 70, 2],
    ['context', 70.5, 71, 3],
    ['context', 71, 71, 3],
    ['context', 90, 90, 3],
    ['context', 90.49, 90, 3],
    ['context', 90.5, 91, 1],
    ['context', 91, 91, 1],
    ['cache', 74, 74, 1],
    ['cache', 74.49, 74, 1],
    ['cache', 74.5, 75, 3],
    ['cache', 75, 75, 3],
    ['cache', 89, 89, 3],
    ['cache', 89.49, 89, 3],
    ['cache', 89.5, 90, 2],
    ['cache', 90, 90, 2],
    ['cache', 91, 91, 2],
  ] as const;
  for (const [kind, raw, label, color] of cases) {
    const line = renderFooter({
      width: 500,
      state: 'idle',
      agent: 'orchestrator',
      model: 'combo/strong:high',
      cwd: '/tmp',
      usage: {
        context: kind === 'context' ? { tokens: raw, window: 100 } : undefined,
        cache: kind === 'cache' ? raw / 100 : undefined,
      },
      theme,
    });
    const prefix = kind === 'context' ? `ctx ${raw}/100 ` : 'cache ';
    const percent = `\x1b[38;5;${color}m${label}%\x1b[39m`;
    assert.ok(line.includes(`${prefix}${percent}`), `${kind} ${raw}: ${JSON.stringify(line)}`);
    assert.ok(plain(line).includes(`${prefix}${label}%`));
  }
});

test('footer sanitizes before colouring and resets colours truncated inside percentages', () => {
  const options = {
    state: 'idle' as const,
    agent: 'orchestrator\x1b[38;5;1m',
    model: 'combo/strong:high\n\x1b[3J',
    cwd: '/tmp\x1b]52;c;secret\x07',
    usage: { context: { tokens: 70, window: 100 }, cache: 0.9 },
    theme: new Transcript().theme,
  };
  const full = renderFooter({ ...options, width: 500 });
  const text = plain(full);
  assert.ok(text.includes('orchestrator'));
  assert.ok(text.includes('combo/strong:high'));
  assert.ok(text.includes('ctx 70/100 70%'));
  assert.ok(text.includes('cache 90%'));
  assert.doesNotMatch(text, /secret/);
  assert.doesNotMatch(full, /\x1b\[38;5;1m|\x1b\[3J|\x1b\]/);
  assert.ok(full.includes('\x1b[38;5;2m70%\x1b[39m'));
  assert.ok(full.includes('\x1b[38;5;2m90%\x1b[39m'));

  for (const label of ['70%', '90%']) {
    const width = text.indexOf(label) + 4;
    const line = renderFooter({ ...options, width });
    assert.ok(plain(line).endsWith(`${label[0]}...`), JSON.stringify(plain(line)));
    assert.ok(line.includes('\x1b[38;5;2m'));
    assert.ok(line.endsWith('\x1b[0m'), JSON.stringify(line));
    assert.ok(visibleWidth(line) <= width);
  }
});

test('queued previews follow IDs through handoff, crash recovery and clear', async (t) => {
  const h = localHome(t);
  const session = createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const dir = h.path(session.id);
  let transcript = new Transcript();
  let pending = new PendingInputs();
  function request(id: string, text: string) {
    writeFileSync(h.path(session.id, `inbox/${id}`), JSON.stringify({ text }));
  }
  function commit(id: string, text: string) {
    appendFileSync(
      h.path(session.id, 'messages.jsonl'),
      lines({ role: 'user', requestId: id, content: [{ type: 'text', text }], timestamp: 0 }),
    );
  }
  async function refresh() {
    const ids = readdirSync(h.path(session.id, 'inbox')).sort();
    const readMessages = ids.some((id) => !transcript.committed.has(id));
    await transcript.refresh(dir, undefined, readMessages);
    return pending.refresh(dir, ids, transcript.committed);
  }
  function rows(width = 120) {
    return pending.render(width).map((line) => plain(line));
  }
  const unsafe = 'first\n\x1b]52;c;secret\x07\t\u202e' + 'x'.repeat(100);
  request('b', 'same text');
  request('a', 'same text');
  request('c', unsafe);
  assert.equal(await refresh(), true);
  assert.deepEqual(rows(), [
    'Queued: same text',
    'Queued: same text',
    `Queued: ${sessionSubject(unsafe)}`,
  ]);
  assert.equal(await refresh(), false);
  request('a', 'changed in place');
  assert.equal(await refresh(), false);
  assert.deepEqual(rows().slice(0, 2), ['Queued: same text', 'Queued: same text']);
  for (const width of [4, 9, 24])
    assert.ok(pending.render(width).every((line) => visibleWidth(line) <= width));
  assert.doesNotMatch(rows().join(''), /secret|\u202e|\x1b\]52/);

  commit('a', 'same text');
  assert.equal(await refresh(), true);
  assert.ok(existsSync(h.path(session.id, 'inbox/a')));
  assert.equal(rows().filter((row) => row === 'Queued: same text').length, 1);
  rmSync(h.path(session.id, 'inbox/a'));
  appendFileSync(
    h.path(session.id, 'events.jsonl'),
    lines({ type: 'user', requestId: 'a', text: 'same text' }),
  );
  await refresh();
  assert.equal(plain(transcript.render(200).join('\n')).match(/> same text/g)?.length, 1);

  request('d', 'committed crash');
  commit('d', 'committed crash');
  transcript = new Transcript();
  pending = new PendingInputs();
  await refresh();
  assert.deepEqual(rows(), ['Queued: same text', `Queued: ${sessionSubject(unsafe)}`]);
  assert.equal(plain(transcript.render(200).join('\n')).match(/> same text/g)?.length, 1);

  for (const id of h.pending(session.id)) rmSync(h.path(session.id, `inbox/${id}`));
  writeFileSync(h.path(session.id, 'messages.jsonl'), '');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'clear' }));
  await refresh();
  assert.deepEqual(rows(), []);
  assert.equal(transcript.committed.size, 0);
  request('d', 'after clear');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'interrupt', runId: 'held' }));
  writeFileSync(h.path(session.id, 'inbox/invalid'), JSON.stringify({ text: 42 }));
  writeFileSync(h.path(session.id, 'inbox/malformed'), '{');
  writeFileSync(h.path(session.id, 'inbox/null'), 'null');
  symlinkSync('missing-target', h.path(session.id, 'inbox/gone'));
  mkdirSync(h.path(session.id, 'inbox/z-directory'));
  await refresh();
  assert.deepEqual(rows(), ['Queued: after clear']);
  assert.equal(await refresh(), false);
  request('malformed', 'now valid');
  await refresh();
  assert.deepEqual(rows(), ['Queued: after clear', 'Queued: now valid']);
  rmSync(h.path(session.id, 'inbox/malformed'));
  rmSync(h.path(session.id, 'inbox/d'));
  await refresh();
  assert.deepEqual(rows(), []);
});

test('PTY footer replays and follows context and the summed session cache rate', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const session = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const log = path(session.id, 'events.jsonl');
  appendFileSync(
    log,
    lines(
      { type: 'assistant_end', stopReason: 'stop' },
      {
        type: 'assistant_end',
        stopReason: 'stop',
        contextWindow: 200000,
        usage: usage(0, 10000, 0, 50000),
      },
    ),
  );
  const screen = tty(t, env, session.id);
  await until(() => plain(screen.text()).includes('ctx 60k/200k 30% · cache 0%'));

  appendFileSync(
    log,
    lines({
      type: 'assistant_end',
      stopReason: 'stop',
      contextWindow: 200000,
      usage: usage(1000, 24000, 99000, 0),
    }),
  );
  const stats = 'ctx 124k/200k 62% · cache 66%';
  await until(() => plain(screen.text()).includes('ctx 124k/200k 62%'));
  await screen.resize(10, 80);
  assert.ok(screen.frame().includes(stats), screen.frame());
  assert.ok(screen.frame().indexOf('faux/faux-1') < screen.frame().indexOf('ctx '));
  assert.ok(screen.frame().indexOf('ctx ') < screen.frame().indexOf('cache '));
  assert.ok(screen.frame().includes('Ctrl+C detach'), screen.frame());
  assert.doesNotMatch(screen.frame(), /Ctrl\+O details/);

  await screen.resize(10, 120);
  assert.ok(screen.frame().includes(`${stats} · Ctrl+C detach · Ctrl+O details`));

  const before = screen.text().length;
  appendFileSync(
    log,
    lines(
      {
        type: 'assistant_end',
        stopReason: 'error',
        contextWindow: 200000,
        usage: usage(0, 500, 0, 0),
      },
      { type: 'user', requestId: 'marker', text: 'still-here' },
    ),
  );
  await until(() => plain(screen.text().slice(before)).includes('still-here'));
  await screen.resize(10, 80);
  assert.ok(screen.frame().includes(stats), screen.frame());

  const cleared = screen.text().length;
  appendFileSync(log, lines({ type: 'clear' }));
  await until(() => plain(screen.text().slice(cleared)).includes('[cleared]'));
  await screen.resize(10, 120);
  assert.doesNotMatch(screen.frame(), /ctx |cache /);
  screen.type('\x03');
  await screen.done();
});

test('PTY footer follows direct and nested workers and returns to idle', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const parent = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = createSession({ cwd: env.HOME }, parent);
  const grandchild = createSession({ cwd: env.HOME }, worker);
  const screen = await attached(t, env, parent.id);
  assert.ok(plain(screen.text()).includes('idle · default · faux/faux-1'));

  for (const active of [worker, grandchild]) {
    let before = screen.text().length;
    writeFileSync(
      path(active.id, 'status.json'),
      JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
    );
    const release = holdRunnerLock(t, path(active.id, 'lock'));
    await waitFooter(screen, 'waiting', before);
    assert.match(screen.rawFrame(), /\x1b\[38;5;3mwaiting/);

    before = screen.text().length;
    release();
    writeFileSync(path(active.id, 'status.json'), JSON.stringify({ state: 'idle' }));
    await waitFooter(screen, 'idle', before);
  }
  screen.type('\x03');
  await screen.done();
});

test('PTY footer carries a live grandchild through an orphaned pending worker', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const parent = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = createSession({ cwd: env.HOME }, parent);
  const grandchild = createSession({ cwd: env.HOME }, worker);
  const screen = await attached(t, env, parent.id);
  writeFileSync(path(worker.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  let before = screen.text().length;
  writeFileSync(
    path(grandchild.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const release = holdRunnerLock(t, path(grandchild.id, 'lock'));
  await waitFooter(screen, 'waiting', before);

  before = screen.text().length;
  writeFileSync(path(grandchild.id, 'status.json'), JSON.stringify({ state: 'idle' }));
  release();
  await waitFooter(screen, 'idle', before);
  screen.type('\x03');
  await screen.done();
});

test('PTY footer shows and colours a queued message as pending', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const session = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const screen = await attached(t, env, session.id);
  let before = screen.text().length;
  writeFileSync(path(session.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  await waitFooter(screen, 'pending', before);
  assert.match(screen.rawFrame(), /\x1b\[38;5;3mpending/);

  before = screen.text().length;
  rmSync(path(session.id, 'inbox/queued'));
  await waitFooter(screen, 'idle', before);
  screen.type('\x03');
  await screen.done();
});

test('PTY batches sorted sanitized previews into separate transcript entries', async (t) => {
  const h = home(t);
  const { env, ok, path, idle } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `--import=${new URL('./runner-fixture.ts', import.meta.url).href}`;
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  t.after(() => rmSync(gate, { force: true }));
  const screen = await attached(t, env, id);
  screen.type('tool\r');
  await until(() => existsSync(join(env.HOME, 'tool-ready')));
  const toolRequestId = h.events(id).find((event) => event.type === 'user')?.requestId;
  assert.ok(toolRequestId);

  screen.type('own queued\r');
  await until(() => h.pending(id).length === 1);
  const own = h.pending(id)[0];
  const external = ok([
    'send',
    id,
    'external\n\x1b]52;c;secret\x07\t\u202e' + 'x'.repeat(100),
  ]).trim();
  const same = ok(['send', id, 'same text']).trim();
  const duplicate = ok(['send', id, 'same text']).trim();
  const report = ok(['send', id, '[worker 1234-5678 stop] report']).trim();
  const final = ok(['send', id, 'final marker']).trim();
  const queuedIds = [own, external, same, duplicate, report, final].sort();
  assert.deepEqual(h.pending(id), queuedIds);
  await until(() => {
    const text = plain(screen.text());
    return (
      text.includes('Queued: own queued') &&
      text.includes('Queued: [worker 1234-5678 stop] report') &&
      text.includes('Queued: final marker')
    );
  });
  function expected() {
    return h.pending(id).map((requestId) => {
      const { text } = JSON.parse(readFileSync(path(id, `inbox/${requestId}`), 'utf8'));
      return `Queued: ${sessionSubject(text)}`;
    });
  }
  function previews(frame: string) {
    return frame
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('Queued:'));
  }
  await screen.resize(12, 120);
  assert.deepEqual(previews(screen.frame()), expected());
  assert.equal(previews(screen.frame()).filter((line) => line === 'Queued: same text').length, 2);
  assert.doesNotMatch(screen.rawFrame(), /secret|\u202e|\x1b\]52/);
  await screen.resize(10, 24);
  assert.ok(
    screen
      .frame()
      .split('\n')
      .every((line) => visibleWidth(line) <= 24),
  );
  assert.ok(previews(screen.frame()).every((line) => visibleWidth(line) <= 24));

  const queuedText = new Map(
    queuedIds.map((requestId) => [
      requestId,
      JSON.parse(readFileSync(path(id, `inbox/${requestId}`), 'utf8')).text as string,
    ]),
  );
  screen.type('\x03');
  await screen.done();
  const reattached = tty(t, env, id);
  await until(() => plain(reattached.text()).includes('Queued: own queued'));
  await reattached.resize(12, 120);
  assert.deepEqual(previews(reattached.frame()), expected());

  rmSync(gate);
  await idle(id);
  await until(() => plain(reattached.text()).includes('> final marker'));
  await reattached.resize(12, 121);
  const frame = reattached.frame();
  assert.deepEqual(previews(frame), []);

  const messages = h.messages(id);
  const users = messages.filter((message) => message.role === 'user');
  assert.deepEqual(
    users.map((message) => message.requestId),
    [toolRequestId, ...queuedIds],
  );
  assert.deepEqual(userTexts(messages), ['tool', ...queuedIds.map((id) => queuedText.get(id))]);
  const eventUsers = h.events(id).filter((event) => event.type === 'user');
  assert.deepEqual(
    eventUsers.map((event) => event.requestId),
    [toolRequestId, ...queuedIds],
  );
  assert.equal(h.events(id).filter((event) => event.type === 'run_start').length, 1);
  assert.equal(messages.filter((message) => message.role === 'assistant').length, 2);
  const firstQueued = messages.findIndex(
    (message) => message.role === 'user' && message.requestId === queuedIds[0],
  );
  assert.deepEqual(
    messages.slice(firstQueued).map((message) => message.role),
    [...queuedIds.map(() => 'user'), 'assistant'],
  );

  const rows = frame.split('\n').map((line) => line.trim());
  assert.deepEqual(
    rows.filter((line) => line.startsWith('> ')),
    ['> tool', '> own queued', '> external', '> same text', '> same text', '> final marker'],
  );
  assert.equal(rows.filter((line) => line.includes('[worker 1234-5678 stop]')).length, 1);
  assert.ok(frame.indexOf('> same text') < frame.indexOf('[worker 1234-5678 stop]'));
  assert.ok(frame.indexOf('[worker 1234-5678 stop]') < frame.indexOf('> final marker'));
  reattached.type('\x03');
  await reattached.done();
});

test('PTY footer shows error when a running owner dies', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const session = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const screen = await attached(t, env, session.id);
  let before = screen.text().length;
  writeFileSync(
    path(session.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'killed', pid: process.pid }),
  );
  const release = holdRunnerLock(t, path(session.id, 'lock'));
  await waitFooter(screen, 'running', before);

  before = screen.text().length;
  release();
  await waitFooter(screen, 'error', before);
  screen.type('\x03');
  await screen.done();
});

test('PTY footer follows a normal run from running back to idle', async (t) => {
  const h = home(t);
  const { env, ok, idle } = h;
  h.fake();
  env.NODE_OPTIONS = `${env.NODE_OPTIONS} --import=${new URL('./runner-fixture.ts', import.meta.url).href}`;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  const screen = await attached(t, env, id);
  let before = screen.text().length;
  screen.type('tool\r');
  await until(
    () =>
      existsSync(join(env.HOME, 'tool-ready')) &&
      plain(screen.text().slice(before)).includes('running · default · faux/faux-1'),
  );

  before = screen.text().length;
  rmSync(gate);
  await idle(id);
  await waitFooter(screen, 'idle', before);
  screen.type('\x03');
  await screen.done();
});

async function erase(screen: Awaited<ReturnType<typeof attached>>) {
  for (const key of ['\x1b', '\x15']) {
    screen.type(key);
    await sleep(50);
  }
}

async function runs(screen: Awaited<ReturnType<typeof attached>>, input: string, output: string) {
  const before = screen.text().length;
  screen.type(input);
  await until(() => screen.text().slice(before).includes(input.trimEnd()));
  await sleep(100);
  screen.type('\r');
  await until(() => screen.text().slice(before).includes(output), 5000);
}

async function lsThroughCommandContext(session: Session, args: string[] = []) {
  let output = '';
  const parser = new Command().name('slopq').enablePositionalOptions().exitOverride();
  installCommand(parser, 'ls', builtinCommands.ls, {
    slopq: createSlopq(),
    cwd: session.cwd,
    session,
    signal: undefined,
    print: (text) => {
      output += `${text}\n`;
    },
    login: () => Promise.resolve(),
    attach: () => Promise.resolve(),
  });
  await parser.parseAsync(['ls', ...args], { from: 'user' });
  return output;
}

function listedIds(output: string) {
  return output
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((row) => row.split('\t')[0])
    .sort();
}

test('slash command tokenizer handles quotes and raw words', () => {
  const cases = [
    {
      input: 'plain  words',
      values: ['plain', 'words'],
      raw: ['plain', 'words'],
      open: false,
      inWord: true,
    },
    {
      input: '"double quoted" \'single quoted\'',
      values: ['double quoted', 'single quoted'],
      raw: ['"double quoted"', "'single quoted'"],
      open: false,
      inWord: true,
    },
    {
      input: `"it's" 'say "hi"'`,
      values: ["it's", 'say "hi"'],
      raw: [`"it's"`, `'say "hi"'`],
      open: false,
      inWord: true,
    },
    {
      input: 'pre"mid dle"post "" $HOME',
      values: ['premid dlepost', '', '$HOME'],
      raw: ['pre"mid dle"post', '""', '$HOME'],
      open: false,
      inWord: true,
    },
    { input: '"open', values: ['open'], raw: ['"open'], open: true, inWord: true },
    { input: "'open", values: ['open'], raw: ["'open"], open: true, inWord: true },
    {
      input: 'my\\ dir',
      values: ['my\\', 'dir'],
      raw: ['my\\', 'dir'],
      open: false,
      inWord: true,
    },
    { input: 'foo ', values: ['foo'], raw: ['foo'], open: false, inWord: false },
  ];
  for (const { input, values, raw, open, inWord } of cases) {
    assert.deepEqual(
      tokenize(input),
      { words: values.map((value, index) => ({ value, raw: raw[index] })), open, inWord },
      input,
    );
  }
});

test('attached ls lists the session and its direct workers by default', async (t) => {
  const { env } = localHome(t);
  const parent = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = createSession({ cwd: env.HOME }, parent);
  const grandchild = createSession({ cwd: env.HOME }, worker);
  const otherParent = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const otherWorker = createSession({ cwd: env.HOME }, otherParent);

  const direct = await lsThroughCommandContext(parent);
  assert.deepEqual(listedIds(direct), [parent.id, worker.id].sort());
  assert.doesNotMatch(direct, new RegExp(grandchild.id));
  assert.deepEqual(listedIds(await lsThroughCommandContext(grandchild)), [grandchild.id]);

  const explicit = await lsThroughCommandContext(parent, ['--parent', otherParent.id]);
  assert.deepEqual(listedIds(explicit), [otherParent.id, otherWorker.id].sort());
  assert.deepEqual(
    listedIds(await lsThroughCommandContext(parent, ['--cwd', env.HOME])),
    [parent.id, worker.id].sort(),
  );
  assert.equal(await lsThroughCommandContext(parent, ['--cwd', join(env.HOME, 'missing')]), '');
  assert.deepEqual(
    listedIds(await lsThroughCommandContext(parent, ['--state', 'idle'])),
    [parent.id, worker.id].sort(),
  );
  assert.equal(await lsThroughCommandContext(parent, ['--state', 'pending']), '');
});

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

test('PTY command output is replaced, survives model output, and clears when empty', async (t) => {
  const h = home(t);
  const { env, fake, ok, idle } = h;
  fake();
  h.extension(
    'output.mjs',
    `export default api => {
       api.registerCommand('output', (command, ctx) => {
         command.option('--value <value>').action(options => ctx.print('note-' + options.value));
       });
       api.registerCommand('empty', command => command.action(() => {}));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/output --value first\r', 'note-first');
  await screen.resize(10, 71);
  assert.match(screen.frame(), /note-first/);
  assert.ok(screen.frame().indexOf('note-first') < screen.frame().indexOf('─'));

  await screen.shows('/output --value second\r', 'note-second');
  await screen.resize(10, 70);
  assert.match(screen.frame(), /note-second/);
  assert.doesNotMatch(screen.frame(), /note-first/);

  ok(['send', id, 'outside']);
  await idle(id);
  await screen.resize(10, 71);
  await until(() => screen.frame().includes('outside'));
  assert.match(screen.frame(), /note-second/);
  assert.match(screen.frame(), /outside/);

  screen.type('/empty\r');
  await sleep(100);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /note-second/);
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
  await screen.shows('/pla', 'List and read plans');
  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 71);
  assert.match(screen.frame(), /escape-note/);
  assert.doesNotMatch(screen.frame(), /List and read plans/);

  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /escape-note/);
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
  assert.match(frame, /Error:.*panel boom/);
  assert.match(screen.rawFrame(), /\x1b\[38;5;1m.*Error:/);

  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /printed-before-failure|panel boom/);
  screen.type('\x03');
  await screen.done();
});

test('PTY failed sends clear the panel but stay in the transcript', async (t) => {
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
  await until(() => screen.text().slice(before).includes('Select a model'));
  await screen.resize(10, 71);
  assert.match(screen.frame(), /Select a model/);
  assert.doesNotMatch(screen.frame(), /before-failed-send/);

  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 70);
  assert.match(screen.frame(), /Select a model/);
  screen.type('\x03');
  await screen.done();
});

test('PTY trailing ANSI text does not add a row at the half-height boundary', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  const boundary = `${Array.from({ length: 5 }, (_, i) => `boundary-${i + 1}`).join('\n')}\n\x1b[31m`;
  extension(
    'output.mjs',
    `export default api => {
       api.registerCommand('boundary', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(boundary)})));
       api.registerCommand('ansi-empty', (command, ctx) => command.action(() => ctx.print('\\n\\x1b[31m')));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/boundary\r', 'boundary-5');
  await screen.resize(10, 71);
  for (let i = 1; i <= 5; i++) assert.match(screen.frame(), new RegExp(`boundary-${i}`));

  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /boundary-[1-5]/);

  await screen.shows('/boundary\r', 'boundary-5');
  screen.type('/ansi-empty\r');
  await sleep(100);
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /boundary-[1-5]/);
  screen.type('\x03');
  await screen.done();
});

test('PTY output taller than half the wrapped terminal stays in the transcript', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  const tall = `tall-${'x'.repeat(400)}-end`;
  extension(
    'output.mjs',
    `export default api => {
       api.registerCommand('tall', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(tall)})));
       api.registerCommand('short', (command, ctx) => command.action(() => ctx.print('short-output')));
       api.registerCommand('empty', command => command.action(() => {}));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/tall\r', 'tall-');
  await screen.resize(10, 71);
  assert.ok(screen.frame().replace(/\s/g, '').includes(tall));

  await screen.shows('/short\r', 'short-output');
  await screen.resize(10, 70);
  assert.ok(screen.frame().replace(/\s/g, '').includes(tall));
  assert.match(screen.frame(), /short-output/);
  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 71);
  assert.ok(screen.frame().replace(/\s/g, '').includes(tall));
  assert.doesNotMatch(screen.frame(), /short-output/);

  await screen.shows('/short\r', 'short-output');
  screen.type('/empty\r');
  await sleep(100);
  await screen.resize(10, 70);
  assert.ok(screen.frame().replace(/\s/g, '').includes(tall));
  assert.doesNotMatch(screen.frame(), /short-output/);
  screen.type('\x03');
  await screen.done();
});

test('PTY output and error spill only when their combined height exceeds half', async (t) => {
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
  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /five-[1-5]/);

  await screen.shows('/error\r', 'combined-error');
  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /combined-error/);

  await screen.shows('/both\r', 'combined-error');
  await screen.resize(10, 71);
  assert.match(screen.frame(), /five-5/);
  assert.match(screen.frame().replace(/\s+/g, ' '), /combined-error/);
  screen.type('\x1b');
  await sleep(100);
  await screen.resize(10, 70);
  assert.match(screen.frame(), /five-5/);
  assert.match(screen.frame().replace(/\s+/g, ' '), /combined-error/);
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
       api.registerCommand('empty', command => command.action(() => {}));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/wrap\r', 'resize-');
  await screen.resize(4, 20);
  assert.ok(screen.frame().replace(/\s/g, '').includes(wrapped));
  assert.doesNotMatch(screen.frame(), /Rendered line|exceeds terminal width/);

  screen.type('/empty\r');
  await sleep(100);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /resize-/);
  screen.type('\x03');
  await screen.done();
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
    function tint(r: number, g: number, b: number) {
      return `\x1b[48;2;${r};${g};${b}m`;
    }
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
  function gate(name: string) {
    return join(env.HOME, name);
  }
  writeFileSync(gate('hold-thinking_end-0'), '');
  writeFileSync(gate('hold-text_start-1'), '');
  ok(['send', id, 'live-lines']);
  await until(() => existsSync(gate('thinking_end-0-ready')));
  await until(() => existsSync(path(id, 'thinking.json')));

  const screen = tty(t, env, id);
  function text() {
    return plain(screen.text());
  }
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
  holdRunnerLock(t, path(id, 'lock'));
  const reattached = tty(t, env, id);
  function replay() {
    return plain(reattached.text());
  }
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
  writeFileSync(
    h.path(other, 'meta.json'),
    JSON.stringify({ ...h.json(other, 'meta'), parentId: id }),
  );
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
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes('idle · default · faux/faux-1'));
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
  await until(() => text().slice(before).includes(other));
  const listing = text().slice(before);
  assert.match(listing, new RegExp(other));
  assert.match(listing, new RegExp(id));
  assert.match(listing, /└─/);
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

  for (const expected of [
    '//ls',
    'after',
    '/toString',
    '/constructor',
    '/unknown literal',
    '/last one two',
    '/ls',
    '/last',
    '/models mistral --refresh',
  ]) {
    before = text().length;
    screen.type('\x1b[A');
    await until(() => text().slice(before).includes(expected));
  }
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
  function text() {
    return plain(screen.text());
  }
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
  function text() {
    return plain(screen.text());
  }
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
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes('Ctrl+C detach'));
  async function shows(input: string, output: string) {
    const before = text().length;
    screen.type(input);
    await until(() => text().slice(before).includes(output), 3000);
  }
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
       api.registerCommand('explode', (command, ctx) => {
         if (ctx.session) throw new Error('attach callback boom');
         command.action(() => ctx.print('must not run'));
       });
     }`,
  );
  const screen = tty(t, env, id);
  function text() {
    return plain(screen.text());
  }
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
  const worker = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    h.path(worker, 'meta.json'),
    JSON.stringify({ ...h.json(worker, 'meta'), parentId: id }),
  );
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
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes('Ctrl+C detach'));
  let before = text().length;
  screen.type('/bad\r');
  await until(() => /bad\s+attach\s+callback/.test(text().slice(before)));
  before = text().length;
  screen.type('/ls\r');
  await until(() => text().slice(before).includes(worker), 2000);
  const listing = text().slice(before);
  assert.match(listing, /default/);
  assert.match(listing, new RegExp(id));
  assert.match(listing, /└─/);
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
  function text() {
    return plain(screen.text());
  }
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

  for (const expected of ['after', '/login fake --api-key', '/logout fake', 'before']) {
    before = text().length;
    screen.type('\x1b[A');
    await until(() => text().slice(before).includes(expected));
  }
  assert.doesNotMatch(text().slice(before), /SECRET/);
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
  function text() {
    return plain(screen.text());
  }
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
  function text() {
    return plain(screen.text());
  }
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
  mkdirSync(cwd);
  writeAgent(env.HOME, 'one', '---\nmodel: faux/faux-1:low\n---\nOne.');
  writeAgent(env.HOME, 'two', '---\nmodel: faux/faux-1:medium\n---\nTwo.');
  writeAgent(env.HOME, 'bare', 'Bare.');
  const options = ['--agent', 'one', '--model', 'faux/faux-2:high'];
  const id = ok(['new', ...options, '--cwd', cwd]).trim();
  const original = json(id, 'meta');
  const parentId = ok(['new', ...options]).trim();
  writeFileSync(path(id, 'meta.json'), JSON.stringify({ ...original, parentId }));
  const known = new Set([id, parentId]);
  function created() {
    const [created] = ok(['ls'])
      .split('\n')
      .map((row) => row.split('\t')[0])
      .filter((id) => id && !known.has(id));
    known.add(created);
    return created;
  }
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
  const { agent, cwd: newCwd } = json(created(), 'meta');
  assert.deepEqual({ agent, newCwd }, { agent: 'two', newCwd: cwd });
  // Naming the current agent still selects that agent's own model.
  await screen.shows(`/attach ${id}\r`, 'faux/faux-2:high');
  await screen.shows('/new --agent one\r', 'faux/faux-1:low');

  const beforeHelp = screen.text().length;
  await screen.shows('/new --help\r', '--model <provider/model[:thinking]>');
  assert.doesNotMatch(screen.text().slice(beforeHelp), /--dir|--thinking/);
  screen.type('\x03');
  await screen.done();
});

test('PTY rm deletes other sessions but rejects the attached ID', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  screen.type(`/rm ${other}\r`);
  await until(() => !existsSync(path(other)));
  await sleep(100);
  screen.type(`/rm ${id}\r`);
  const rejected = await until(
    () => screen.text().includes('Cannot delete the attached session or its parent'),
    1000,
  ).then(
    () => true,
    () => false,
  );
  if (rejected) {
    await sleep(100);
    await screen.shows('/help\r', '//text');
  }
  if (existsSync(path(id))) screen.type('\x03');
  await screen.done();
  assert.ok(rejected);
  assert.ok(!existsSync(path(other)) && existsSync(path(id)));
});

test('PTY rm rejects several IDs without deleting anything', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  screen.type(`/rm ${other} ${id}\r`);
  const rejected = await until(() => screen.text().includes('too many arguments'), 1000).then(
    () => true,
    () => false,
  );
  if (rejected) {
    await sleep(100);
    await screen.shows('/help\r', '//text');
  }
  if (existsSync(path(id))) screen.type('\x03');
  await screen.done();
  assert.ok(rejected);
  assert.ok(existsSync(path(id)) && existsSync(path(other)));
});

test('PTY rm rejects the attached parent', async (t) => {
  const h = home(t);
  const { env, ok, path, json } = h;
  const parent = ok(['new', '--model', 'faux/faux-1']).trim();
  const worker = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    path(worker, 'meta.json'),
    JSON.stringify({ ...json(worker, 'meta'), parentId: parent }),
  );
  const screen = await attached(t, env, worker);
  screen.type(`/rm ${parent}\r`);
  const rejected = await until(
    () => screen.text().includes('Cannot delete the attached session or its parent'),
    1000,
  ).then(
    () => true,
    () => false,
  );
  if (existsSync(path(worker))) screen.type('\x03');
  await screen.done();
  assert.ok(rejected);
  for (const id of [parent, worker]) assert.ok(existsSync(path(id)), id);
});

test('PTY rm of an ancestor deletes the attached tree and ends attach', async (t) => {
  const h = home(t);
  const { env, ok, path, json } = h;
  const parent = ok(['new', '--model', 'faux/faux-1']).trim();
  const worker = ok(['new', '--model', 'faux/faux-1']).trim();
  const grandchild = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    path(worker, 'meta.json'),
    JSON.stringify({ ...json(worker, 'meta'), parentId: parent }),
  );
  writeFileSync(
    path(grandchild, 'meta.json'),
    JSON.stringify({ ...json(grandchild, 'meta'), parentId: worker }),
  );
  h.env.RM_TEST_RENAME = path(grandchild);
  h.preload(`import { writeFileSync } from 'node:fs';
    import fsp from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as sleep } from 'node:timers/promises';
    const rename = fsp.rename;
    fsp.rename = async (from, to) => {
      const result = await rename(from, to);
      if (from === process.env.RM_TEST_RENAME) {
        writeFileSync(process.env.HOME + '/rm-rename-ready', '');
        await sleep(500);
      }
      return result;
    };
    syncBuiltinESMExports();`);
  const screen = await attached(t, env, grandchild);
  screen.type(`/rm ${parent}\r`);
  await until(() => existsSync(join(env.HOME, 'rm-rename-ready')));
  await screen.done();
  assert.ok(screen.text().includes(`Session deleted: ${grandchild}`));
  for (const id of [parent, worker, grandchild]) assert.ok(!existsSync(path(id)), id);
});

test('PTY attach exits when a shell rm deletes the attached session', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  ok(['rm', id]);
  await screen.done();
  assert.ok(screen.text().includes(`Session deleted: ${id}`));
  assert.ok(!existsSync(path(id)));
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
  writeFileSync(path(id, 'meta.json'), JSON.stringify({ ...h.json(id, 'meta'), parentId: other }));
  ok(['send', other, 'other subject']);
  await idle(other);
  const unrelated = ok(['new', '--model', 'faux/faux-1']).trim();
  ok(['send', unrelated, 'unrelated subject']);
  await idle(unrelated);
  const now = Date.now() / 1000;
  for (const [session, seconds] of [
    [other, 100],
    [id, 50],
  ] as const) {
    const time = now - seconds;
    for (const name of ['status.json', 'events.jsonl']) utimesSync(path(session, name), time, time);
  }
  function cleared(session: string) {
    return events(session).filter((event) => event.type === 'clear').length;
  }
  const screen = await attached(t, env, id);
  async function erase() {
    // Escape closes the menu, Ctrl+U clears the line.
    for (const key of ['\x1b', '\x15']) {
      screen.type(key);
      await sleep(50);
    }
  }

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

  for (const name of ['attach', 'rm', 'last']) {
    const before = screen.text().length;
    screen.type(`/${name} ${unrelated.slice(0, 8)}`);
    await sleep(150);
    assert.ok(!screen.text().slice(before).includes('unrelated subject'), name);
    await erase();
  }
  await screen.shows(`/ls --parent ${unrelated.slice(0, 8)}`, 'unrelated subject');
  await erase();

  await screen.shows('/att', 'Attach to a session');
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

  // From the parent, both commands offer the parent first and then its worker.
  for (const name of ['attach', 'rm']) {
    await screen.shows(`/${name} `, 'other subject');
    await screen.shows('\t', `/${name} ${other}`);
    await erase();
    await screen.shows(`/${name} ${id.slice(0, 8)}`, id);
    await erase();
  }
  const before = screen.text().length;
  screen.type(`/attach ${unrelated.slice(0, 8)}`);
  await sleep(150);
  assert.ok(!screen.text().slice(before).includes('unrelated subject'));
  await erase();

  // An unreadable session must not end attach.
  writeFileSync(path(id, 'meta.json'), 'broken');
  screen.type('/attach 0');
  await sleep(100);
  screen.type('\x03');
  await screen.done();
});

test('PTY does not treat an extension id argument as a session completion', async (t) => {
  const h = home(t);
  const { env, ok, extension } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  extension(
    'id.mjs',
    `export default api => api.registerCommand('ext', command => {
       command.argument('<id>', 'session ID').action(() => {});
     })`,
  );
  const screen = await attached(t, env, id);
  await screen.shows(`/attach ${id.slice(0, 8)}`, id);
  await erase(screen);
  const before = screen.text().length;
  screen.type(`/ext ${id.slice(0, 8)}`);
  await sleep(200);
  assert.ok(!screen.text().slice(before).includes(id));
  screen.type('\x03');
  await screen.done();
});

test('PTY completes option names, option values, and positionals', async (t) => {
  const h = home(t);
  const { env, fake, ok, idle, messages } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  mkdirSync(join(cwd, 'alpha'), { recursive: true });
  writeAgent(env.HOME, 'custom', '---\ndescription: Custom agent description\n---\nCustom.');
  h.extension(
    'options.mjs',
    `export default api => api.registerCommand('ext', command => {
       command.description('Extension options');
       command.option('--visible <value>', 'visible option description');
       command.addOption(command.createOption('--hidden', 'hidden option description').hideHelp());
       command.command('child').option('--child-option <value>', 'child option description');
     })`,
  );
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  ok(['send', other, 'parent subject']);
  await idle(other);
  const screen = await attached(t, env, id);

  await screen.shows('/ls --p', 'match parent and direct workers');
  await erase(screen);
  await screen.shows('/ls --h', 'display help for command');
  await erase(screen);
  const before = screen.text().length;
  await screen.shows('/ext --', 'visible option description');
  assert.doesNotMatch(screen.text().slice(before), /hidden option description/);
  await erase(screen);
  await screen.shows('/ext child --c', 'child option description');
  await erase(screen);
  await screen.shows('/new --a', 'agent to use');
  await erase(screen);

  await screen.shows('/ls --state i', 'idle');
  await erase(screen);
  await screen.shows('/ls --state idle w', 'waiting');
  await erase(screen);
  await screen.shows(`/ls --parent ${other.slice(0, 8)}`, 'parent subject');
  await erase(screen);
  await screen.shows('/new --agent cust', 'Custom agent description');
  await erase(screen);
  await screen.shows('/new --cwd al', 'alpha/');
  await erase(screen);
  await screen.shows('/models --refresh fau', 'faux');
  await erase(screen);

  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter submits complete option input on the first press', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const worker = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    h.path(worker, 'meta.json'),
    JSON.stringify({ ...h.json(worker, 'meta'), parentId: id }),
  );
  const screen = await attached(t, env, id);

  await runs(screen, '/ls --state idle', worker);
  await runs(screen, '/ls --all-typed-option', "unknown option '--all-typed-option'");
  await runs(screen, '/ls ', worker);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter submits a complete directory option', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  mkdirSync(join(cwd, 'alpha'), { recursive: true });
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  screen.type('/new --cwd alpha');
  await until(() => screen.text().slice(before).includes('/new --cwd alpha'));
  await sleep(100);
  screen.type('\r');
  let created = '';
  await until(() => {
    created = listedIds(ok(['ls'])).find((value) => value !== id) ?? '';
    return created !== '';
  }, 5000);
  assert.equal(h.json(created, 'meta').cwd, join(cwd, 'alpha'));
  await sleep(100);
  screen.type('\x03');
  await screen.done();
});

test('PTY submit trims ordinary trailing whitespace', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages, idle } = h;
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  screen.type("don't \r");
  await until(() => userTexts(messages(id)).includes("don't"));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ["don't"]);
  screen.type('\x03');
  await screen.done();
});

test('PTY command names are matched literally', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages, idle } = h;
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  const prompts: string[] = [];
  for (const command of [String.raw`/r\m`, '/"rm"']) {
    const other = ok(['new', '--model', 'faux/faux-1']).trim();
    const prompt = `${command} ${other}`;
    prompts.push(prompt);
    screen.type(`${prompt}\r`);
    await until(() => userTexts(messages(id)).includes(prompt));
    await idle(id);
    assert.ok(existsSync(h.path(other)), prompt);
  }
  assert.deepEqual(userTexts(messages(id)), prompts);
  screen.type('\x03');
  await screen.done();
});

test('PTY slash commands accept quoted arguments and reject unmatched quotes', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages, idle } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  const spaced = join(cwd, 'dir with space');
  mkdirSync(spaced, { recursive: true });
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/new --cwd "dir with space" --model faux/faux-1\r', 'Ctrl+C detach');
  const created = listedIds(ok(['ls', '--cwd', spaced]))[0];
  assert.ok(created);
  assert.equal(h.json(created, 'meta').cwd, spaced);
  assert.equal(h.json(created, 'meta').model, 'faux/faux-1');

  const count = listedIds(ok(['ls'])).length;
  await screen.shows('/new --cwd "x\r', 'Unmatched quote');
  assert.equal(listedIds(ok(['ls'])).length, count);
  assert.deepEqual(messages(created), []);

  const prompt = "/etc/foo doesn't work";
  screen.type(`${prompt}\r`);
  await until(() => userTexts(messages(created)).includes(prompt));
  await idle(created);
  assert.deepEqual(userTexts(messages(created)), [prompt]);
  screen.type('\x03');
  await screen.done();
});

test('PTY completes and runs a quoted directory containing spaces', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  const spaced = join(cwd, 'dir with space');
  mkdirSync(spaced, { recursive: true });
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/new --cwd "dir with', 'dir with space/');
  await screen.shows('\t', '/new --cwd "dir with space/"');
  screen.type('\r');
  let created = '';
  await until(() => {
    created = listedIds(ok(['ls', '--cwd', spaced]))[0] ?? '';
    return created !== '';
  });
  assert.equal(h.json(created, 'meta').cwd, spaced);
  screen.type('\x03');
  await screen.done();
});

test('PTY quoted trailing whitespace stays in the directory argument', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  const spaced = join(cwd, 'foo ');
  mkdirSync(spaced, { recursive: true });
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/new --cwd "foo "', '/new --cwd "foo "');
  await sleep(100);
  screen.type('\r');
  let created = '';
  await until(() => {
    created = listedIds(ok(['ls', '--cwd', spaced]))[0] ?? '';
    return created !== '';
  }, 2000);
  assert.equal(h.json(created, 'meta').cwd, spaced);
  screen.type('\x03');
  await screen.done();
});

for (const name of ['with space', 'quote"dir', "it's", 'back\\slash'])
  test(`PTY directory completion round-trips ${JSON.stringify(name)} and a nested child`, async (t) => {
    const h = home(t);
    const { env, fake, ok } = h;
    fake();
    const cwd = join(env.HOME, 'project');
    const directory = join(cwd, name, 'child');
    mkdirSync(directory, { recursive: true });
    const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
    const screen = await attached(t, env, id);
    await screen.shows('/new --cwd ', `${name}/`);
    screen.type('\t');
    const before = screen.text().length;
    screen.type('ch');
    await until(() => screen.text().slice(before).includes('child/'));
    screen.type('\t');
    screen.type('\r');
    let created = '';
    await until(() => {
      created = listedIds(ok(['ls', '--cwd', directory]))[0] ?? '';
      return created !== '';
    }, 2000);
    assert.equal(h.json(created, 'meta').cwd, directory);
    screen.type('\x03');
    await screen.done();
  });

test('PTY directory completion preserves plain listing behavior', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  for (const name of ['alpha', 'Beta', '.hidden', '.git'])
    mkdirSync(join(cwd, name), { recursive: true });
  writeFileSync(join(cwd, 'plain-file'), '');
  symlinkSync('alpha', join(cwd, 'link'), 'dir');
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  await screen.shows('/new --cwd ', 'alpha/');
  const output = screen.text().slice(before);
  const labels = ['.git/', '.hidden/', 'alpha/', 'Beta/', 'link/'].sort((a, b) =>
    a.localeCompare(b),
  );
  let position = -1;
  for (const label of labels) {
    const next = output.indexOf(label);
    assert.ok(next > position, `${label} missing or out of order in ${output}`);
    position = next;
  }
  assert.ok(!output.includes('plain-file'));
  await erase(screen);
  await screen.shows('/new --cwd B', 'Beta/');
  screen.type('\x03');
  await screen.done();
});

test('PTY attach expands home in path options and completed paths', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  const project = join(env.HOME, 'project');
  const spaced = join(env.HOME, 'my dir');
  const nested = join(spaced, 'child');
  const foo = join(env.HOME, 'foo');
  for (const directory of [project, nested, foo]) mkdirSync(directory, { recursive: true });
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', project]).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/ls --cwd ~/project\r', id);

  await screen.shows('/new --cwd ~/project\r', 'Ctrl+C detach');
  let created = '';
  await until(() => {
    created = listedIds(ok(['ls', '--cwd', project])).find((value) => value !== id) ?? '';
    return created !== '';
  });
  assert.equal(h.json(created, 'meta').cwd, project);

  await screen.shows('/new --cwd ~/my', 'my dir/');
  await screen.shows('\t', '~/my dir/');
  const beforeChild = screen.text().length;
  screen.type('ch');
  await until(() => screen.text().slice(beforeChild).includes('child/'));
  screen.type('\t');
  screen.type('\r');
  let completed = '';
  await until(() => {
    completed = listedIds(ok(['ls', '--cwd', nested]))[0] ?? '';
    return completed !== '';
  });
  assert.equal(h.json(completed, 'meta').cwd, nested);

  await screen.shows('/new --cwd ~//foo\r', 'Ctrl+C detach');
  let joined = '';
  await until(() => {
    joined = listedIds(ok(['ls', '--cwd', foo]))[0] ?? '';
    return joined !== '';
  }, 2000);
  assert.equal(h.json(joined, 'meta').cwd, foo);

  function homeIds() {
    return listedIds(ok(['ls', '--cwd', env.HOME]));
  }
  await screen.shows('/new --cwd ~\r', 'Ctrl+C detach');
  await until(() => homeIds().length === 1);
  await screen.shows('/new --cwd "~"\r', 'Ctrl+C detach');
  await until(() => homeIds().length === 2);
  for (const homeId of homeIds()) assert.equal(h.json(homeId, 'meta').cwd, env.HOME);
  screen.type('\x03');
  await screen.done();
});

test('PTY slash-terminated choices are not treated as directories', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  h.extension(
    'choice.mjs',
    `export default api => api.registerCommand('format', (command, ctx) => {
       command.addOption(command.createOption('--format <format>', 'output format').choices(['json/', 'xml']));
       command.action(options => ctx.print('ran ' + options.format));
     })`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/format --format json', 'json/');
  await screen.shows('\r', '/format --format json/');
  await screen.shows('\r', 'ran json/');
  screen.type('\x03');
  await screen.done();
});

test('PTY literal double dash prevents subcommand option completion', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  h.extension(
    'literal.mjs',
    `export default api => api.registerCommand('ext', (command, ctx) => {
       command.command('child')
         .option('--child-option <value>', 'child option description')
         .argument('[value]')
         .action(value => ctx.print('child ran ' + value));
     })`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await runs(screen, '/ext -- child --', 'child ran --');
  screen.type('\x03');
  await screen.done();
});

test('PTY caches agent completion until submit', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  function agent(description: string) {
    return writeAgent(env.HOME, 'custom', `---\ndescription: ${description}\n---\nCustom.`);
  }
  agent('First agent description');
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/new --agent cust', 'First agent description');
  await erase(screen);
  agent('Second agent description');
  await screen.shows('/new --agent cust', 'First agent description');
  await erase(screen);
  await screen.shows('/help\r', '//text');
  await screen.shows('/new --agent cust', 'Second agent description');
  await erase(screen);
  screen.type('\x03');
  await screen.done();
});

test('PTY new completes attached project agents after cwd', async (t) => {
  const h = home(t);
  const { env, fake, ok } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  const sub = join(cwd, 'sub');
  mkdirSync(sub, { recursive: true });
  writeAgent(cwd, 'custom', '---\ndescription: Session agent\n---\nCustom.');
  writeAgent(sub, 'nested', '---\ndescription: Nested agent\n---\nNested.');
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  await screen.shows('/new --cwd sub --agent ', 'Session agent');
  const completion = screen.text().slice(before);
  assert.ok(!completion.includes('Nested agent'));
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

test('PTY Enter submits input that is newer than the open menu', async (t) => {
  const { env, fake, ok, messages, events } = home(t);
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/r', 'Delete a session');
  await screen.shows('un\r', '/run only works in the shell');
  await screen.shows('/plan ', 'List plans');
  await screen.shows('l\r', "unknown command 'l'");
  await sleep(100);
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

test('PTY Enter submits while async argument completion is pending', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  wrapFlock(
    h,
    'stale-menu',
    'if test -e "$HOME/stale-menu-trigger" && test "$1" = "-x"; then : > "$HOME/stale-menu-ready"; fi',
  );
  const first = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const target = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  appendFileSync(
    path(target.id, 'events.jsonl'),
    lines({ type: 'user', text: 'stale menu switched' }),
  );
  const screen = await attached(t, env, first.id);
  await screen.shows('/attach', 'Attach to a session');
  const blocked = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  writeFileSync(path(blocked.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const held = holdDirectoryGate(t, path(blocked.id), env.HOME);
  await until(() => existsSync(held.ready));
  writeFileSync(join(env.HOME, 'stale-menu-trigger'), '');
  screen.type(' ');
  await until(() => existsSync(join(env.HOME, 'stale-menu-ready')));
  screen.type(`${target.id}\r`);
  const switched = await until(() => screen.text().includes('stale menu switched'), 1000).then(
    () => true,
    () => false,
  );
  await held.release();
  screen.type('\x03');
  await screen.done();
  assert.ok(switched, 'Enter confirmed the stale command menu instead of submitting');
});

test('PTY Enter submits while async option completion is pending', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const calls = join(env.HOME, 'option-calls');
  wrapFlock(
    h,
    'option-menu',
    `if test -e "$HOME/option-trigger" && test "$1" = "-x"; then
       echo $$ >> "$HOME/option-calls"
       : > "$HOME/option-ready"
     fi`,
  );
  const first = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const parent = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const screen = await attached(t, env, first.id);
  await screen.shows('/ls', 'List sessions');
  const blocked = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  writeFileSync(path(blocked.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const held = holdDirectoryGate(t, path(blocked.id), env.HOME);
  await until(() => existsSync(held.ready));
  writeFileSync(join(env.HOME, 'option-trigger'), '');
  screen.type(' --parent ');
  await until(() => existsSync(join(env.HOME, 'option-ready')));
  screen.type(`${parent.id}\r`);
  const submitted = await until(
    () => readFileSync(calls, 'utf8').trim().split('\n').length >= 2,
    1500,
  ).then(
    () => true,
    () => false,
  );
  await held.release();
  screen.type('\x03');
  await screen.done();
  assert.ok(submitted, 'Enter confirmed the stale option menu instead of running /ls');
});

test('PTY Enter submits while async directory completion is pending', async (t) => {
  const h = localHome(t);
  const { env } = h;
  const gate = join(env.HOME, 'directory-menu-gate');
  const ready = join(env.HOME, 'directory-menu-ready');
  env.DIRECTORY_MENU_GATE = gate;
  env.DIRECTORY_MENU_READY = ready;
  h.preload(`import { existsSync, writeFileSync } from 'node:fs';
    import fsp from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as sleep } from 'node:timers/promises';
    const original = fsp.readdir;
    fsp.readdir = async function (...args) {
      const gate = process.env.DIRECTORY_MENU_GATE;
      if (gate && existsSync(gate) && args[0] === process.env.HOME) {
        writeFileSync(process.env.DIRECTORY_MENU_READY, '');
        while (existsSync(gate)) await sleep(10);
      }
      return original(...args);
    };
    syncBuiltinESMExports();`);
  mkdirSync(join(env.HOME, 'alpha'));
  const first = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const screen = await attached(t, env, first.id);
  await screen.shows('/new --cwd a', 'alpha/');
  writeFileSync(gate, '');
  screen.type('l');
  await until(() => existsSync(ready));
  screen.type('pha\r');
  let created = '';
  const submitted = await until(() => {
    created = readdirSync(h.path('')).find((id) => id !== first.id && !id.startsWith('.')) ?? '';
    return created !== '';
  }, 3000).then(
    () => true,
    () => false,
  );
  rmSync(gate, { force: true });
  screen.type('\x03');
  await screen.done();
  assert.ok(submitted, 'Enter confirmed the stale directory menu instead of running /new');
  assert.equal(h.json(created, 'meta').cwd, join(env.HOME, 'alpha'));
});

for (const key of ['\r', '\t'])
  test(`PTY stale menu preserves newer input for ${key === '\r' ? 'Enter' : 'Tab'}`, async (t) => {
    const h = localHome(t);
    const { env, path } = h;
    const first = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
    const target = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
    appendFileSync(
      path(target.id, 'events.jsonl'),
      lines({ type: 'user', text: 'stale menu switched' }),
    );
    const refresh = holdEditorRefresh(h, { text: `/attach ${target.id}` });
    wrapFlock(
      h,
      'stale-refresh',
      'if test -e "$HOME/stale-refresh-trigger" && test "$1" = "-x"; then : > "$HOME/stale-refresh-ready"; fi',
    );
    const screen = await attached(t, env, first.id);
    await screen.shows('/a', 'List effective agents');
    await screen.shows('\x1b[B', '→ attach');
    const blocked = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
    writeFileSync(path(blocked.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
    const held = holdDirectoryGate(t, path(blocked.id), env.HOME);
    await until(() => existsSync(held.ready));
    writeFileSync(join(env.HOME, 'stale-refresh-trigger'), '');
    screen.type(`ttach ${target.id}`);
    await until(() => existsSync(join(env.HOME, 'stale-refresh-ready')));
    const typed = await refresh.input.waitFor((event) => event.text === `/attach ${target.id}`);
    const width = `/attach ${target.id}`.length;
    writeFileSync(refresh.arm, '');
    screen.type('\x02');
    const left = await refresh.input.waitFor(
      (event) => event.key === '\x02' && event.token > typed.token && event.col === width - 1,
    );
    screen.type('\x06');
    await refresh.input.waitFor(
      (event) => event.key === '\x06' && event.token > left.token && event.col === width,
    );
    await held.release();
    await until(() => existsSync(refresh.ready));
    if (key === '\t') {
      screen.type('\t');
      await refresh.input.waitFor((event) => event.key === '\t');
      screen.type('\r');
    } else screen.type('\r');
    const switched = await until(() => screen.text().includes('stale menu switched'), 5000).then(
      () => true,
      () => false,
    );
    rmSync(refresh.gate, { force: true });
    screen.type('\x03');
    await screen.done();
    assert.ok(switched, 'the old menu replaced the newer input');
  });

for (const outcome of ['fail', 'abort', 'null'] as const)
  test(`PTY Enter submits after a refresh that returns ${outcome}`, async (t) => {
    const h = home(t);
    const { env, fake, ok, messages, idle } = h;
    fake();
    const id = ok(['new', '--model', 'faux/faux-1']).trim();
    const refresh = holdRefreshOutcome(h, outcome);
    const screen = await attached(t, env, id);
    await screen.shows('/a', 'List effective agents');
    writeFileSync(refresh.outcomeArm, '');
    screen.type('b');
    await until(() => existsSync(refresh.outcomeReady));
    const typed = await refresh.input.waitFor((event) => event.text === '/ab');
    writeFileSync(refresh.refreshArm, '');
    screen.type('\x02');
    const left = await refresh.input.waitFor(
      (event) => event.key === '\x02' && event.token > typed.token && event.col === 2,
    );
    screen.type('\x06');
    await refresh.input.waitFor(
      (event) => event.key === '\x06' && event.token > left.token && event.col === 3,
    );
    if (outcome !== 'abort') rmSync(refresh.outcomeGate, { force: true });
    await until(() => existsSync(refresh.refreshReady));
    screen.type('\r');
    const sent = await until(() => userTexts(messages(id)).length === 1, 5000).then(
      () => true,
      () => false,
    );
    rmSync(refresh.outcomeGate, { force: true });
    rmSync(refresh.refreshGate, { force: true });
    screen.type('\x03');
    await screen.done();
    await idle(id);
    assert.ok(sent, `the old menu consumed Enter after a ${outcome} refresh`);
    assert.deepEqual(userTexts(messages(id)), ['/ab']);
  });

test('PTY Enter submits identical text on a newer line', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages, idle } = h;
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const refresh = holdEditorRefresh(h, { line: 1 });
  const screen = await attached(t, env, id);
  await screen.shows('/a', 'List effective agents');
  screen.type('\x1b');
  await refresh.input.waitFor(
    (event) => event.key === '\x1b' && event.line === 0 && event.col === 2 && !event.menu,
  );
  screen.type('\n');
  await refresh.input.waitFor(
    (event) => event.key === '\n' && event.text === '/a\n' && event.line === 1 && event.col === 0,
  );
  screen.type('/a');
  await refresh.input.waitFor(
    (event) => event.text === '/a\n/a' && event.line === 1 && event.col === 2 && !event.menu,
  );
  screen.type('\x1b');
  await refresh.input.waitFor((event) => event.key === '\x1b' && event.line === 1);
  screen.type('\x01');
  await refresh.input.waitFor((event) => event.key === '\x01' && event.col === 0);
  screen.type('\x02');
  await refresh.input.waitFor((event) => event.key === '\x02' && event.line === 0);
  await screen.shows('\t', 'List effective agents');
  writeFileSync(refresh.arm, '');
  screen.type('\x06');
  await until(() => existsSync(refresh.ready));
  screen.type('\x05');
  await refresh.input.waitFor(
    (event) => event.key === '\x05' && event.line === 1 && event.col === 2,
  );
  screen.type('\r');
  const sent = await until(() => userTexts(messages(id)).length === 1, 5000).then(
    () => true,
    () => false,
  );
  rmSync(refresh.gate, { force: true });
  screen.type('\x03');
  await screen.done();
  await idle(id);
  assert.ok(sent, 'Enter was consumed by the menu from the other line');
  assert.deepEqual(userTexts(messages(id)), ['/a\n/a']);
});

test('PTY retries a failed session listing after metadata is repaired', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    path(other, 'meta.json'),
    JSON.stringify({ ...h.json(other, 'meta'), parentId: id }),
  );
  writeFileSync(
    path(other, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'recovered subject' }] })}\n`,
  );
  const meta = readFileSync(path(other, 'meta.json'), 'utf8');
  const input = recordEditorInput(h);
  const arm = join(env.HOME, 'retry-arm');
  const ready = join(env.HOME, 'retry-ready');
  const requests = join(env.HOME, 'retry-requests');
  env.RETRY_ARM = arm;
  env.RETRY_REQUESTS = requests;
  env.RETRY_READY = ready;
  env.RETRY_TUI = new URL(
    '../node_modules/@earendil-works/pi-tui/dist/index.js',
    import.meta.url,
  ).href;
  h.preload(`import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    const { Editor } = await import(process.env.RETRY_TUI);
    ${input.source}
    const original = Editor.prototype.runAutocompleteRequest;
    Editor.prototype.runAutocompleteRequest = async function (
      requestId, controller, snapshotText, snapshotLine, snapshotCol, options
    ) {
      const result = await original.call(this, requestId, controller, snapshotText, snapshotLine, snapshotCol, options);
      if (snapshotText.startsWith('/attach ') && existsSync(process.env.RETRY_ARM)) {
        appendFileSync(process.env.RETRY_REQUESTS, snapshotText + '\\n');
        if (snapshotText === '/attach ') writeFileSync(process.env.RETRY_READY, '');
      }
      return result;
    };`);
  const screen = await attached(t, env, id);
  writeFileSync(path(other, 'meta.json'), 'broken');
  writeFileSync(arm, '');
  screen.type('/attach ');
  await until(() => existsSync(ready));
  writeFileSync(path(other, 'meta.json'), meta);
  screen.type(other[0]);
  await input.waitFor((event) => event.key === other[0] && event.text === `/attach ${other[0]}`);
  await until(
    () =>
      existsSync(requests) &&
      readFileSync(requests, 'utf8').split('\n').includes(`/attach ${other[0]}`),
    5000,
  );
  const recovered = await until(() => screen.text().includes('recovered subject'), 5000).then(
    () => true,
    () => false,
  );
  screen.type('\x03');
  await screen.done();
  assert.ok(recovered, 'the failed lookup remained cached until submit');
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

test('PTY detaches while a footer directory gate is held', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const parent = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = createSession({ cwd: env.HOME }, parent);
  const screen = await attached(t, env, parent.id);
  writeFileSync(
    path(worker.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const held = holdDirectoryGate(t, path(worker.id), env.HOME);
  let done: Promise<void> | undefined;
  try {
    await until(() => existsSync(held.ready));
    await sleep(1200);
    screen.type('\x03');
    done = screen.done();
    const detached = await Promise.race([done.then(() => true), sleep(500).then(() => false)]);
    assert.ok(detached, 'Ctrl+C did not detach before the directory gate was released');
  } finally {
    await held.release();
    await done;
  }
});

test('PTY Ctrl+C detaches from a locked rm without deleting or leaking flock', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  wrapFlock(
    h,
    'rm-detach',
    `if test -e "$HOME/rm-detach-trigger" && test "$1" = "-x"; then
       echo $$ > "$HOME/rm-detach-pid"
       : > "$HOME/rm-detach-ready"
     fi`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  const held = holdDirectoryGate(t, path(other), env.HOME);
  const trigger = join(env.HOME, 'rm-detach-trigger');
  const ready = join(env.HOME, 'rm-detach-ready');
  let done: Promise<void> | undefined;
  let detached = false;
  try {
    await until(() => existsSync(held.ready));
    writeFileSync(trigger, '');
    screen.type(`/rm ${other}\r`);
    await until(() => existsSync(ready));
    screen.type('\x03');
    done = screen.done();
    detached = await Promise.race([done.then(() => true), sleep(500).then(() => false)]);
    if (detached) {
      const helper = Number(readFileSync(join(env.HOME, 'rm-detach-pid'), 'utf8'));
      assert.throws(() => process.kill(helper, 0), { code: 'ESRCH' });
    }
  } finally {
    await held.release();
    await done;
  }
  assert.ok(detached, 'Ctrl+C did not detach before the rm directory gate was released');
  assert.ok(existsSync(path(other)));
});

test('PTY Ctrl+C detaches from an extension command that never settles', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.extension(
    'stuck.mjs',
    `import { writeFileSync } from 'node:fs';
     export default api => api.registerCommand('stuck', command => {
       command.action(() => {
         writeFileSync(process.env.HOME + '/stuck-ready', '');
         return new Promise(() => {});
       });
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  screen.type('/stuck\r');
  await until(() => existsSync(join(env.HOME, 'stuck-ready')));
  screen.type('\x03');
  const done = screen.done();
  const detached = await Promise.race([done.then(() => true), sleep(500).then(() => false)]);
  assert.ok(detached, 'Ctrl+C waited for the extension command');
  await done;
});

test('PTY detach cancels an abort-time extension switch', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.extension(
    'late-switch.mjs',
    `import { writeFileSync } from 'node:fs';
     export default api => api.registerCommand('late-switch', (command, ctx) => {
       command.argument('<id>').action(async id => {
         writeFileSync(process.env.HOME + '/late-switch-ready', '');
         await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
         await ctx.attach(id);
       });
     });`,
  );
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/faux-2']).trim();
  const screen = await attached(t, env, first);
  screen.type(`/late-switch ${second}\r`);
  await until(() => existsSync(join(env.HOME, 'late-switch-ready')));
  screen.type('\x03');
  const done = screen.done();
  const detached = await Promise.race([done.then(() => true), sleep(300).then(() => false)]);
  if (!detached) screen.type('\x03');
  await done;
  assert.ok(detached, 'Ctrl+C switched sessions instead of detaching');
});

for (const input of ['/attach ', '/ls --parent '])
  test(`PTY detaches during contended completion for ${input.trim()}`, async (t) => {
    const h = localHome(t);
    const { env, path } = h;
    wrapFlock(
      h,
      'completion',
      `if test -e "$HOME/completion-trigger" && test "$1" = "-x"; then
         echo $$ > "$HOME/completion-pid"
         : > "$HOME/completion-ready"
       fi`,
    );
    const parent = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
    const screen = await attached(t, env, parent.id);
    const worker = createSession({ cwd: env.HOME }, parent);
    writeFileSync(path(worker.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
    const held = holdDirectoryGate(t, path(worker.id), env.HOME);
    const trigger = join(env.HOME, 'completion-trigger');
    const ready = join(env.HOME, 'completion-ready');
    let done: Promise<void> | undefined;
    let detached = false;
    try {
      await until(() => existsSync(held.ready));
      writeFileSync(trigger, '');
      screen.type(input);
      await until(() => existsSync(ready));
      screen.type('\x03');
      done = screen.done();
      detached = await Promise.race([done.then(() => true), sleep(500).then(() => false)]);
      if (detached) {
        const lookup = Number(readFileSync(join(env.HOME, 'completion-pid'), 'utf8'));
        assert.throws(() => process.kill(lookup, 0), { code: 'ESRCH' });
      }
    } finally {
      await held.release();
      await done;
    }
    assert.ok(detached, 'Ctrl+C did not detach before the directory gate was released');
  });

test('PTY footer finishes a slow check during continuous transcript appends', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  wrapFlock(
    h,
    'slow-footer',
    'if test -e "$HOME/slow-footer" && test "$1" = "-n"; then sleep 0.02; fi',
  );
  const parent = createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const screen = await attached(t, env, parent.id);
  const releases = Array.from({ length: 25 }, () => {
    const worker = createSession({ cwd: env.HOME }, parent);
    writeFileSync(
      path(worker.id, 'status.json'),
      JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
    );
    return holdRunnerLock(t, path(worker.id, 'lock'));
  });
  const before = screen.text().length;
  writeFileSync(join(env.HOME, 'slow-footer'), '');
  let appending = true;
  const appender = (async () => {
    while (appending) {
      appendFileSync(path(parent.id, 'events.jsonl'), lines({ type: 'text_delta', delta: 'x' }));
      await sleep(10);
    }
  })();
  try {
    await waitFooter(screen, 'waiting', before);
  } finally {
    appending = false;
    await appender;
    for (const release of releases) release();
  }
  screen.type('\x03');
  await screen.done();
});

test('PTY resolves relative paths from the session directory', async (t) => {
  const h = home(t);
  const { env, fake, ok, json } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  const sub = join(cwd, 'sub');
  writeAgents(sub, 'Rules');
  writeAgent(sub, 'local', 'Local.');
  writeSkill(sub, 'tidy', '---\nname: tidy\ndescription: Tidy up\n---\nTidy.');
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const parent = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(h.path(id, 'meta.json'), JSON.stringify({ ...json(id, 'meta'), parentId: parent }));
  const screen = await attached(t, env, id);
  await screen.shows(`/ls --parent ${parent} --cwd .\r`, id);
  await screen.shows('/agents --cwd sub\r', 'sub/.agents/agents/local.md');
  await screen.shows('/skills --cwd sub\r', 'sub/.agents/skills/tidy/SKILL.md');
  await screen.shows('/instructions --cwd sub\r', 'sub/AGENTS.md');
  await screen.shows('/new --cwd sub\r', 'Ctrl+C detach');
  screen.type('\x03');
  await screen.done();
  const [created] = ok(['ls', '--cwd', sub]).split('\t');
  assert.equal(json(created, 'meta').cwd, sub);
});

test('PTY extension commands use attach context and shared completion kinds', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages } = h;
  fake();
  h.extension(
    'jump.mjs',
    `import { withCompletionKind } from 'slopq';
     export default api => api.registerCommand('jump', (command, ctx) => {
       command.description('Jump to a session')
         .addArgument(withCompletionKind(command.createArgument('<id>', 'session ID'), 'related-session'))
         .action(id => ctx.attach(id));
     });`,
  );
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/faux-2']).trim();
  writeFileSync(
    h.path(second, 'meta.json'),
    JSON.stringify({ ...h.json(second, 'meta'), parentId: first }),
  );
  const screen = await attached(t, env, first);
  await screen.shows(`/jump ${second.slice(0, 8)}`, second);
  await screen.shows('\t', `/jump ${second}`);
  await screen.shows('\r', 'faux/faux-2');
  assert.deepEqual(messages(first), []);
  assert.deepEqual(messages(second), []);
  screen.type('\x03');
  await screen.done();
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
  assert.match(help, /\/attach <id> +Attach to a session/);
  assert.match(help, /\/login \[options\] <provider> +Sign in to a provider/);
  assert.match(help, /\/greet <name> +Print a greeting/);
  assert.match(help, /\/\/text +Send \/text/);
  assert.match(help, /\/rm <id> +Delete a session and its workers/);
  assert.match(help, /\/help \[command\] +List commands/);
  assert.doesNotMatch(help, /only works in the shell|\/send/);

  for (const [command, usage, description] of [
    ['new', 'Usage: slopq new [options]', 'Create a session'],
    ['greet', 'Usage: slopq greet [options] <name>', 'Print a greeting'],
  ]) {
    const beforeHelp = screen.text().length;
    await screen.shows(`/help ${command}\r`, usage);
    const output = screen.text().slice(beforeHelp);
    assert.ok(output.includes(description), output);
  }
  const beforeCompletion = screen.text().length;
  screen.type('/help n');
  await sleep(200);
  assert.doesNotMatch(screen.text().slice(beforeCompletion), /Create a session|Usage:/);
  await erase(screen);
  await screen.shows('/help send\r', '/send only works in the shell');
  await screen.shows('/help missing\r', "Unknown command 'missing'");
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});
