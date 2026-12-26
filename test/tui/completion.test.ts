import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createSession } from '../../src/session.ts';
import { tokenize } from '../../src/tui/completion.ts';
import {
  attached,
  attachFixture,
  erase,
  holdDirectoryGate,
  listedIds,
  userTexts,
  wrapFlock,
} from '../support/attach-helpers.ts';
import { authPath, writeAuth } from '../support/auth-fixture.ts';
import { createdSession, happens, home, localHome, until, writeAgent } from '../support/home.ts';
import { emptyPlan, writePlan } from '../support/plan-fixture.ts';
import { lines } from '../support/transcript-fixture.ts';

type EditorInputEvent = {
  key: string;
  text: string;
  line: number;
  col: number;
  token: number;
  menu: boolean;
};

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
      });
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
    '../../node_modules/@earendil-works/pi-tui/dist/index.js',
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
    OUTCOME_TUI: new URL('../../node_modules/@earendil-works/pi-tui/dist/index.js', import.meta.url)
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

async function runs(screen: Awaited<ReturnType<typeof attached>>, input: string, output: string) {
  const before = screen.text().length;
  screen.type(input);
  await until(() => screen.text().slice(before).includes(input.trimEnd()));
  // Complete input and literal `--` open no menu, so let completion settle before Enter.
  await sleep(100);
  screen.type('\r');
  await until(() => screen.text().slice(before).includes(output));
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
  const screen = await attached(t, env, id);
  await screen.shows('/agents\r', 'orchestrator');
  await screen.shows('/skills\r', 'tidy/SKILL.md');
  await screen.shows('/instructions\r', 'project/AGENTS.md');
  await screen.shows('/pla', 'List and read plans');
  await screen.shows('\t', '/plans ');
  await screen.shows('\r', 'No plans in');
  await screen.shows('/instr', 'List AGENTS.md files');
  await screen.shows('\r', 'project/AGENTS.md');
  assert.deepEqual(userTexts(messages(id)), []);

  for (const command of ['//ls', '//help']) {
    screen.type(command);
    // A literal // command opens no menu; let completion settle before Enter.
    await sleep(200);
    screen.type('\r');
    await until(() => userTexts(messages(id)).length === (command === '//ls' ? 1 : 2));
    await idle(id);
  }
  assert.deepEqual(userTexts(messages(id)), ['/ls', '/help']);
  screen.type('\x03');
  await screen.done();
});

test('PTY completes arguments without changing what Enter runs', async (t) => {
  const h = home(t);
  const { env, ok, path, messages, events, idle } = h;
  h.fake();
  attachFixture(h);
  h.extension(
    'subcommand.mjs',
    `export default api => api.registerCommand('ext', (command, ctx) => {
       command.command('get').description('Read a thing').argument('<id>').action(() => {});
       command.command('ls').description('List things').action(() => ctx.print('listed'));
     })`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  h.setParent(id, other);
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

  for (const name of ['login', 'logout', 'models']) {
    await screen.shows(`/${name} fak`, 'Fake');
    await screen.shows('\t', `/${name} fake`);
    await erase(screen);
  }
  await screen.shows('/ext ', 'Read a thing');
  await erase(screen);
  await screen.shows('/ext l', 'List things');
  // The argument is complete, so one Enter runs it.
  screen.type('s');
  // A complete subcommand closes the menu; let completion settle before Enter.
  await sleep(100);
  await screen.shows('\r', 'listed');

  // A space opens the menu for the next optional argument, with the attached session first.
  await screen.shows('/clear ', 'other subject');
  screen.type('\r');
  await sleep(150);
  assert.equal(cleared(id), 0);
  screen.type('\r');
  await until(() => cleared(id) === 1);
  assert.equal(cleared(other), 0);
  await idle(id);

  // A second Tab opens the same menu after Tab completed the command name.
  await erase(screen);
  await screen.shows('/clea', 'Clear model history');
  await screen.shows('\t', '/clear ');
  await screen.shows('\t', 'other subject');
  screen.type('\r');
  await sleep(150);
  assert.equal(cleared(id), 1);
  screen.type('\r');
  await until(() => cleared(id) === 2);
  assert.equal(cleared(other), 0);
  await idle(id);

  // Esc closes the menu, so Enter runs the command with its default attached session.
  await erase(screen);
  await screen.shows('/clear ', 'other subject');
  screen.type('\x1b');
  await sleep(100);
  screen.type('\r');
  await until(() => cleared(id) === 3);
  assert.equal(cleared(other), 0);
  await idle(id);

  // The same default keeps the parent uncompacted from a worker session.
  await erase(screen);
  await screen.shows('/compac', 'Compact session history');
  await screen.shows('\t', '/compact ');
  await screen.shows('\t', 'other subject');
  screen.type('\r');
  await sleep(150);
  assert.equal(existsSync(path(other, 'extension-data/compaction.json')), false);
  await screen.shows('\r', `Nothing to compact in ${id}`);
  assert.equal(existsSync(path(other, 'extension-data/compaction.json')), false);

  for (const name of ['attach', 'last', 'clear', 'compact']) {
    const before = screen.text().length;
    screen.type(`/${name} ${unrelated.slice(0, 8)}`);
    await sleep(150);
    assert.ok(!screen.text().slice(before).includes('unrelated subject'), name);
    await erase(screen);
  }
  await screen.shows(`/ls --parent ${unrelated.slice(0, 8)}`, 'unrelated subject');
  await erase(screen);

  await screen.shows('/att', 'Attach to a session');
  await screen.shows('\t', '/attach ');
  await screen.shows('\t', 'other subject');
  await erase(screen);
  for (const name of ['clear', 'compact', 'interrupt', 'last', 'attach']) {
    await screen.shows(`/${name} ${other.slice(0, 8)}`, 'other subject');
    await screen.shows('\t', `/${name} ${other}`);
    if (name !== 'attach') await erase(screen);
  }
  // A completed ID closes the menu; let completion settle before Enter.
  await sleep(100);
  await screen.switches('\r', 'other subject');
  assert.ok(!existsSync(join(env.HOME, 'fetch-log')));
  assert.ok(!existsSync(authPath(env)));
  assert.deepEqual(messages(id), []);

  // From the parent, both commands offer the parent first and then its worker.
  for (const name of ['attach', 'last']) {
    const prefix = name === 'attach' ? `/${name} ` : `/${name} ${other.slice(0, 8)}`;
    // The transcript has the subject too, but only the menu puts two spaces before it.
    await screen.shows(prefix, '  other subject');
    await screen.shows('\t', `/${name} ${other}`);
    await erase(screen);
    await screen.shows(`/${name} ${id.slice(0, 8)}`, id);
    await erase(screen);
  }
  const before = screen.text().length;
  screen.type(`/attach ${unrelated.slice(0, 8)}`);
  await sleep(150);
  assert.ok(!screen.text().slice(before).includes('unrelated subject'));
  await erase(screen);

  // An unreadable session must not end attach.
  writeFileSync(path(id, 'meta.json'), 'broken');
  screen.type('/attach 0');
  // Let the broken-metadata completion run before detaching.
  await sleep(100);
  screen.type('\x03');
  await screen.done();
});

test('PTY does not treat an extension id argument as a session completion', async (t) => {
  const h = home(t);
  const { env, ok, extension } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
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

  await screen.shows('/ls --state i', '→ idle');
  await erase(screen);
  await screen.shows('/ls --state idle w', 'waiting');
  await erase(screen);
  await screen.shows(`/ls --parent ${other.slice(0, 8)}`, 'parent subject');
  await erase(screen);
  await screen.shows('/new --agent cust', 'Custom agent description');
  await erase(screen);
  await screen.shows('/new --cwd al', 'alpha/');
  await erase(screen);
  await screen.shows('/models --refresh fau', '→ faux');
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
  h.setParent(worker, id);
  h.markUsed(id);
  h.markUsed(worker);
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
  h.markUsed(id);
  const known = new Set([id]);
  const screen = await attached(t, env, id);
  await screen.shows('/new --cwd alpha', '/new --cwd alpha');
  // A complete directory closes the menu; let completion settle before Enter.
  await sleep(100);
  await screen.switches('\r');
  const created = createdSession(h, known);
  assert.equal(h.json(created, 'meta').cwd, join(cwd, 'alpha'));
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
  for (const command of [String.raw`/l\s`, '/"ls"']) {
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
  h.markUsed(id);
  const known = new Set([id]);
  const screen = await attached(t, env, id);
  await screen.switches('/new --cwd "dir with space" --model faux/faux-1\r');
  const created = createdSession(h, known);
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
  h.markUsed(id);
  const known = new Set([id]);
  const screen = await attached(t, env, id);
  await screen.shows('/new --cwd "dir with', 'dir with space/');
  await screen.shows('\t', '/new --cwd "dir with space/"');
  await screen.switches('\r');
  const created = createdSession(h, known);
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
  h.markUsed(id);
  const known = new Set([id]);
  const screen = await attached(t, env, id);
  await screen.shows('/new --cwd "foo "', '/new --cwd "foo "');
  // Let the quoted directory completion finish before Enter.
  await sleep(100);
  await screen.switches('\r');
  const created = createdSession(h, known);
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
    h.markUsed(id);
    const known = new Set([id]);
    const screen = await attached(t, env, id);
    await screen.shows('/new --cwd ', `${name}/`);
    screen.type('\t');
    const before = screen.text().length;
    screen.type('ch');
    await until(() => screen.text().slice(before).includes('child/'));
    screen.type('\t');
    await screen.switches('\r');
    const created = createdSession(h, known);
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
  h.markUsed(id);
  const known = new Set([id]);
  const screen = await attached(t, env, id);
  await screen.shows('/ls --cwd ~/project\r', id);

  await screen.switches('/new --cwd ~/project\r');
  const created = createdSession(h, known);
  assert.equal(h.json(created, 'meta').cwd, project);

  await screen.shows('/new --cwd ~/my', 'my dir/');
  await screen.shows('\t', '~/my dir/');
  const beforeChild = screen.text().length;
  screen.type('ch');
  await until(() => screen.text().slice(beforeChild).includes('child/'));
  screen.type('\t');
  await screen.switches('\r');
  const completed = createdSession(h, known);
  assert.equal(h.json(completed, 'meta').cwd, nested);

  await screen.switches('/new --cwd ~//foo\r');
  const joined = createdSession(h, known);
  assert.equal(h.json(joined, 'meta').cwd, foo);

  function homeIds() {
    return listedIds(ok(['ls', '--cwd', env.HOME]));
  }
  await screen.switches('/new --cwd ~\r');
  const firstHomeId = createdSession(h, known);
  assert.deepEqual(homeIds(), []);
  h.markUsed(firstHomeId);
  assert.equal(homeIds().length, 1);
  await screen.switches('/new --cwd "~"\r');
  const secondHomeId = createdSession(h, known);
  assert.equal(homeIds().length, 1);
  h.markUsed(secondHomeId);
  assert.equal(homeIds().length, 2);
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
  await screen.shows('/help\r', 'List commands');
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
  // A shell command name opens no menu; let completion settle before Enter.
  await sleep(100);
  await screen.shows('\r', '/run only works in the shell');
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter submits input that is newer than the open menu', async (t) => {
  const { env, fake, ok, messages, events, extension, markUsed } = home(t);
  fake();
  extension(
    'subcommand.mjs',
    `export default api => api.registerCommand('ext', command => {
       command.command('ls').description('List things').action(() => {});
       command.command('get').description('Read a thing').argument('<id>').action(() => {});
     })`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  markUsed(id);
  const screen = await attached(t, env, id);
  await screen.shows('/l', 'List sessions');
  await screen.shows('s\r', id);
  await screen.shows('/ext ', 'List things');
  await screen.shows('l\r', "unknown command 'l'");
  await screen.shows('/i', 'Interrupt the active run');
  screen.type('nterrupt\r');
  await screen.shows('/c', 'Clear model history');
  screen.type('x\r');
  await until(() => userTexts(messages(id)).length === 1);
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
  const first = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const target = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  appendFileSync(
    path(target.id, 'events.jsonl'),
    lines({ type: 'user', text: 'stale menu switched' }),
  );
  const screen = await attached(t, env, first.id);
  await screen.shows('/attach', 'Attach to a session');
  const blocked = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  writeFileSync(path(blocked.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const held = holdDirectoryGate(t, path(blocked.id), env.HOME);
  await until(() => existsSync(held.ready));
  writeFileSync(join(env.HOME, 'stale-menu-trigger'), '');
  screen.type(' ');
  await until(() => existsSync(join(env.HOME, 'stale-menu-ready')));
  screen.type(`${target.id}\r`);
  const switched = await happens(() => screen.text().includes('stale menu switched'));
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
  const first = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const screen = await attached(t, env, first.id);
  await screen.shows('/ls', 'List sessions');
  const blocked = await createSession({}, parent);
  writeFileSync(path(blocked.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const held = holdDirectoryGate(t, path(blocked.id), env.HOME);
  await until(() => existsSync(held.ready));
  writeFileSync(join(env.HOME, 'option-trigger'), '');
  screen.type(' --parent ');
  await until(() => existsSync(join(env.HOME, 'option-ready')));
  screen.type(`${parent.id}\r`);
  const submitted = await until(
    () => readFileSync(calls, 'utf8').trim().split('\n').length >= 2,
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
  const first = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const screen = await attached(t, env, first.id);
  await screen.shows('/new --cwd a', 'alpha/');
  writeFileSync(gate, '');
  screen.type('l');
  await until(() => existsSync(ready));
  const submitted = await screen.switches('pha\r').then(
    () => true,
    () => false,
  );
  rmSync(gate, { force: true });
  screen.type('\x03');
  await screen.done();
  assert.ok(submitted, 'Enter confirmed the stale directory menu instead of running /new');
  const created = createdSession(h, new Set([first.id]));
  assert.equal(h.json(created, 'meta').cwd, join(env.HOME, 'alpha'));
});

for (const key of ['\r', '\t'])
  test(`PTY stale menu preserves newer input for ${key === '\r' ? 'Enter' : 'Tab'}`, async (t) => {
    const h = localHome(t);
    const { env, path } = h;
    const first = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
    const target = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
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
    const blocked = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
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
    const switched = await happens(() => screen.text().includes('stale menu switched'));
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
    const sent = await happens(() => userTexts(messages(id)).length === 1);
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
  const sent = await happens(() => userTexts(messages(id)).length === 1);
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
  h.setParent(other, id);
  h.markUsed(id);
  h.markUsed(other);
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
    '../../node_modules/@earendil-works/pi-tui/dist/index.js',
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
  );
  const recovered = await happens(() => screen.text().includes('recovered subject'));
  screen.type('\x03');
  await screen.done();
  assert.ok(recovered, 'the failed lookup remained cached until submit');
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
    const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
    const screen = await attached(t, env, parent.id);
    const worker = await createSession({ cwd: env.HOME }, parent);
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

test('PTY extension commands use attach context and shared completion kinds', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages } = h;
  fake();
  h.extension(
    'jump.mjs',
    `import { withCompletion } from 'slopq';
     export default api => api.registerCommand('jump', (command, ctx) => {
       command.description('Jump to a session')
         .addArgument(withCompletion(command.createArgument('<id>', 'session ID'), 'related-session'))
         .action(id => ctx.attach(id));
     });`,
  );
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/faux-2']).trim();
  h.setParent(second, first);
  h.markUsed(first);
  h.markUsed(second);
  const screen = await attached(t, env, first);
  await screen.shows(`/jump ${second.slice(0, 8)}`, second);
  await screen.shows('\t', `/jump ${second}`);
  await screen.shows('\r', 'faux/faux-2');
  assert.deepEqual(messages(first), []);
  assert.deepEqual(messages(second), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY extension function completions receive earlier positional values', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.extension(
    'picker.mjs',
    `import { withCompletion } from 'slopq';
     export default api => {
       api.registerCommand('pick', (command, ctx) => {
         command.description('Pick values')
           .addArgument(withCompletion(command.createArgument('<first>', 'first'), () => [
             { value: 'alpha', description: 'Alpha option' },
             { value: 'beta', description: 'Beta option' },
           ]))
           .addArgument(withCompletion(command.createArgument('<second>', 'second'), async ([first]) => {
             await Promise.resolve();
             return first === 'alpha'
               ? [{ value: 'one', description: 'Alpha one' }]
               : [{ value: 'two', description: 'Beta two' }];
           }))
           .action((first, second) => ctx.print('ran ' + first + ' ' + second));
       });
       api.registerCommand('many', command => {
         command.description('Many values')
           .addArgument(withCompletion(command.createArgument('<first>', 'first'), () => [{ value: 'a' }]))
           .addArgument(withCompletion(command.createArgument('<rest...>', 'rest'), values => [{ value: 'n' + values.length }]));
       });
     };`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/pick ', 'Alpha option');
  await screen.shows('alpha ', 'Alpha one');
  await erase(screen);
  await screen.shows('/pick beta ', 'Beta two');
  await erase(screen);
  await screen.shows('/many a ', 'n1');
  screen.type('\x03');
  await screen.done();
});

test('PTY completion functions that throw or hang do not end or block attach', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.extension(
    'bad-completion.mjs',
    `import { withCompletion } from 'slopq';
     export default api => {
       api.registerCommand('boom', command => {
         command.description('Throws')
           .addArgument(withCompletion(command.createArgument('[value]', 'value'), () => {
             throw new Error('boom');
           }));
       });
       api.registerCommand('hang', command => {
         command.description('Hangs')
           .addArgument(withCompletion(command.createArgument('[value]', 'value'), () => new Promise(() => {})));
       });
     };`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  screen.type('/boom ');
  await sleep(150);
  await erase(screen);
  screen.type('/hang ');
  await sleep(150);
  await erase(screen);
  await screen.shows('/help\r', 'List commands');
  screen.type('\x03');
  await screen.done();
});

test('PTY --model completes credentialed models with fuzzy matches', async (t) => {
  const h = home(t);
  const { env, fake, ok, extension } = h;
  fake();
  writeAuth(env, JSON.stringify({ anthropic: { type: 'api_key', key: 'test-key' } }));
  extension(
    'opus.mjs',
    `import { fauxProvider } from '@earendil-works/pi-ai';
     export default api => {
       const available = fauxProvider({
         provider: 'anthropic',
         models: [
           { id: 'claude-opus-4', name: 'Claude Opus 4' },
           { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
         ],
       });
       api.registerProvider({
         ...available.provider,
         auth: { apiKey: { name: 'Key', resolve: async ({ credential }) =>
           credential ? { auth: { apiKey: credential.key } } : undefined } },
       });
       const hidden = fauxProvider({ provider: 'hidden', models: [{ id: 'hidden-opus' }] });
       api.registerProvider({
         ...hidden.provider,
         auth: { apiKey: { name: 'Key', resolve: async () => undefined } },
       });
     };`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  screen.type('/new --model opus');
  await until(() => screen.text().slice(before).includes('Claude Opus 4'));
  const menu = screen.text().slice(before);
  assert.ok(!menu.includes('hidden'), menu);
  await erase(screen);

  const beforeFull = screen.text().length;
  screen.type('/new --model anthropic/claude-opus-4:high');
  await sleep(150);
  assert.ok(!screen.text().slice(beforeFull).includes('Claude Opus 4'));
  screen.type('\x03');
  await screen.done();
});

test('PTY /plans completes plan ids and then the chosen plan tasks', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  writePlan(env.HOME, {
    ...emptyPlan,
    title: 'Demo \x1b]0;pwn\x07plan',
    tasks: [
      {
        id: 't1',
        title: 'First task',
        goal: 'Do first',
        detail: 'Where: one:1',
        dependsOn: [],
        status: 'pending',
        notes: [],
      },
      {
        id: 't2',
        title: 'Second task',
        goal: 'Do second',
        detail: 'Where: two:2',
        dependsOn: [],
        status: 'pending',
        notes: [],
      },
    ],
  });
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', env.HOME]).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/plans ', 'Demo plan');
  assert.ok(!screen.rawFrame().includes('pwn'));
  await screen.shows('demo ', 'First task');
  assert.ok(!screen.rawFrame().includes('pwn'));
  screen.type('\x03');
  await screen.done();
});

test('PTY completion items drop bad values and sanitize text', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.extension(
    'dirty.mjs',
    `import { withCompletion } from 'slopq';
     export default api => api.registerCommand('dirty', command => {
       command.description('Dirty items')
         .addArgument(withCompletion(command.createArgument('[value]', 'value'), () => [
           { value: 42, description: 'Numeric value' },
           { value: 'good', description: { bad: true } },
           { value: 'clean', description: 'Has \x1b]0;pwn\x07 control' },
           { value: 'esc\x1b]0;pwn\x07value' },
         ]));
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/dirty ', 'escvalue');
  assert.ok(!screen.rawFrame().includes('pwn'));
  assert.ok(!screen.text().includes('Numeric value'));
  assert.ok(!screen.text().includes('[object Object]'));
  screen.type('\x03');
  await screen.done();
});

test('PTY caches completion function results until submit', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  const log = join(env.HOME, 'completion-calls');
  env.COMPLETION_CALLS = log;
  h.extension(
    'cache.mjs',
    `import { appendFileSync } from 'node:fs';
     import { withCompletion } from 'slopq';
     export default api => api.registerCommand('pick', (command, ctx) => {
       command.description('Pick values')
         .addArgument(withCompletion(command.createArgument('<first>', 'first'), () => {
           appendFileSync(process.env.COMPLETION_CALLS, 'first\\n');
           return [{ value: 'a', description: 'First completion' }];
         }))
         .addArgument(withCompletion(command.createArgument('[second]', 'second'), values => {
           appendFileSync(process.env.COMPLETION_CALLS, 'second:' + values.join(',') + '\\n');
           return [{ value: 'b', description: 'Second completion' }];
         }))
         .action(() => ctx.print('ran'));
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  function calls() {
    return readFileSync(log, 'utf8').trim().split('\n');
  }
  await erase(screen);
  await screen.shows('/pick ', 'First completion');
  await erase(screen);
  await screen.shows('/pick ', 'First completion');
  await screen.shows('a ', 'Second completion');
  assert.deepEqual(calls(), ['first', 'second:a']);
  await erase(screen);
  await screen.shows('/pick a ', 'Second completion');
  assert.deepEqual(calls(), ['first', 'second:a']);
  screen.type('\r');
  await sleep(100);
  screen.type('\r');
  await until(() => screen.text().includes('ran'));
  await erase(screen);
  await screen.shows('/pick ', 'First completion');
  assert.deepEqual(calls(), ['first', 'second:a', 'first']);
  screen.type('\x03');
  await screen.done();
});
