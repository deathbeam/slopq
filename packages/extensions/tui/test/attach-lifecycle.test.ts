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
import { setTimeout as sleep } from 'node:timers/promises';

import {
  attached,
  attachFixture,
  erase,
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
  until,
  wrapFlock,
  writeAgent,
  writeAgents,
  writeSkill,
} from '../../../../test/support/home.ts';
import { emptyPlan, writePlan } from '../../../../test/support/plan-fixture.ts';
import { assistantUsage, lines } from '../../../../test/support/transcript-fixture.ts';
import { createSession, type Session, writeJsonAtomic } from '../../../cli/src/session.ts';

function lsThroughCommandContext(
  h: ReturnType<typeof localHome>,
  session: Session,
  args: string[] = [],
) {
  return JSON.parse(h.ok(['ls-context', session.id, '--', ...args])) as {
    ids: string[];
    lines: string[];
  };
}

test('attached ls lists the session and its direct workers by default', async (t) => {
  const h = localHome(t);
  const { env, markUsed } = h;
  h.extension(
    'ls-context.mjs',
    `import { createCommands } from '@slopq/cli';
     export default api => api.registerCommand('ls-context', (command, ctx) => {
       command.argument('<id>').argument('[args...]').action(async (id, args) => {
         const session = await ctx.slopq.get(id);
         let rows = [];
         const commands = createCommands({
           ...ctx,
           cwd: session.cwd,
           session,
           slopq: {
             ...ctx.slopq,
             ls: async function* (options) {
               for await (const row of ctx.slopq.ls(options)) {
                 rows.push(row);
                 yield row;
               }
             },
           },
         }, api.registry, { helpWidth: () => 100 });
         const result = await commands.run('/' + ['ls', ...args].join(' '));
         if (result?.error) throw new Error(result.error);
         const lines = result?.output.trimEnd().split('\\n').filter(Boolean) ?? [];
         console.log(JSON.stringify({ ids: rows.map(row => row.id).sort(), lines }));
       });
     });`,
  );
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({ cwd: env.HOME }, parent);
  const grandchild = await createSession({ cwd: env.HOME }, worker);
  const otherParent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const otherWorker = await createSession({ cwd: env.HOME }, otherParent);
  for (const session of [parent, worker, grandchild, otherParent, otherWorker])
    markUsed(session.id);

  const direct = lsThroughCommandContext(h, parent);
  assert.deepEqual(direct.ids, [parent.id, worker.id].sort());
  assert.equal(direct.lines.length, direct.ids.length);
  assert.ok(!direct.ids.includes(grandchild.id));
  assert.deepEqual(lsThroughCommandContext(h, grandchild).ids, [grandchild.id]);
});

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
  const screen = tty(t, env, id);
  function text() {
    return plain(screen.text());
  }
  await until(() => /idle · (?:[^\n·]+ · )?default · faux\/faux-1/.test(text()));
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
  screen.type('/result\r');
  // The transcript has the same text, so wait for the finished row and not a redraw.
  await until(() =>
    /i \/result\b[^\n]*\d+(?:ms|\.\ds)[^\n]*▾[\s\S]*?final-answer/.test(text().slice(before)),
  );
  before = text().length;
  screen.type('/result --json\r');
  await until(() => {
    const output = text().slice(before);
    return output.includes('"text":"final-answer"') && output.includes('"stopReason":"stop"');
  });
  before = text().length;
  screen.type('/ls\r');
  await until(() => text().slice(before).includes(other));
  const listing = text().slice(before).replace(/│/g, '');
  assert.match(listing, /id\s+agent\s+state\s+age\s+cwd\s+title/);
  assert.match(listing, new RegExp(other));
  assert.match(listing, new RegExp(id));
  assert.match(listing, /└─/);
  before = text().length;
  screen.type('/set --title "Attached title"\r');
  await until(
    () => JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8')).title === 'Attached title',
  );
  // `/set` prints nothing, so wait for its running row to clear before typing on.
  let columns = 70;
  do {
    columns = columns === 70 ? 71 : 70;
    await screen.resize(10, columns);
  } while (screen.frame().includes('/set'));
  before = text().length;
  screen.type('/result one two\r');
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
    /\/models|\/result one two|too many arguments|HTTP 401|fake-mistral-secret/,
  );

  for (const expected of [
    '//ls',
    'after',
    '/toString',
    '/constructor',
    '/unknown literal',
    '/result one two',
    '/set --title "Attached title"',
    '/ls',
    '/result --json',
    '/result',
    '/models mistral --refresh',
  ]) {
    before = text().length;
    screen.type('\x1b[A');
    await until(() => text().slice(before).includes(expected));
  }
  screen.type('\x03');
  await screen.done();
});

test('PTY /rm refuses busy sessions and leaves the attached session alone when named IDs are removed', async (t) => {
  const h = localHome(t);
  h.fake();
  const attachedId = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const other = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(attachedId);
  h.markUsed(other);
  h.markUsed(second);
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
  assert.ok(existsSync(h.path(attachedId, 'meta.json')));
  assert.ok(!plain(screen.text()).includes(`Session deleted: ${attachedId}`));
  screen.type('\x03');
  await screen.done();
});

test('PTY /rm deletes the attached session and exits cleanly', async (t) => {
  const h = localHome(t);
  h.fake();
  const attachedId = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(attachedId);
  const screen = await attached(t, h.env, attachedId);
  screen.type('/rm\r');
  await screen.done();
  assert.ok(plain(screen.text()).includes(`Session deleted: ${attachedId}`));
  await sleep(100);
  assert.equal(existsSync(h.path(attachedId)), false);
});

test('PTY plans command survives a broken extension', async (t) => {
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
  await until(() => text().includes(' · ') && text().includes('pty broken'));
  assert.match(text(), /slopq: warning: .*pty broken/);
  assert.equal(text().match(/pty broken/g)?.length, 1);
  const before = text().length;
  screen.type('/plans\r');
  await until(() => {
    const output = text().slice(before);
    return output.includes('progress') && output.includes('Demo plan');
  });
  const list = text().slice(before);
  assert.match(list, /plan\s+title\s+progress/);
  assert.match(list, /demo\s+Demo plan\s+0\/0/);
  const documentBefore = text().length;
  screen.type('/plans demo\r');
  await until(() => {
    const output = text().slice(documentBefore);
    return output.includes('# Plan demo: Demo plan (0/0 closed)') && output.includes('## Goal');
  });
  assert.deepEqual(userTexts(messages(id)), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY attach survives subcommand help and argument errors', async (t) => {
  const h = home(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  h.extension(
    'subcommand.mjs',
    `export default api => api.registerCommand('ext', command => {
       command.command('get').argument('<id>').action(() => {});
     })`,
  );
  const screen = tty(t, env, id);
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes(' · '));
  for (const [input, output] of [
    ['/ext get', "missing required argument 'id'"],
    ['/ext get --help', 'Usage: slopq ext get'],
    ['/ext nope', "unknown command 'nope'"],
  ]) {
    const before = text().length;
    screen.type(`${input}\r`);
    await until(() => text().slice(before).includes(output));
  }
  const beforeMessage = messages(id).length;
  screen.type('after command errors\r');
  await until(() =>
    messages(id)
      .slice(beforeMessage)
      .some((message) => message.role === 'assistant'),
  );
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['after command errors']);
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
  await until(() => text().includes(' · '));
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
  await until(() => /attach\s+callback boom/.test(text().slice(before)));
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
  h.setParent(worker, id);
  h.markUsed(id);
  h.markUsed(worker);
  h.extension(
    'a-bad.mjs',
    `let calls = 0;
     export default api => api.registerCommand('bad', (command, ctx) => {
       if (ctx.session?.id && ++calls > 1) throw new Error('bad attach callback');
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
  await until(() => text().includes(' · '));
  let before = text().length;
  screen.type('/bad\r');
  await until(() => /bad\s+attach\s+callback/.test(text().slice(before)));
  before = text().length;
  screen.type('/ls\r');
  await until(() => text().slice(before).includes(worker));
  const listing = text().slice(before);
  assert.match(listing, /default/);
  assert.match(listing, new RegExp(id));
  assert.match(listing, /└─/);
  before = text().length;
  screen.type('/good\r');
  await until(() => text().slice(before).includes(`good ${id}`));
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
    `export default api => {
       api.registerCommand('bad', () => {
         throw new Error('CLI callback boom');
       });
       api.registerCommand('worse', () => {
         throw new Error('second CLI boom');
       });
     };`,
  );
  const screen = tty(t, env, id);
  await until(() => plain(screen.text()).includes(' · '));
  await until(() => plain(screen.text()).includes('CLI callback boom'));
  await until(() => plain(screen.text()).includes('second CLI boom'));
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
  const screen = tty(t, env, id, 20);
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes(' · '));
  screen.type('before\r');
  await until(() => userTexts(messages(id)).includes('before'));
  await idle(id);

  let before = text().length;
  screen.type('/login fake --api-key\r');
  await until(() => text().slice(before).includes('Enter fake API key'));
  assert.doesNotMatch(screen.text(), /… \/login/);
  screen.type('FAIL-SECRET\r');
  await until(() => text().slice(before).includes('Fake login rejected [redacted]'));
  assert.doesNotMatch(screen.text(), /FAIL-SECRET|… \/login/);

  before = text().length;
  screen.type('/login fake --api-key\r');
  await until(() => text().slice(before).includes('Enter fake API key'));
  screen.type('SUCCESS-SECRET\r');
  await until(() => text().slice(before).includes('Logged in to fake'));
  assert.doesNotMatch(screen.text(), /… \/login/);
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
  await screen.waitForInput((event) => event.raw?.includes('CANCEL-SECRET') ?? false);
  screen.type('\x03');
  await until(() => text().slice(before).includes('Login cancelled'));
  await until(() => /idle · (?:[^\n·]+ · )?default/.test(text().slice(before)));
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
  const screen = tty(t, env, id, 20);
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes(' · '));
  writeJsonAtomic(path(id), 'status.json', { state: 'running', runId: 'held', pid: process.pid });
  writeFileSync(
    path(id, 'live.json'),
    JSON.stringify({ runId: 'held', blocks: [{ id: 'm1:0', text: 'pinned-reasoning' }] }),
  );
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

  const before = text().length;
  screen.type('\x1b[A');
  await until(() => text().slice(before).includes('after'));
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
  const before = screen.text().length;
  screen.type('/login fake --api-key\r');
  await until(() => screen.text().slice(before).includes('Enter fake API key'));
  rmSync(path(id), { recursive: true, force: true });
  await screen.done();
  assert.ok(screen.text().includes(`Session deleted: ${id}`));
  assert.ok(!existsSync(authPath(env)));
});

test('PTY SIGHUP during login cancels the prompt and restores the terminal', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  screen.type('/login fake --api-key\r');
  await until(() => screen.text().slice(before).includes('Enter fake API key'));
  process.kill(Number(readFileSync(join(env.HOME, 'pid'), 'utf8')), 'SIGHUP');
  await screen.done();
  assert.doesNotMatch(screen.text(), /Session deleted/);
  assert.ok(existsSync(path(id)));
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
  const before = screen.text().length;
  screen.type('/login-cancel\r');
  await until(() => screen.text().slice(before).includes('Enter fake API key'));
  writeFileSync(join(env.HOME, 'cancel-login'), '');
  await until(() => screen.text().slice(before).includes(' · '), 5000);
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
    // A later tool row moves the error and repaints it in the recorded output.
    await until(() => /[◐◓◑◒] gate/.test(screen.text()));
    await screen.shows(`/attach ${first.replace(/^.{8}/, '00000000')}\r`, 'Unknown session');
    await sleep(50);
    assert.equal(screen.frame().split('Unknown session').length - 1, 1, screen.frame());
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

test('PTY new inherits the session settings and lets options win', async (t) => {
  const h = home(t);
  const { env, fake, ok, json, messages, idle } = h;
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
  h.setParent(id, parentId);
  const known = new Set([id, parentId]);
  function created() {
    return createdSession(h, known);
  }
  const screen = await attached(t, env, id);
  await until(() => screen.text().includes('faux/faux-2:high'));

  await screen.switches('/new\r');
  const copy = created();
  assert.deepEqual(json(copy, 'meta'), original);
  screen.type('hello\r');
  await until(() => messages(copy).some((message) => message.role === 'assistant'));
  await idle(copy);
  assert.deepEqual(messages(id), []);

  await screen.shows('/new --agent bare\r', 'Select a model');
  const beforeOff = screen.text().length;
  await screen.switches('/new --model faux/faux-2\r');
  const offFrame = screen.text().slice(beforeOff);
  assert.ok(offFrame.includes('faux/faux-2'));
  assert.ok(!offFrame.includes('faux/faux-2:off'));
  assert.deepEqual(json(created(), 'meta'), { ...original, model: 'faux/faux-2' });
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

test('PTY renders updates applied before watch ends', async (t) => {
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
});

test('PTY session deleted after slopq.get before watch starts counts as deleted', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  h.extension(
    'delete-attach.mjs',
    `import { rmSync } from 'node:fs';
     export default api => api.registerCommand('delete-attach', (command, ctx) => {
       command.argument('<id>').action(async id => {
         const attach = ctx.commands.find(item => item.name === 'attach');
         if (!attach) throw new Error('missing attach command');
         const slopq = new Proxy(ctx.slopq, {
           get(target, property) {
             if (property === 'get') return async value => {
               const session = await target.get(value);
               rmSync(${JSON.stringify(path(id))}, { recursive: true, force: true });
               return session;
             };
             return Reflect.get(target, property);
           },
         });
         const parser = command.createCommand('slopq').exitOverride();
         const installed = parser.createCommand('attach').copyInheritedSettings(parser);
         attach.registrar(installed, { ...ctx, slopq });
         parser.addCommand(installed);
         await parser.parseAsync(['attach', id], { from: 'user' });
       });
     });`,
  );
  const screen = tty(t, env, '', 10, ['delete-attach', id]);
  await screen.done();
  const output = plain(screen.text());
  assert.ok(output.includes(`Session deleted: ${id}`));
  assert.ok(!existsSync(path(id)));
});

test('PTY session errors other than missing still reach the user', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  h.extension(
    'fail-watch.mjs',
    `export default api => api.registerCommand('fail-watch', (command, ctx) => {
       command.argument('<id>').action(async id => {
         const attach = ctx.commands.find(item => item.name === 'attach');
         if (!attach) throw new Error('missing attach command');
         const slopq = new Proxy(ctx.slopq, {
           get(target, property) {
             if (property === 'logs') return async function* () { throw new Error('logs failed'); };
             return Reflect.get(target, property);
           },
         });
         const parser = command.createCommand('slopq').exitOverride();
         const installed = parser.createCommand('attach').copyInheritedSettings(parser);
         attach.registrar(installed, { ...ctx, slopq });
         parser.addCommand(installed);
         await parser.parseAsync(['attach', id], { from: 'user' });
       });
     });`,
  );
  const screen = tty(t, env, id, 10, ['fail-watch', id]);
  await screen.done(1);
  assert.match(plain(screen.text()), /logs failed/);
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

test('PTY attach exits when the attached session directory is removed', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  rmSync(path(id), { recursive: true, force: true });
  await screen.done();
  assert.ok(screen.text().includes(`Session deleted: ${id}`));
  assert.ok(!existsSync(path(id)));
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

test('PTY shell-only commands reach the model when an extension command runs attach', async (t) => {
  const h = home(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  h.extension(
    'inner-attach.mjs',
    `export default api => api.registerCommand('inner-attach', (command, ctx) => {
       command.argument('<id>').action(async id => {
         const attach = ctx.commands.find(item => item.name === 'attach');
         if (!attach) throw new Error('missing attach command');
         const parser = command.createCommand('slopq').exitOverride();
         const installed = parser.createCommand('attach').copyInheritedSettings(parser);
         attach.registrar(installed, ctx);
         parser.addCommand(installed);
         await parser.parseAsync(['attach', id], { from: 'user' });
       });
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = tty(t, env, id, 10, ['inner-attach', id]);
  await until(() => plain(screen.text()).includes(' · '));
  screen.type('/run hello\r');
  await until(() => userTexts(messages(id)).includes('/run hello'));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['/run hello']);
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
    const detached = await Promise.race([done.then(() => true), sleep(5000).then(() => false)]);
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
  const detached = await Promise.race([done.then(() => true), sleep(5000).then(() => false)]);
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
  const detached = await Promise.race([done.then(() => true), sleep(5000).then(() => false)]);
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
  writeAgents(sub, 'Rules');
  writeAgent(sub, 'local', 'Local.');
  writeSkill(sub, 'tidy', '---\nname: tidy\ndescription: Tidy up\n---\nTidy.');
  const id = ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  const parent = ok(['new', '--model', 'faux/faux-1']).trim();
  h.setParent(id, parent);
  h.markUsed(id);
  const known = new Set([id, parent]);
  const screen = await attached(t, env, id);
  await screen.shows(`/ls --parent ${parent} --cwd .\r`, id);
  let before = screen.text().length;
  await screen.shows('/agents --cwd sub\r', 'sub/.agents/agents/local.md');
  assert.match(screen.text().slice(before), /agent\s+path/);
  before = screen.text().length;
  await screen.shows('/skills --cwd sub\r', 'sub/.agents/skills/tidy/SKILL.md');
  assert.match(screen.text().slice(before), /skill\s+path/);
  await screen.shows('/instructions --cwd sub\r', 'sub/AGENTS.md');
  await screen.switches('/new --cwd sub\r');
  screen.type('\x03');
  await screen.done();
  const created = createdSession(h, known);
  assert.ok(created);
  assert.equal(json(created, 'meta').cwd, sub);
});

test('PTY prompt prints the saved prompt unless options request a rebuild', async (t) => {
  const { env, ok } = home(t);
  const cwd = join(env.HOME, 'project');
  const sub = join(cwd, 'sub');
  mkdirSync(sub, { recursive: true });
  const original = writeAgent(
    env.HOME,
    'original',
    '---\nmodel: faux/faux-1\ntools: []\n---\nSaved prompt',
  );
  writeAgent(cwd, 'other', '---\ntools: []\n---\nOther prompt');
  const id = ok(['new', '--agent', 'original', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
  writeFileSync(original, '---\nmodel: faux/faux-1\ntools: []\n---\nChanged prompt');
  writeAgents(sub, 'Subdirectory rules');

  const screen = await attached(t, env, id);
  let before = screen.text().length;
  await screen.shows('/prompt\r', 'Saved prompt');
  assert.ok(!screen.text().slice(before).includes('Changed prompt'));

  before = screen.text().length;
  await screen.shows('/prompt --agent other\r', 'Other prompt');
  assert.ok(!screen.text().slice(before).includes('Saved prompt'));

  before = screen.text().length;
  screen.type('/prompt --cwd sub\r');
  await until(() => {
    const output = screen.text().slice(before);
    return output.includes('Changed prompt') && output.includes('Subdirectory rules');
  });
  screen.type('\x03');
  await screen.done();
});

test('PTY usage reports the attached tree without including unrelated sessions', async (t) => {
  const { env, ok, path, markUsed } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const other = ok(['new', '--model', 'faux/faux-1']).trim();
  markUsed(id);
  markUsed(other);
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
  const before = screen.text().length;
  await screen.shows('/usage\r', 'anthropic/attached');
  const output = screen.text().slice(before);
  assert.match(output, /model\s+cost\s+in\s+out\s+cache\s+errors/);
  assert.match(output, /\$1\.25/);
  assert.doesNotMatch(output, /other\/secret/);
  screen.type('\x03');
  await screen.done();
});

test('PTY usage reports an empty attached tree with a scoped message', async (t) => {
  const { env, ok, path, markUsed } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  markUsed(id);
  const midnight = new Date().setHours(0, 0, 0, 0);
  writeFileSync(
    path(id, 'messages.jsonl'),
    lines(assistantUsage(midnight, { model: 'faux/today', cost: 1 })),
  );
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  screen.type('/usage --before today\r');
  await until(
    () => plain(screen.text()).slice(before).includes('No usage in this session or its workers'),
    10000,
  );
  await screen.resize(10, 71);
  assert.match(screen.frame(), /\/usage --before today/);
  assert.match(screen.frame(), /No usage in this session or its workers/);
  screen.type('\x03');
  await screen.done();
});

test('PTY help lists the attach commands', async (t) => {
  const { env, fake, ok, extension, messages } = home(t);
  fake();
  extension(
    'greet.mjs',
    `export default api => {
       api.registerCommand('greet', (command) => {
         command.description('Print a greeting').argument('<name>').action(() => {});
         command.addHelpText('after', 'Greet help extra');
       });
       api.registerCommand('custom', (command) => {
         command.description('Print a custom line').helpGroup('Custom:').action(() => {});
       });
     };`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/hel', 'List commands');
  const before = screen.text().length;
  await screen.shows('\r', 'Show usage and estimated cost');
  const help = screen.text().slice(before);
  const sessionsAt = help.indexOf('Sessions:');
  const agentsAt = help.indexOf('Agents and models:');
  const packagesAt = help.indexOf('Packages:');
  const extensionsAt = help.indexOf('Extensions:');
  const customAt = help.indexOf('Custom:');
  const commandsAt = help.indexOf('Commands:');
  assert.ok(
    sessionsAt >= 0 &&
      agentsAt > sessionsAt &&
      packagesAt > agentsAt &&
      extensionsAt > packagesAt &&
      customAt > extensionsAt &&
      commandsAt > customAt,
    help,
  );
  const sessions = help.slice(sessionsAt, agentsAt);
  const agents = help.slice(agentsAt, packagesAt);
  const packages = help.slice(packagesAt, extensionsAt);
  const extensions = help.slice(extensionsAt, customAt);
  const custom = help.slice(customAt, commandsAt);
  const commands = help.slice(commandsAt);
  assert.doesNotMatch(help, /Examples:|Continue the last chat here/);
  function commandNames(text: string) {
    return text
      .split('\n')
      .map((line) => line.trim().replace(/^│\s*/, ''))
      .filter((line) => /^\/\S/.test(line))
      .map((line) => line.split(/\s+/)[0]);
  }
  assert.deepEqual(commandNames(sessions), [
    '/new',
    '/fork',
    '/result',
    '/ls',
    '/search',
    '/cancel',
    '/clear',
    '/rm',
    '/settle',
    '/get',
    '/set',
    '/logs',
  ]);
  assert.deepEqual(commandNames(agents), [
    '/agents',
    '/prompt',
    '/models',
    '/providers',
    '/login',
    '/logout',
  ]);
  assert.deepEqual(commandNames(packages), ['/install', '/uninstall']);
  assert.deepEqual(commandNames(extensions), [
    '/compact',
    '/greet',
    '/gui',
    '/instructions',
    '/plans',
    '/skills',
    '/attach',
    '/usage',
  ]);
  assert.match(extensions, /\/attach <id> +Attach to a session/);
  assert.match(sessions, /\/clear \[id\] +Clear session history/);
  assert.match(
    sessions,
    /\/rm \[id\.\.\.\] +Delete sessions and all their[\s│]+workers; history disappears from[\s│]+search and usage/,
  );
  assert.match(sessions, /\/new \[options\] +Create a session/);
  assert.doesNotMatch(sessions, /\/login|\/agents/);
  assert.match(agents, /\/agents \[options\] +List agents/);
  assert.match(agents, /\/login \[options\] <provider> +Sign in to a provider/);
  assert.doesNotMatch(agents, /\/attach|\/greet/);
  assert.match(extensions, /\/greet <name> +Print a greeting/);
  assert.match(extensions, /\/usage \[options\] +Show usage and estimated cost/);
  assert.doesNotMatch(extensions, /\/custom|\/help \[command\]/);
  assert.match(custom, /\/custom +Print a custom line/);
  assert.deepEqual(commandNames(commands), ['/help']);
  assert.match(commands, /\/help \[command\] +List commands/);
  assert.doesNotMatch(help, /\/\/text/);
  assert.doesNotMatch(help, /\/send/);

  for (const [command, usage, description] of [
    ['new', 'Usage: slopq new [options]', 'Create a session'],
    ['greet', 'Usage: slopq greet [options] <name>', 'Print a greeting'],
  ]) {
    const beforeHelp = screen.text().length;
    await screen.shows(`/help ${command}\r`, usage);
    const output = screen.text().slice(beforeHelp);
    assert.ok(output.includes(description), output);
  }
  function helpBody(output: string) {
    const start = output.lastIndexOf('Usage:');
    const end = output.indexOf('Greet help extra', start) + 'Greet help extra'.length;
    return output
      .slice(start, end)
      .replace(/\r/g, '')
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() && line.trim() !== '│')
      .join('\n');
  }
  await erase(screen);
  const beforeHelpGreet = screen.text().length;
  await screen.shows('/help greet\r', 'Greet help extra');
  const fromHelp = helpBody(screen.text().slice(beforeHelpGreet));
  await erase(screen);
  const beforeFlagGreet = screen.text().length;
  await screen.shows('/greet --help\r', 'Greet help extra');
  assert.equal(helpBody(screen.text().slice(beforeFlagGreet)), fromHelp);
  await erase(screen);
  await screen.shows('/help h', 'List commands');
  await erase(screen);
  await screen.shows('/help help\r', 'Usage: slopq help');
  await erase(screen);
  await screen.shows('/help n', 'Create a session');
  await erase(screen);
  await screen.shows('/help rm\r', 'session IDs (default: attached session)');
  await erase(screen);
  await screen.shows('/help send\r', "Unknown command 'send'");
  await screen.shows('/help missing\r', "Unknown command 'missing'");
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY a failed extension open reports its error and stays attached', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.extension(
    'bad-open.mjs',
    `export default api => api.registerCommand('bad-open', (command, ctx) => {
       command.action(() => ctx.open('00000000-0000-0000-0000-000000000000'));
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/bad-open\r', 'Unknown session');
  await sleep(50);
  assert.equal(screen.frame().split('Unknown session').length - 1, 1, screen.frame());
  screen.type('\x03');
  await screen.done();
});

test('PTY /logs prints the attached session through the command output', async (t) => {
  const h = localHome(t);
  const { env, ok, path } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    path(id, 'messages.jsonl'),
    `${JSON.stringify({
      role: 'user',
      content: [{ type: 'text', text: 'hello slash logs' }],
      timestamp: 1,
    })}\n`,
  );
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  screen.type('/logs\r');
  await until(() =>
    /i \/logs\b[^\n]*\d+(?:ms|\.\ds)[^\n]*▾[\s\S]*?\[user\][\s\S]*?hello slash logs/.test(
      plain(screen.text().slice(before)),
    ),
  );
  screen.type('\x03');
  await screen.done();
});

test('PTY help replaces an extension help command', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.fake();
  h.extension(
    'help.mjs',
    `export default api => api.registerCommand('help', (command, ctx) => {
       command.description('Extension help').action(() => ctx.print('extension help'));
     });`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/help\r', '/new');
  assert.doesNotMatch(screen.text(), /extension help|cannot\s+add command 'help'/);
  await erase(screen);
  await screen.shows('/new --help\r', 'Usage: slopq new');
  screen.type('\x03');
  await screen.done();
});
