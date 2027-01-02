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
  attachFixture,
  holdDirectoryGate,
  plain,
  tty,
  userTexts,
} from '../../../../test/support/attach-helpers.ts';
import { authPath, readAuth } from '../../../../test/support/auth-fixture.ts';
import {
  createdSession,
  holdRunnerLock,
  home,
  localHome,
  raceTimeout,
  until,
  wrapFlock,
} from '../../../../test/support/home.ts';
import { assistantUsage, lines } from '../../../../test/support/transcript-fixture.ts';
import { createSession, writeJsonAtomic } from '../../../cli/src/session.ts';

test('PTY commands reuse CLI operations and preserve literal slash prompts', async (t) => {
  const h = home(t);
  const { env, ok, fail, messages, events, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  h.setParent(other, id);
  ok(['send', id, 'final-answer']);
  await idle(id);
  assert.match(
    fail(['attach', other], '/clear\n/login fake --api-key\n'),
    /attach requires an interactive terminal/,
  );
  assert.deepEqual(messages(other), []);
  assert.deepEqual(events(other), []);
  assert.ok(!existsSync(authPath(env)));
  writeFileSync(h.path(other, 'inbox/queued'), JSON.stringify({ text: 'queued' }));

  const fetchMode = join(env.HOME, 'fetch-mode');
  const fetchLog = join(env.HOME, 'fetch-log');
  writeFileSync(fetchMode, 'fail');
  const screen = tty(t, env, id, 10, undefined, 120);
  function text() {
    return plain(screen.text());
  }
  await until(() => /idle · (?:[^\n·]+ · )*default · faux\/faux-1/.test(text()));
  await screen.shows('/models mistral --refresh\r', 'HTTP 401');
  assert.doesNotMatch(screen.text(), /fake-mistral-secret|401 body echoes/);

  writeFileSync(fetchMode, 'ok');
  await screen.shows('/models mistral --refresh\r', 'mistral/pty-new');
  assert.equal(readFileSync(fetchLog, 'utf8').trim().split('\n').length, 2);

  await screen.shows('/result\r', /i \/result\b[^\n]*\d+(?:ms|\.\ds)[^\n]*▾[\s\S]*?final-answer/);
  const listing = (await screen.shows('/ls\r', other)).replace(/│/g, '');
  assert.match(listing, new RegExp(other));
  assert.match(listing, new RegExp(id));
  assert.match(listing, /└─/);
  screen.type('/set --title "Attached title"\r');
  await until(
    () => JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8')).title === 'Attached title',
  );
  await screen.ready();
  let columns = 70;
  do {
    columns = columns === 70 ? 71 : 70;
    await screen.resize(10, columns);
  } while (screen.frame().includes('/set'));
  await screen.shows('/result one two\r', 'too many arguments');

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
    /\/models|\/result one two|too many arguments|HTTP 401|fake-mistral-secret/,
  );

  for (const expected of ['//ls', 'after', '/toString', '/constructor', '/unknown literal'])
    await screen.shows('\x1b[A', expected);
  screen.type('\x03');
  await screen.done();
});

test('PTY /rm refuses busy sessions and closes when the attached session is deleted', async (t) => {
  const h = localHome(t);
  h.fake();
  const attachedId = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const other = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  await h.markUsed(attachedId);
  await h.markUsed(other);
  await h.markUsed(second);
  const screen = await attached(t, h.env, attachedId);
  const releaseLock = holdRunnerLock(t, h.path(attachedId, 'lock'));
  try {
    await screen.shows('/rm\r', 'session is busy');
    assert.ok(existsSync(h.path(attachedId, 'meta.json')));
    assert.ok(existsSync(h.path(other, 'meta.json')));
    assert.ok(existsSync(h.path(second, 'meta.json')));
    assert.ok(!plain(screen.text()).includes(`Session deleted: ${attachedId}`));
  } finally {
    releaseLock();
  }
  screen.type(`/rm ${other} ${second}\r`);
  await until(() => !existsSync(h.path(other)) && !existsSync(h.path(second)));
  await screen.ready();
  assert.ok(existsSync(h.path(attachedId, 'meta.json')));
  assert.ok(!plain(screen.text()).includes(`Session deleted: ${attachedId}`));
  screen.type('/rm\r');
  await screen.done();
  assert.ok(plain(screen.text()).includes(`Session deleted: ${attachedId}`));
  await until(() => !existsSync(h.path(attachedId)));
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
  await until(() => text().includes(' · '));
  await screen.shows('/state --value first\r', 'now-first');
  await screen.shows('/state --value second\r', 'now-second');
  const isolated = await screen.shows('/state --hold 200\r', 'now-');
  assert.match(isolated, /now-unset/);
  assert.doesNotMatch(isolated, /late-first|late-second|now-second/);
  await screen.shows('/explode\r', /attach\s+callback boom/);
  assert.deepEqual(userTexts(messages(id)), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY login failures and cancellation are ephemeral and restore the editor', async (t) => {
  const h = home(t);
  const { env, ok, path, messages, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = tty(t, env, id, 20, undefined, 120);
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes(' · '));
  screen.type('before\r');
  await until(() => userTexts(messages(id)).includes('before'));
  await idle(id);

  await screen.shows('/login fake --api-key\r', 'Enter fake API key');
  assert.doesNotMatch(screen.text(), /… \/login/);
  await screen.shows('FAIL-SECRET\r', 'Fake login rejected [redacted]');
  assert.doesNotMatch(screen.text(), /FAIL-SECRET|… \/login/);

  await screen.shows('/login fake --api-key\r', 'Enter fake API key');
  await screen.shows('SUCCESS-SECRET\r', 'Logged in to fake');
  assert.deepEqual(readAuth(env), {
    fake: { type: 'api_key', key: 'SUCCESS-SECRET' },
  });
  await screen.shows('/logout fake\r', 'Logged out of fake');
  assert.deepEqual(readAuth(env), {});

  await screen.shows('/login fake --api-key\r', 'Enter fake API key');
  screen.type('CANCEL-SECRET');
  await screen.waitForInput((event) => event.raw?.includes('CANCEL-SECRET') ?? false);
  const cancelledAt = text().length;
  screen.type('\x03');
  await until(() => text().slice(cancelledAt).includes('Login cancelled'));
  await until(() => /idle · (?:[^\n·]+ · )*default/.test(text().slice(cancelledAt)));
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

  let before = text().length;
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
  const screen = tty(t, env, id, 20);
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes(' · '));
  writeJsonAtomic(path(id), 'status.json', { state: 'running', runId: 'held', pid: process.pid });
  writeJsonAtomic(path(id), 'live.json', {
    runId: 'held',
    blocks: [{ id: 'm1:0', text: 'pinned-reasoning' }],
  });
  appendFileSync(
    path(id, 'events.jsonl'),
    `${JSON.stringify({ type: 'thinking_start', id: 'm1:0' })}\n`,
  );
  writeFileSync(path(id, 'inbox/queued'), JSON.stringify({ text: 'pinned-queued' }));
  const release = holdRunnerLock(t, path(id, 'lock'));
  await until(() => text().includes('pinned-reasoning') && text().includes('pinned-queued'));

  const typeahead = 'PTY-FAKE-SECRET';
  const visible = 'VISIBLE-FAKE-SECRET';
  screen.type(`/login fake --api-key\r${typeahead}\r`);
  await until(() => text().includes('Enter fake API key'));
  await screen.waitForInput((event) => event.raw?.includes('PTY-FAKE-SECRET') ?? false);
  assert.doesNotMatch(text(), /PTY-FAKE-SECRET|Logged in to fake/);
  assert.ok(!existsSync(authPath(env)));

  const resumed = text().length;
  screen.type(`${visible}\r`);
  await until(() => {
    const output = text().slice(resumed);
    return output.includes('Logged in to fake') && output.includes(' · ');
  });
  assert.deepEqual(readAuth(env), {
    fake: { type: 'api_key', key: visible },
  });
  assert.doesNotMatch(screen.text(), /PTY-FAKE-SECRET|VISIBLE-FAKE-SECRET/);
  await screen.resize(20, 71);
  const frame = screen.frame();
  assert.ok(frame.indexOf('pinned-reasoning') < frame.indexOf('pinned-queued'));
  assert.ok(frame.indexOf('pinned-queued') < frame.indexOf('Logged in to fake'));
  assert.match(frame, /default · faux\/faux-1/);
  release();
  writeJsonAtomic(path(id), 'status.json', { state: 'idle' });
  rmSync(path(id, 'live.json'));
  rmSync(path(id, 'inbox/queued'));

  screen.type('after\r');
  await until(() => userTexts(messages(id)).length === 1);
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['after']);
  const saved = ['events.jsonl', 'messages.jsonl', 'runner.log']
    .map((name) => (existsSync(path(id, name)) ? readFileSync(path(id, name), 'utf8') : ''))
    .join('\n');
  assert.doesNotMatch(saved, /\/login|PTY-FAKE-SECRET|VISIBLE-FAKE-SECRET/);

  await screen.shows('\x1b[A', 'after');
  assert.doesNotMatch(screen.text(), /PTY-FAKE-SECRET|VISIBLE-FAKE-SECRET/);
  screen.type('\x03');
  await screen.done();
});

test('PTY session deletion during login cancels the prompt and restores the terminal', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/login fake --api-key\r', 'Enter fake API key');
  rmSync(path(id), { recursive: true, force: true });
  await screen.done();
  assert.ok(screen.text().includes(`Session deleted: ${id}`));
  assert.ok(!existsSync(authPath(env)));
});

test('PTY an extension cancelling its own login signal restores the editor', async (t) => {
  const h = home(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  attachFixture(h);
  h.extension(
    'login-cancel.mjs',
    `import { existsSync } from 'node:fs';
     import { join } from 'node:path';
     export default api => api.registerCommand('login-cancel', (command, ctx) => {
       command.action(async () => {
         const controller = new AbortController();
         const timer = setInterval(() => {
           if (existsSync(join(process.env.HOME, 'cancel-login'))) {
             clearInterval(timer);
             controller.abort();
           }
         }, 10);
         try {
           await ctx.login('fake', { apiKey: true, signal: controller.signal });
         } finally {
           clearInterval(timer);
         }
       });
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/login-cancel\r', 'Enter fake API key');
  await screen.after(() => writeFileSync(join(env.HOME, 'cancel-login'), ''), ' · ');
  await screen.ready();
  screen.type('after\r');
  await until(() => userTexts(messages(id)).includes('after'));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['after']);
  screen.type('\x03');
  await screen.done();
});

test('PTY cancel and clear use the attached session without entering chat', async (t) => {
  const h = home(t);
  const { env, ok, path, messages, events, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `${env.NODE_OPTIONS} --import=${new URL('../../../../test/support/runner-fixture.ts', import.meta.url).href}`;
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  const screen = tty(t, env, id);
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes(' · '));
  screen.type('tool\r');
  await until(() => existsSync(join(env.HOME, 'tool-ready')) && /[◐◓◑◒] gate/.test(text()));
  const cancelledAt = text().length;
  screen.type('/cancel\r');
  await until(() => existsSync(join(env.HOME, 'aborted')));
  assert.deepEqual(userTexts(messages(id)), ['tool']);
  rmSync(gate);
  await idle(id);
  await until(() => /✗\s+gate/.test(text().slice(cancelledAt)));
  await screen.ready();

  screen.type('/clear\r');
  await until(() => events(id).some((event) => event.type === 'clear'));
  await idle(id);
  assert.deepEqual(messages(id), []);
  const prompts = events(id).filter((event) => event.type === 'user');
  assert.equal(prompts.length, 1);
  assert.equal('text' in prompts[0]!, false);
  assert.doesNotMatch(readFileSync(path(id, 'events.jsonl'), 'utf8'), /\/cancel|\/clear/);
  screen.type('\x03');
  await screen.done();
});

test('PTY switches sessions while the first keeps working and leaks no listeners', async (t) => {
  const { env, ok, path, messages, idle, json } = home(t);
  env.NODE_OPTIONS = `--import=${new URL('../../../../test/support/runner-fixture.ts', import.meta.url)}`;
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/faux-1']).trim();
  appendFileSync(path(second, 'events.jsonl'), lines({ type: 'user', requestId: 'second' }));
  appendFileSync(
    path(second, 'messages.jsonl'),
    lines({
      role: 'user',
      requestId: 'second',
      content: [{ type: 'text', text: 'second log' }],
      timestamp: 0,
    }),
  );
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  const screen = await attached(t, env, first);
  try {
    screen.type('tool\r');
    await until(() => existsSync(join(env.HOME, 'tool-ready')));
    await until(() => /[◐◓◑◒] gate/.test(screen.text()));
    await screen.shows(`/attach ${first.replace(/^.{8}/, '00000000')}\r`, 'Unknown session');
    await screen.shows(`/attach ${second}\r`, 'second log');
    assert.equal(json(first, 'status').state, 'running');
    await screen.shows('hello\r', 'hello');
    await idle(second);
  } finally {
    rmSync(gate);
  }
  await idle(first);
  assert.ok(!existsSync(join(env.HOME, 'aborted')));
  assert.deepEqual(userTexts(messages(first)), ['tool']);
  assert.deepEqual(userTexts(messages(second)), ['second log', 'hello']);
  // More switches than Node's default limit of ten listeners per event.
  for (let i = 0; i < 6; i++) {
    await screen.shows(`/attach ${first}\r`, 'gate');
    await screen.shows(`/attach ${second}\r`, 'second log');
  }
  assert.doesNotMatch(screen.text(), /MaxListeners/);
  process.kill(Number(readFileSync(join(env.HOME, 'pid'), 'utf8')), 'SIGTERM');
  await screen.done();
});

test('PTY new inherits the session settings and switches to the new session', async (t) => {
  const h = home(t);
  const { env, fake, ok, json, messages, idle } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const original = json(id, 'meta');
  const parentId = ok(['new', '--model', 'faux/faux-1']).trim();
  h.setParent(id, parentId);
  const known = new Set([id, parentId]);
  const screen = await attached(t, env, id);
  await until(() => screen.text().includes('faux/faux-1'));
  await screen.switches('/new\r');
  const copy = createdSession(h, known);
  assert.deepEqual(json(copy, 'meta'), original);
  screen.type('hello\r');
  await until(() => messages(copy).some((message) => message.role === 'assistant'));
  await idle(copy);
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY command opens the session it announces, whatever its name and output', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages, idle } = h;
  fake();
  const idFile = join(env.HOME, 'opened-id');
  h.extension(
    'spawn-anything.mjs',
    `import { writeFileSync } from 'node:fs';
     export default api => api.registerCommand('spawn-anything', (command, ctx) => {
       command.description('Create and open a session').action(async () => {
         ctx.print('Starting');
         const id = await ctx.slopq.new({ cwd: ctx.cwd, model: 'faux/faux-1' });
         ctx.print('Created ' + id);
         writeFileSync(${JSON.stringify(idFile)}, id);
         await ctx.open(id);
       });
     });`,
  );
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, first);
  await screen.switches('/spawn-anything\r');
  const opened = readFileSync(idFile, 'utf8');
  assert.notEqual(opened, first);
  screen.type('hello\r');
  await until(() => messages(opened).some((message) => message.role === 'assistant'));
  await idle(opened);
  assert.deepEqual(messages(first), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY renders updates applied before watch ends and exits when the session is removed', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  appendFileSync(path(id, 'events.jsonl'), lines({ type: 'text_start', id: 'm1:0' }));
  appendFileSync(
    path(id, 'messages.jsonl'),
    lines({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'text', text: 'LAST-FRAME' }],
      stopReason: 'stop',
      timestamp: 0,
    }),
  );
  const screen = tty(t, env, id);
  await until(() => plain(screen.text()).includes('LAST-FRAME'));
  rmSync(path(id), { recursive: true, force: true });
  await screen.done();
  const output = plain(screen.text());
  assert.ok(output.includes('LAST-FRAME'));
  assert.ok(output.includes(`Session deleted: ${id}`));
  assert.ok(!existsSync(path(id)));
});

test('PTY a render error in the final frame exits 1 and restores the terminal', async (t) => {
  const h = home(t);
  const { env, ok, path, preload } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const marker = join(env.HOME, 'fail-final-render');
  preload(`import { existsSync } from 'node:fs';
    const { TuiMainScreen } = await import(${JSON.stringify(import.meta.resolve('@earendil-works/pi-tui'))});
    let inRenderNow = false;
    const renderNow = TuiMainScreen.prototype.renderNow;
    TuiMainScreen.prototype.renderNow = function (...args) {
      inRenderNow = existsSync(${JSON.stringify(marker)});
      try { return renderNow.apply(this, args); } finally { inRenderNow = false; }
    };
    const doRender = TuiMainScreen.prototype.doRender;
    TuiMainScreen.prototype.doRender = function (...args) {
      if (inRenderNow) throw new Error('final render boom');
      return doRender.apply(this, args);
    };`);
  const screen = await attached(t, env, id);
  writeFileSync(marker, '');
  rmSync(path(id), { recursive: true, force: true });
  await screen.done(1);
  const output = plain(screen.text());
  assert.match(output, /final render boom/);
  assert.doesNotMatch(output, /Session deleted/);
});

test('PTY sends shell-only command names to the model as literal prompts', async (t) => {
  const { env, fake, ok, messages, idle } = home(t);
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  for (const text of ['/run hello', '/send later']) {
    screen.type(`${text}\r`);
    await until(() => userTexts(messages(id)).includes(text));
  }
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['/run hello', '/send later']);
  screen.type('\x03');
  await screen.done();
});

test('PTY switches and detaches without waiting for the next log poll', async (t) => {
  const { env, fake, ok, path, preload, messages } = home(t);
  fake();
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/faux-1']).trim();
  appendFileSync(path(second, 'events.jsonl'), lines({ type: 'user', requestId: 'second' }));
  appendFileSync(
    path(second, 'messages.jsonl'),
    lines({
      role: 'user',
      requestId: 'second',
      content: [{ type: 'text', text: 'second log' }],
      timestamp: 0,
    }),
  );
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
  await until(() => userTexts(messages(second)).includes('do not delete files'));
  assert.deepEqual(userTexts(messages(second)), ['second log', 'do not delete files']);
  screen.type('\x03');
  await screen.done();
});

test('PTY detaches while a footer directory gate is held', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({ cwd: env.HOME }, parent);
  const ready = join(env.HOME, 'directory-gate-ready');
  const polled = join(env.HOME, 'footer-polled');
  wrapFlock(
    h,
    'footer-poll',
    `if test "$1" = "-n" && test -e ${JSON.stringify(ready)} && test "$(readlink /proc/self/fd/3)" = ${JSON.stringify(path(worker.id))}; then : > ${JSON.stringify(polled)}; fi`,
  );
  const screen = await attached(t, env, parent.id);
  const held = holdDirectoryGate(t, path(worker.id), env.HOME);
  let done: Promise<void> | undefined;
  try {
    await until(() => existsSync(held.ready));
    writeJsonAtomic(path(worker.id), 'status.json', {
      state: 'running',
      runId: 'held',
      pid: process.pid,
    });
    await until(() => existsSync(polled));
    screen.type('\x03');
    done = screen.done();
    const detached = await raceTimeout(
      done.then(() => true),
      30000,
      () => false,
    );
    assert.ok(detached, 'Ctrl+C did not detach before the directory gate was released');
  } finally {
    await held.release();
    await done;
  }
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
  const detached = await raceTimeout(
    done.then(() => true),
    30000,
    () => false,
  );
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
  const screen = await attached(t, env, first);
  screen.type(`/late-switch ${second}\r`);
  await until(() => existsSync(join(env.HOME, 'late-switch-ready')));
  screen.type('\x03');
  const done = screen.done();
  const detached = await raceTimeout(
    done.then(() => true),
    30000,
    () => false,
  );
  if (!detached) screen.type('\x03');
  await done;
  assert.ok(detached, 'Ctrl+C switched sessions instead of detaching');
});

test('PTY resolves relative paths from the session directory', async (t) => {
  const h = home(t);
  const { env, fake, ok, json } = h;
  fake();
  const cwd = join(env.HOME, 'project');
  const sub = join(cwd, 'sub');
  mkdirSync(sub, { recursive: true });
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const parent = ok(['new', '--model', 'faux/faux-1']).trim();
  h.setParent(id, parent);
  await h.markUsed(id);
  const known = new Set([id, parent]);
  const screen = await attached(t, env, id);
  await screen.shows(`/ls --parent ${parent} --cwd .\r`, id);
  await screen.switches('/new --cwd sub\r');
  screen.type('\x03');
  await screen.done();
  const created = createdSession(h, known);
  assert.ok(created);
  assert.equal(json(created, 'meta').cwd, sub);
});

test('PTY usage reports the attached tree without unrelated sessions and shows empty scope', async (t) => {
  const { env, ok, path, markUsed } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  await markUsed(id);
  await markUsed(other);
  const timestamp = new Date().setHours(0, 0, 0, 0);
  const options = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
  writeFileSync(
    path(id, 'messages.jsonl'),
    lines(assistantUsage(timestamp, { ...options, model: 'anthropic/attached', cost: 1.25 })),
  );
  writeFileSync(
    path(other, 'messages.jsonl'),
    lines(assistantUsage(timestamp, { ...options, model: 'other/secret', cost: 99 })),
  );
  const screen = await attached(t, env, id);
  const output = await screen.shows('/usage\r', 'anthropic/attached');
  assert.match(output, /model\s+cost\s+in\s+out\s+cache\s+errors/);
  assert.match(output, /\$1\.25/);
  assert.doesNotMatch(output, /other\/secret/);
  await screen.shows('/usage --before today\r', 'No usage in this session or its workers');
  screen.type('\x03');
  await screen.done();
});
