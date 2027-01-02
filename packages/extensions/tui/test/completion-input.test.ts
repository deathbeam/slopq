import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import {
  attached,
  attachFixture,
  erase,
  userTexts,
} from '../../../../test/support/attach-helpers.ts';
import { editorInput } from '../../../../test/support/completion-helpers.ts';
import { createdSession, home, until } from '../../../../test/support/home.ts';

test('PTY completes commands and keeps // literal', async (t) => {
  const h = home(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  await screen.shows('/pla', 'plans');
  await screen.shows('\t', '/plans ');
  await screen.shows('\r', 'No plans in');
  await erase(screen);

  for (const command of ['//ls', '//help']) {
    const seq = editor.lastSeq();
    screen.type(command);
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
  const { env, ok, messages, events, idle } = h;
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
  const unrelated = ok(['new', '--model', 'faux/faux-1', '--title', 'unrelated subject']).trim();
  function cleared(session: string) {
    return events(session).filter((event) => event.type === 'clear').length;
  }
  const screen = await attached(t, env, id);

  await screen.shows('/ext ', 'Read a thing');
  await erase(screen);
  await screen.shows('/ext l', 'List things');
  const subcommand = editor.lastSeq();
  screen.type('s');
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
  await screen.ready();

  // Esc closes the menu, so Enter runs the command with its default attached session.
  await erase(screen);
  await screen.shows('/clear ', 'other subject');
  seq = editor.lastSeq();
  screen.type('\x1b');
  const escaped = await editor.waitFor((event) => event.key === '\x1b', seq);
  assert.equal(escaped.menu, false);
  screen.type('\r');
  await until(() => cleared(id) === 2);
  assert.equal(cleared(other), 0);
  await idle(id);
  await screen.ready();

  // Unrelated sessions are not offered.
  const before = screen.text().length;
  seq = editor.lastSeq();
  screen.type(`/attach ${unrelated.slice(0, 8)}`);
  const idleEvent = await editor.waitIdle(seq);
  assert.equal(idleEvent.menu, false);
  assert.ok(!screen.text().slice(before).includes('unrelated subject'));
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY does not treat an extension id argument as a session completion', async (t) => {
  const h = home(t);
  const { env, ok, extension } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  await h.markUsed(id);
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

test('PTY rejects unmatched quotes in commands while apostrophes stay prompts', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages, idle } = h;
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  await h.markUsed(id);
  const screen = await attached(t, env, id);
  const count = (await Array.fromAsync(slopq.ls())).length;
  await screen.shows('/new --cwd "x\r', 'Unmatched quote');
  assert.equal((await Array.fromAsync(slopq.ls())).length, count);

  const prompt = "/etc/foo doesn't work";
  screen.type(`${prompt}\r`);
  await until(() => userTexts(messages(id)).includes(prompt));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), [prompt]);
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
  await h.markUsed(id);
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
