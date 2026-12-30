import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import {
  attached,
  attachFixture,
  erase,
  userTexts,
} from '../../../../test/support/attach-helpers.ts';
import { authPath } from '../../../../test/support/auth-fixture.ts';
import { editorInput, runs } from '../../../../test/support/completion-helpers.ts';
import {
  createdSession,
  home,
  localHome,
  until,
  writeAgent,
} from '../../../../test/support/home.ts';
import { tokenize } from '../../../cli/src/commands.ts';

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
  const editor = editorInput(h);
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
    const seq = editor.lastSeq();
    screen.type(command);
    // A literal // command opens no menu; wait for completion to settle before Enter.
    const idleEvent = await editor.waitIdle(seq);
    assert.equal(idleEvent.menu, false);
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
  const editor = editorInput(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1', '--title', 'other subject']).trim();
  h.setParent(id, other);
  ok(['send', other, 'other subject']);
  await idle(other);
  const unrelated = ok(['new', '--model', 'faux/faux-1', '--title', 'unrelated subject']).trim();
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
  const subcommand = editor.lastSeq();
  screen.type('s');
  // A complete subcommand closes the menu; wait for completion to settle before Enter.
  await editor.waitIdle(subcommand);
  await screen.shows('\r', 'listed');

  // A space opens the menu for the next optional argument, with the attached session first.
  await screen.shows('/clear ', 'other subject');
  let seq = editor.lastSeq();
  screen.type('\r');
  let enter = await editor.waitFor((event) => event.key === '\r', seq);
  assert.equal(enter.text, `/clear ${id}`);
  assert.equal(enter.menu, false);
  assert.equal(cleared(id), 0);
  screen.type('\r');
  await until(() => cleared(id) === 1);
  assert.equal(cleared(other), 0);
  await idle(id);

  // A second Tab opens the same menu after Tab completed the command name.
  await erase(screen);
  await screen.shows('/clea', 'Clear session history');
  await screen.shows('\t', '/clear ');
  await screen.shows('\t', 'other subject');
  seq = editor.lastSeq();
  screen.type('\r');
  enter = await editor.waitFor((event) => event.key === '\r', seq);
  assert.equal(enter.text, `/clear ${id}`);
  assert.equal(enter.menu, false);
  assert.equal(cleared(id), 1);
  screen.type('\r');
  await until(() => cleared(id) === 2);
  assert.equal(cleared(other), 0);
  await idle(id);

  // Esc closes the menu, so Enter runs the command with its default attached session.
  await erase(screen);
  await screen.shows('/clear ', 'other subject');
  seq = editor.lastSeq();
  screen.type('\x1b');
  const escaped = await editor.waitFor((event) => event.key === '\x1b', seq);
  assert.equal(escaped.menu, false);
  screen.type('\r');
  await until(() => cleared(id) === 3);
  assert.equal(cleared(other), 0);
  await idle(id);

  // The same default keeps the parent uncompacted from a worker session.
  await erase(screen);
  await screen.shows('/compac', 'Compact session history');
  await screen.shows('\t', '/compact ');
  await screen.shows('\t', 'other subject');
  seq = editor.lastSeq();
  screen.type('\r');
  enter = await editor.waitFor((event) => event.key === '\r', seq);
  assert.equal(enter.text, `/compact ${id}`);
  assert.equal(enter.menu, false);
  assert.equal(existsSync(path(other, 'extension-data/compaction.json')), false);
  await screen.shows('\r', `Nothing to compact in ${id}`);
  assert.equal(existsSync(path(other, 'extension-data/compaction.json')), false);

  for (const name of ['attach', 'last', 'clear', 'compact']) {
    const before = screen.text().length;
    seq = editor.lastSeq();
    screen.type(`/${name} ${unrelated.slice(0, 8)}`);
    const idleEvent = await editor.waitIdle(seq);
    assert.equal(idleEvent.menu, false, name);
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
  // A completed ID closes the menu; wait for completion to settle before Enter.
  assert.equal((await editor.waitIdle()).menu, false);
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
  seq = editor.lastSeq();
  screen.type(`/attach ${unrelated.slice(0, 8)}`);
  const idleEvent = await editor.waitIdle(seq);
  assert.equal(idleEvent.menu, false);
  assert.ok(!screen.text().slice(before).includes('unrelated subject'));
  await erase(screen);

  // An unreadable session must not end attach.
  writeFileSync(path(id, 'meta.json'), 'broken');
  seq = editor.lastSeq();
  screen.type('/attach 0');
  // Let the broken-metadata completion run before detaching.
  await editor.waitIdle(seq);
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
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  await screen.shows(`/attach ${id.slice(0, 8)}`, id);
  await erase(screen);
  const before = screen.text().length;
  const seq = editor.lastSeq();
  screen.type(`/ext ${id.slice(0, 8)}`);
  const idleEvent = await editor.waitIdle(seq);
  assert.equal(idleEvent.menu, false);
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
  const other = ok(['new', '--model', 'faux/faux-1', '--title', 'parent subject']).trim();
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
  const editor = editorInput(h);
  const screen = await attached(t, env, id);

  await runs(screen, editor, '/ls --state idle', worker);
  await runs(screen, editor, '/ls --all-typed-option', "unknown option '--all-typed-option'");
  await runs(screen, editor, '/ls ', worker);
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
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  const seq = editor.lastSeq();
  await screen.shows('/new --cwd alpha', '/new --cwd alpha');
  // A complete directory closes the menu; wait for completion to settle before Enter.
  const idleEvent = await editor.waitIdle(seq);
  assert.equal(idleEvent.menu, false);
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
  const h = localHome(t);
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

  const count = (await Array.fromAsync(slopq.ls())).length;
  await screen.shows('/new --cwd "x\r', 'Unmatched quote');
  assert.equal((await Array.fromAsync(slopq.ls())).length, count);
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
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  const seq = editor.lastSeq();
  await screen.shows('/new --cwd "foo "', '/new --cwd "foo "');
  // Let the quoted directory completion finish before Enter.
  const idleEvent = await editor.waitIdle(seq);
  assert.equal(idleEvent.menu, false);
  await screen.switches('\r');
  const created = createdSession(h, known);
  assert.equal(h.json(created, 'meta').cwd, spaced);
  screen.type('\x03');
  await screen.done();
});
