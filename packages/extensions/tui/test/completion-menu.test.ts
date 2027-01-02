import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  attached,
  erase,
  holdDirectoryGate,
  userTexts,
} from '../../../../test/support/attach-helpers.ts';
import { writeAuth } from '../../../../test/support/auth-fixture.ts';
import { editorInput } from '../../../../test/support/completion-helpers.ts';
import {
  createdSession,
  happens,
  home,
  localHome,
  raceTimeout,
  until,
  wrapFlock,
} from '../../../../test/support/home.ts';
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

for (const name of ['quote"dir', "it's"])
  test(`PTY directory completion round-trips ${JSON.stringify(name)} and a nested child`, async (t) => {
    const h = home(t);
    const { env, fake, ok } = h;
    fake();
    const cwd = join(env.HOME, 'project');
    const directory = join(cwd, name, 'child');
    mkdirSync(directory, { recursive: true });
    const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
    await h.markUsed(id);
    const known = new Set([id]);
    const screen = await attached(t, env, id);
    await screen.shows('/new --cwd ', `${name}/`);
    await screen.shows('\x1b[B', `${name}/`);
    screen.type('\t');
    await screen.shows('ch', 'child/');
    screen.type('\t');
    await screen.switches('\r');
    const created = createdSession(h, known);
    assert.equal(h.json(created, 'meta').cwd, directory);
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
  await markUsed(id);
  const screen = await attached(t, env, id);
  await screen.shows('/l', '→ ls');
  await screen.shows('s\r', id);
  await screen.shows('/ext ', 'List things');
  await screen.shows('l\r', "unknown command 'l'");
  await screen.shows('/ca', 'cancel');
  screen.type('ncel\r');
  await screen.shows('/c', 'clear');
  await screen.ready();
  screen.type('x\r');
  await until(() => userTexts(messages(id)).length === 1);
  assert.deepEqual(userTexts(messages(id)), ['/cx']);
  assert.ok(!events(id).some((event) => event.type === 'clear'));
  screen.type('\x03');
  await screen.done();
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

for (const key of ['\r'])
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
    await screen.shows('/a', 'agents');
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

for (const outcome of ['fail'] as const)
  test(`PTY Enter submits after a refresh that returns ${outcome}`, async (t) => {
    const h = home(t);
    const { env, fake, ok, messages, idle } = h;
    fake();
    const id = ok(['new', '--model', 'faux/faux-1']).trim();
    const refresh = holdRefreshOutcome(h, outcome);
    const screen = await attached(t, env, id);
    await screen.shows('/a', 'agents');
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
    rmSync(refresh.outcomeGate, { force: true });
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
  await screen.shows('/a', 'agents');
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
  await screen.shows('\t', '→ agents');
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

for (const input of ['/attach '])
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
      detached = await raceTimeout(
        done.then(() => true),
        30000,
        () => false,
      );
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

test('PTY hanging completion functions do not block attach', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.extension(
    'bad-completion.mjs',
    `import { withCompletion } from '@slopq/cli';
     export default api => api.registerCommand('hang', command => {
       command.description('Hangs')
         .addArgument(withCompletion(command.createArgument('[value]', 'value'), () => new Promise(() => {})));
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const editor = editorInput(h);
  const screen = await attached(t, env, id);
  const requests = editor.requests().length;
  screen.type('/hang ');
  await until(() =>
    editor
      .requests()
      .slice(requests)
      .some((request) => request.text === '/hang '),
  );
  await erase(screen);
  await screen.shows('/help\r', '/new');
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
  const menu = await screen.shows('/new --model opus', 'Claude Opus 4');
  assert.ok(!menu.includes('hidden'), menu);
  screen.type('\x03');
  await screen.done();
});
