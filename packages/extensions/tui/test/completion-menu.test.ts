import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { slopq } from '@slopq/cli';

import {
  attached,
  erase,
  holdDirectoryGate,
  userTexts,
} from '../../../../test/support/attach-helpers.ts';
import { writeAuth } from '../../../../test/support/auth-fixture.ts';
import { editorInput, runs } from '../../../../test/support/completion-helpers.ts';
import {
  createdSession,
  happens,
  home,
  localHome,
  until,
  wrapFlock,
  writeAgent,
} from '../../../../test/support/home.ts';
import { emptyPlan, writePlan } from '../../../../test/support/plan-fixture.ts';
import { lines } from '../../../../test/support/transcript-fixture.ts';
import { createSession } from '../../../cli/src/session.ts';

function holdEditorRefresh(h: ReturnType<typeof home>, match: { text?: string; line?: number }) {
  const gate = join(h.env.HOME, 'editor-refresh-gate');
  const ready = join(h.env.HOME, 'editor-refresh-ready');
  const arm = join(h.env.HOME, 'editor-refresh-arm');
  Object.assign(h.env, {
    EDITOR_REFRESH_GATE: gate,
    EDITOR_REFRESH_READY: ready,
    EDITOR_REFRESH_ARM: arm,
    EDITOR_REFRESH_TEXT: match.text ?? '',
    EDITOR_REFRESH_LINE: String(match.line ?? -1),
  });
  writeFileSync(gate, '');
  const input = editorInput(
    h,
    `const originalRefresh = Editor.prototype.runAutocompleteRequest;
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
      return originalRefresh.call(
        this, requestId, controller, snapshotText, snapshotLine, snapshotCol, options
      );
    };`,
  );
  return { gate, ready, arm, input };
}

function holdRefreshOutcome(h: ReturnType<typeof home>, outcome: 'fail' | 'abort' | 'null') {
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
  });
  writeFileSync(outcomeGate, '');
  writeFileSync(refreshGate, '');
  const input = editorInput(
    h,
    `const originalRequest = Editor.prototype.runAutocompleteRequest;
    Editor.prototype.runAutocompleteRequest = async function (
      requestId, controller, snapshotText, snapshotLine, snapshotCol, options
    ) {
      if (snapshotText === '/ab' && existsSync(process.env.OUTCOME_REFRESH_ARM)) {
        writeFileSync(process.env.OUTCOME_REFRESH_READY, '');
        while (existsSync(process.env.OUTCOME_REFRESH_GATE)) await sleep(10);
      }
      return originalRequest.call(
        this, requestId, controller, snapshotText, snapshotLine, snapshotCol, options
      );
    };
    const originalSuggestions = CombinedAutocompleteProvider.prototype.getSuggestions;
    CombinedAutocompleteProvider.prototype.getSuggestions = async function (
      lines, row, column, options
    ) {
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
    };`,
  );
  return { outcomeGate, refreshGate, outcomeArm, refreshArm, outcomeReady, refreshReady, input };
}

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
  const h = localHome(t);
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

  async function homeIds() {
    return (await Array.fromAsync(slopq.ls({ cwd: env.HOME }))).map(({ id }) => id);
  }
  await screen.switches('/new --cwd ~\r');
  const firstHomeId = createdSession(h, known);
  assert.deepEqual(await homeIds(), []);
  h.markUsed(firstHomeId);
  assert.equal((await homeIds()).length, 1);
  await screen.switches('/new --cwd "~"\r');
  const secondHomeId = createdSession(h, known);
  assert.equal((await homeIds()).length, 1);
  h.markUsed(secondHomeId);
  assert.equal((await homeIds()).length, 2);
  for (const homeId of await homeIds()) assert.equal(h.json(homeId, 'meta').cwd, env.HOME);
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
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  await runs(screen, editor, '/ext -- child --', 'child ran --');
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
  const h = home(t);
  const { env, fake, ok, extension, messages, idle } = h;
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
  screen.type('/run hello\r');
  await until(() => userTexts(messages(id)).includes('/run hello'));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['/run hello']);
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
  await screen.shows('/c', 'Clear session history');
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
  appendFileSync(path(target.id, 'events.jsonl'), lines({ type: 'user', requestId: 'stale' }));
  appendFileSync(
    path(target.id, 'messages.jsonl'),
    lines({
      role: 'user',
      requestId: 'stale',
      content: [{ type: 'text', text: 'stale menu switched' }],
      timestamp: 0,
    }),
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
    appendFileSync(path(target.id, 'events.jsonl'), lines({ type: 'user', requestId: 'stale' }));
    appendFileSync(
      path(target.id, 'messages.jsonl'),
      lines({
        role: 'user',
        requestId: 'stale',
        content: [{ type: 'text', text: 'stale menu switched' }],
        timestamp: 0,
      }),
    );
    const refresh = holdEditorRefresh(h, { text: `/attach ${target.id}` });
    wrapFlock(
      h,
      'stale-refresh',
      'if test -e "$HOME/stale-refresh-trigger" && test "$1" = "-x"; then : > "$HOME/stale-refresh-ready"; fi',
    );
    const screen = await attached(t, env, first.id);
    await screen.shows('/a', 'List agents');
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
    await screen.shows('/a', 'List agents');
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
  await screen.shows('/a', 'List agents');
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
  await screen.shows('\t', 'List agents');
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
  const arm = join(env.HOME, 'retry-arm');
  const ready = join(env.HOME, 'retry-ready');
  env.RETRY_ARM = arm;
  env.RETRY_READY = ready;
  const input = editorInput(
    h,
    `const originalRetry = Editor.prototype.runAutocompleteRequest;
    Editor.prototype.runAutocompleteRequest = async function (
      requestId, controller, snapshotText, snapshotLine, snapshotCol, options
    ) {
      const result = await originalRetry.call(
        this, requestId, controller, snapshotText, snapshotLine, snapshotCol, options
      );
      if (snapshotText === '/attach ' && existsSync(process.env.RETRY_ARM))
        writeFileSync(process.env.RETRY_READY, '');
      return result;
    };`,
  );
  const screen = await attached(t, env, id);
  writeFileSync(path(other, 'meta.json'), 'broken');
  writeFileSync(arm, '');
  screen.type('/attach ');
  await until(() => existsSync(ready));
  writeFileSync(path(other, 'meta.json'), meta);
  screen.type(other[0]);
  await input.waitFor((event) => event.key === other[0] && event.text === `/attach ${other[0]}`);
  await until(() => input.requests().some((request) => request.text === `/attach ${other[0]}`));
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
      detached = await Promise.race([done.then(() => true), sleep(5000).then(() => false)]);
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
    `import { withCompletion } from '@slopq/cli';
     export default api => api.registerCommand('jump', (command, ctx) => {
       command.description('Jump to a session')
         .addArgument(withCompletion(command.createArgument('<id>', 'session ID'), 'related-session'))
         .action(async id => {
           const attach = ctx.commands.find(command => command.name === 'attach');
           if (!attach) throw new Error('missing attach command');
           const parser = command.createCommand('slopq').exitOverride();
           const installed = parser.createCommand('attach').copyInheritedSettings(parser);
           attach.registrar(installed, ctx);
           parser.addCommand(installed);
           await parser.parseAsync(['attach', id], { from: 'user' });
         });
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
    `import { withCompletion } from '@slopq/cli';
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
    `import { withCompletion } from '@slopq/cli';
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
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  let seq = editor.lastSeq();
  screen.type('/boom ');
  assert.equal((await editor.waitIdle(seq)).menu, false);
  await erase(screen);
  const requests = editor.requests().length;
  screen.type('/hang ');
  await until(() =>
    editor
      .requests()
      .slice(requests)
      .some((request) => request.text === '/hang '),
  );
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
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  screen.type('/new --model opus');
  await until(() => screen.text().slice(before).includes('Claude Opus 4'));
  const menu = screen.text().slice(before);
  assert.ok(!menu.includes('hidden'), menu);
  await erase(screen);

  const beforeFull = screen.text().length;
  const seq = editor.lastSeq();
  screen.type('/new --model anthropic/claude-opus-4:high');
  const idleEvent = await editor.waitIdle(seq);
  assert.equal(idleEvent.menu, false);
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
    `import { withCompletion } from '@slopq/cli';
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
     import { withCompletion } from '@slopq/cli';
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
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  function calls() {
    return readFileSync(log, 'utf8').trim().split('\n');
  }
  await erase(screen);
  await screen.shows('/pick ', 'First completion');
  await erase(screen);
  await screen.shows('/pick ', 'First completion');
  await screen.shows('a ', 'Second completion');
  assert.ok(calls().includes('first'));
  assert.ok(calls().includes('second:a'));
  await erase(screen);
  await screen.shows('/pick a ', 'Second completion');
  const firstCalls = calls().filter((call) => call === 'first').length;
  const seq = editor.lastSeq();
  screen.type('\r');
  const enter = await editor.waitFor((event) => event.key === '\r', seq);
  assert.equal(enter.text, '/pick a b');
  assert.equal(enter.menu, false);
  screen.type('\r');
  await until(() => screen.text().includes('ran'));
  await erase(screen);
  await screen.shows('/pick ', 'First completion');
  assert.ok(calls().filter((call) => call === 'first').length > firstCalls);
  screen.type('\x03');
  await screen.done();
});

test('PTY session completion shows a title and follows the terminal width', async (t) => {
  const h = localHome(t);
  const { env } = h;
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const other = await createSession({ cwd: env.HOME, model: 'faux/faux-1' }, parent);
  h.markUsed(parent.id);
  h.markUsed(other.id);
  const title =
    'A session title long enough to be shortened at seventy columns and then shown at a hundred and twenty columns';
  h.ok(['edit', other.id, '--title', title]);
  const screen = await attached(t, env, parent.id);
  const start = title.slice(0, 20);
  await screen.shows('/attach ', start);
  await until(() => screen.frame().includes(start));
  assert.ok(!screen.frame().includes(title));
  await screen.resize(10, 160);
  await until(() => screen.frame().includes(title));
  screen.type('\x03');
  await screen.done();
});
