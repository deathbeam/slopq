import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Text, visibleWidth } from '@earendil-works/pi-tui';
import { Command } from 'commander';
import { slopq } from 'slopq';

import { createSlopq } from '../../src/api.ts';
import { builtinCommands, installCommand } from '../../src/commands.ts';
import { createSession, type Session, type SessionState } from '../../src/session.ts';
import { sessionSubject } from '../../src/text.ts';
import { PendingInputs, renderFooter } from '../../src/tui/attach.ts';
import { Transcript } from '../../src/tui/transcript.ts';
import {
  attached,
  attachFixture,
  erase,
  firstUserText,
  fullRedraw,
  holdDirectoryGate,
  holdReasoning,
  listedIds,
  plain,
  tty,
  userTexts,
  wrapFlock,
} from '../support/attach-helpers.ts';
import { authPath, readAuth } from '../support/auth-fixture.ts';
import {
  createdSession,
  holdRunnerLock,
  home,
  localHome,
  until,
  writeAgent,
  writeAgents,
  writeSkill,
} from '../support/home.ts';
import { emptyPlan, writePlan } from '../support/plan-fixture.ts';
import {
  assistant,
  assistantUsage,
  call,
  end,
  lines,
  result,
  start,
  usage,
} from '../support/transcript-fixture.ts';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

function fakeWlPaste(bin: string) {
  writeFileSync(
    join(bin, 'wl-paste'),
    `#!/bin/sh
case "$*" in
  *"--type text"*) cat "$WL_PASTE_TEXT" 2>/dev/null || exit 1;;
  *) cat "$WL_PASTE_IMAGE" 2>/dev/null || exit 1;;
esac`,
    { mode: 0o755 },
  );
}

async function waitFooter(
  screen: Awaited<ReturnType<typeof attached>>,
  state: SessionState,
  before: number,
) {
  const footer = `${state} · default · faux/faux-1`;
  await until(() => screen.text().slice(before).includes(footer));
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
        cacheTokens: 1200,
      },
      theme,
    });
    const prefix = kind === 'context' ? `ctx ${raw}/100 ` : 'cache 1.2k ';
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
    usage: { context: { tokens: 70, window: 100 }, cache: 0.9, cacheTokens: 1200 },
    theme: new Transcript().theme,
  };
  const full = renderFooter({ ...options, width: 500 });
  const text = plain(full);
  assert.ok(text.includes('orchestrator'));
  assert.ok(text.includes('combo/strong:high'));
  assert.ok(text.includes('ctx 70/100 70%'));
  assert.ok(text.includes('cache 1.2k 90%'));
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
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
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
    return pending.refresh(dir, ids, transcript.committed, transcript.theme);
  }
  function rows(width = 120) {
    return pending
      .render(width)
      .map((line) => plain(line).trim())
      .filter(Boolean);
  }
  const unsafe = 'first\n\x1b]52;c;secret\x07\t\u202e' + 'x'.repeat(100);
  request('b', 'same text');
  request('a', 'same text');
  request('c', unsafe);
  assert.equal(await refresh(), true);
  const spaced = pending.render(120).map((line) => plain(line).trim());
  assert.deepEqual(spaced.slice(0, 4), ['', '… same text', '', '']);
  assert.equal(spaced.length, 12);
  assert.deepEqual(rows(), ['… same text', '… same text', `… ${sessionSubject(unsafe)}`]);
  assert.ok(
    pending
      .render(120)
      .some((line) => line.includes('\x1b[38;5;3m') && plain(line).includes('… same text')),
  );
  assert.equal(await refresh(), false);
  request('a', 'changed in place');
  assert.equal(await refresh(), false);
  assert.deepEqual(rows().slice(0, 2), ['… same text', '… same text']);
  for (const width of [4, 9, 24])
    assert.ok(pending.render(width).every((line) => visibleWidth(line) <= width));
  assert.doesNotMatch(rows().join(''), /secret|\u202e|\x1b\]52/);

  commit('a', 'same text');
  assert.equal(await refresh(), true);
  assert.ok(existsSync(h.path(session.id, 'inbox/a')));
  assert.equal(rows().filter((row) => row === '… same text').length, 1);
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
  assert.deepEqual(rows(), ['… same text', `… ${sessionSubject(unsafe)}`]);
  assert.equal(plain(transcript.render(200).join('\n')).match(/> same text/g)?.length, 1);

  for (const id of h.pending(session.id)) rmSync(h.path(session.id, `inbox/${id}`));
  writeFileSync(h.path(session.id, 'messages.jsonl'), '');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'clear' }));
  await refresh();
  assert.deepEqual(rows(), []);
  assert.deepEqual(pending.render(120), []);
  assert.equal(transcript.committed.size, 0);
  request('d', 'after clear');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'interrupt', runId: 'held' }));
  writeFileSync(h.path(session.id, 'inbox/invalid'), JSON.stringify({ text: 42 }));
  writeFileSync(h.path(session.id, 'inbox/malformed'), '{');
  writeFileSync(h.path(session.id, 'inbox/null'), 'null');
  symlinkSync('missing-target', h.path(session.id, 'inbox/gone'));
  mkdirSync(h.path(session.id, 'inbox/z-directory'));
  await refresh();
  assert.deepEqual(rows(), ['… after clear']);
  assert.equal(await refresh(), false);
  request('malformed', 'now valid');
  await refresh();
  assert.deepEqual(rows(), ['… after clear', '… now valid']);
  rmSync(h.path(session.id, 'inbox/malformed'));
  rmSync(h.path(session.id, 'inbox/d'));
  await refresh();
  assert.deepEqual(rows(), []);
  assert.deepEqual(pending.render(120), []);
});

test('PTY footer replays and follows context and the summed session cache rate and amount', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const session = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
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
  await until(() => plain(screen.text()).includes('ctx 60k/200k 30% · cache 0 0%'));

  appendFileSync(
    log,
    lines({
      type: 'assistant_end',
      stopReason: 'stop',
      contextWindow: 200000,
      usage: usage(1000, 24000, 99000, 0),
    }),
  );
  const stats = 'ctx 124k/200k 62% · cache 99k 66%';
  await until(() => plain(screen.text()).includes('ctx 124k/200k 62%'));
  await screen.resize(10, 90);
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
  await screen.resize(10, 90);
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
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({ cwd: env.HOME }, parent);
  const grandchild = await createSession({ cwd: env.HOME }, worker);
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
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({ cwd: env.HOME }, parent);
  const grandchild = await createSession({ cwd: env.HOME }, worker);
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
  const session = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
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
  env.NODE_OPTIONS = `--import=${new URL('../support/runner-fixture.ts', import.meta.url).href}`;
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
      text.includes('… own queued') &&
      text.includes('… [worker 1234-5678 stop] report') &&
      text.includes('… final marker')
    );
  });
  function expected() {
    return h.pending(id).map((requestId) => {
      const { text } = JSON.parse(readFileSync(path(id, `inbox/${requestId}`), 'utf8'));
      return `… ${sessionSubject(text)}`;
    });
  }
  function previews(frame: string) {
    return frame
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('… '));
  }
  await screen.resize(12, 120);
  assert.deepEqual(previews(screen.frame()), expected());
  assert.equal(previews(screen.frame()).filter((line) => line === '… same text').length, 2);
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
  await until(() => plain(reattached.text()).includes('… own queued'));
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
  const session = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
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
  env.NODE_OPTIONS = `${env.NODE_OPTIONS} --import=${new URL('../support/runner-fixture.ts', import.meta.url).href}`;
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

test('attached ls lists the session and its direct workers by default', async (t) => {
  const { env, markUsed } = localHome(t);
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({ cwd: env.HOME }, parent);
  const grandchild = await createSession({ cwd: env.HOME }, worker);
  const otherParent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const otherWorker = await createSession({ cwd: env.HOME }, otherParent);
  for (const session of [parent, worker, grandchild, otherParent, otherWorker])
    markUsed(session.id);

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

test('PTY EOF detaches without cancelling an active tool or its runner', async (t) => {
  const { env, ok, json, idle } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const gate = join(env.HOME, 'tool');
  const screen = tty(t, env, id);
  env.NODE_OPTIONS = `--import=${new URL('../support/runner-fixture.ts', import.meta.url)}`;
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
  assert.equal(ok(['last', id]), 'result\n');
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
  const outputRows = screen.frame().split('\n');
  const title = outputRows.findIndex((row) => row.includes('/output --value first'));
  assert.ok(title >= 0);
  assert.equal(outputRows[title + 1]?.trim(), '');
  assert.match(outputRows[title + 2] ?? '', /note-first/);
  for (const word of ['/output', '--value', 'first'])
    assert.ok(screen.rawFrame().includes(`\x1b[38;5;5m\x1b[1m${word}\x1b[22m`));
  assert.ok(screen.frame().indexOf('note-first') < screen.frame().indexOf('─'));

  await screen.shows('/output --value second\r', 'note-second');
  await screen.resize(10, 70);
  assert.match(screen.frame(), /note-second/);
  assert.doesNotMatch(screen.frame(), /note-first/);
  assert.doesNotMatch(screen.frame(), /\/output --value first/);

  ok(['send', id, 'outside']);
  await idle(id);
  await screen.resize(10, 71);
  await until(() => screen.frame().includes('outside'));
  assert.match(screen.frame(), /note-second/);
  assert.match(screen.frame(), /outside/);

  screen.type('/empty\r');
  // Let the empty command clear the panel before forcing a full redraw.
  await sleep(100);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /note-second/);
  assert.doesNotMatch(screen.frame(), /\/output --value second|\/empty/);
  screen.type('\x03');
  await screen.done();
});

test('PTY shows a pending command while it runs, replaces it, and clears it when empty', async (t) => {
  const h = home(t);
  const { env, fake, ok, extension } = h;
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
       api.registerCommand('fast', (command, ctx) => {
         command.action(() => ctx.print('fast-output'));
       });
       api.registerCommand('slow', (command, ctx) => {
         command.action(async () => {
           await wait();
           ctx.print('slow-output');
         });
       });
       api.registerCommand('slowfail', command => {
         command.action(async () => {
           await wait();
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
  function text() {
    return plain(screen.text());
  }

  const fast = text().length;
  screen.type('/fast\r');
  await until(() => text().slice(fast).includes('fast-output'));
  assert.doesNotMatch(text().slice(fast), /… \/fast/);

  writeFileSync(gate, '');
  const slow = text().length;
  screen.type('/slow\r');
  await until(() => text().slice(slow).includes('… /slow'));
  assert.doesNotMatch(text().slice(slow), /slow-output/);
  rmSync(gate);
  await until(() => text().slice(slow).includes('slow-output'));
  await screen.resize(10, 71);
  assert.match(screen.frame(), /slow-output/);
  assert.doesNotMatch(screen.frame(), /… \/slow/);

  writeFileSync(gate, '');
  const failed = text().length;
  screen.type('/slowfail\r');
  await until(() => text().slice(failed).includes('… /slowfail'));
  rmSync(gate);
  await until(() => text().slice(failed).includes('slow-failure'));
  await screen.resize(10, 70);
  assert.match(screen.frame(), /Error:/);
  assert.match(screen.frame(), /slow-failure/);
  assert.doesNotMatch(screen.frame(), /… \/slowfail/);

  writeFileSync(gate, '');
  const quiet = text().length;
  screen.type('/quiet\r');
  await until(() => text().slice(quiet).includes('… /quiet'));
  rmSync(gate);
  await until(() => existsSync(done));
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /… \/quiet|\/quiet/);

  writeFileSync(gate, '');
  const escaped = text().length;
  screen.type('/slow\r');
  await until(() => text().slice(escaped).includes('… /slow'));
  screen.type('\x1b');
  // Let Escape clear the pending panel before forcing a full redraw.
  await sleep(50);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /… \/slow/);
  rmSync(gate);
  const afterEscape = text().length;
  await until(() => text().slice(afterEscape).includes('slow-output'));
  await screen.resize(10, 71);
  assert.match(screen.frame(), /slow-output/);
  assert.doesNotMatch(screen.frame(), /… \/slow/);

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
    assert.doesNotMatch(screen.frame(), new RegExp(`/output ${note}`));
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
  await screen.pressEscape();
  await screen.resize(10, 71);
  assert.match(screen.frame(), /escape-note/);
  assert.doesNotMatch(screen.frame(), /List and read plans/);

  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /escape-note/);
  assert.doesNotMatch(screen.frame(), /\/output/);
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

  await screen.pressEscape();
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

  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.match(screen.frame(), /Select a model/);
  screen.type('\x03');
  await screen.done();
});

test('PTY trailing ANSI text does not add a pinned row', async (t) => {
  const { env, fake, ok, extension } = home(t);
  fake();
  const boundary = `${Array.from({ length: 5 }, (_, i) => `boundary-${i + 1}`).join('\n')}\n\x1b[31m`;
  extension(
    'output.mjs',
    `export default api => {
       api.registerCommand('boundary', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(boundary)})));
       api.registerCommand('ansi-empty', (command, ctx) => command.action(() => ctx.print(' \\n\\x1b[31m')));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  await screen.shows('/boundary\r', 'boundary-5');
  await screen.resize(10, 71);
  for (let i = 1; i <= 5; i++) assert.match(screen.frame(), new RegExp(`boundary-${i}`));
  const pinnedRows = screen.frame().split('\n');
  const editor = pinnedRows.findIndex((row) => row.includes('─'));
  assert.equal(pinnedRows[editor - 1]?.trim(), '');

  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /boundary-[1-5]/);
  assert.equal(
    screen
      .frame()
      .split('\n')
      .findIndex((row) => row.includes('─')),
    0,
  );

  await screen.shows('/boundary\r', 'boundary-5');
  screen.type('/ansi-empty\r');
  // Let the empty command clear the boundary panel before forcing a full redraw.
  await sleep(100);
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /boundary-[1-5]/);
  assert.equal(
    screen
      .frame()
      .split('\n')
      .findIndex((row) => row.includes('─')),
    0,
  );
  screen.type('\x03');
  await screen.done();
});

test('PTY output taller than the terminal stays pinned and Esc restores the editor', async (t) => {
  const { env, fake, ok, path, extension } = home(t);
  fake();
  const tall = Array.from({ length: 20 }, (_, i) => `tall-${i + 1}`).join('\n');
  extension(
    'output.mjs',
    `export default api => {
       api.registerCommand('tall', (command, ctx) => command.action(() => ctx.print(${JSON.stringify(tall)})));
       api.registerCommand('short', (command, ctx) => command.action(() => ctx.print('short-output')));
     }`,
  );
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const log = path(id, 'events.jsonl');
  const screen = await attached(t, env, id);
  await screen.shows('/tall\r', 'tall-20');
  await screen.resize(10, 71);
  let rows = screen.frame().trimEnd().split('\n');
  assert.match(screen.frame(), /tall-20/);
  assert.match(rows.at(-2) ?? '', /─/);
  assert.match(rows.at(-1) ?? '', /Ctrl\+C detach/);

  const before = screen.text().length;
  appendFileSync(log, lines({ type: 'text_delta', delta: 'streamed-while-pinned' }));
  await until(() => screen.text().slice(before).includes('streamed-while-pinned'));
  await screen.resize(10, 72);
  rows = screen.frame().trimEnd().split('\n');
  assert.match(screen.frame(), /tall-20/);
  assert.match(screen.frame(), /streamed-while-pinned/);
  assert.match(rows.at(-2) ?? '', /─/);
  assert.match(rows.at(-1) ?? '', /Ctrl\+C detach/);

  await screen.pressEscape();
  await screen.resize(10, 73);
  rows = screen.frame().trimEnd().split('\n');
  assert.doesNotMatch(screen.frame(), /tall-[\d]+/);
  assert.doesNotMatch(screen.frame(), /\/tall/);
  assert.match(screen.frame(), /streamed-while-pinned/);
  assert.match(rows.at(-2) ?? '', /─/);
  assert.match(rows.at(-1) ?? '', /Ctrl\+C detach/);
  await screen.shows('/short\r', 'short-output');
  screen.type('\x03');
  await screen.done();
});

test('PTY command output and error stay pinned until Esc', async (t) => {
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
  await screen.pressEscape();
  await screen.resize(10, 71);
  assert.doesNotMatch(screen.frame(), /five-[1-5]/);

  await screen.shows('/error\r', 'combined-error');
  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /combined-error/);

  await screen.shows('/both\r', 'combined-error');
  await screen.resize(10, 71);
  assert.match(screen.frame(), /five-5/);
  assert.match(screen.frame().replace(/\s+/g, ' '), /combined-error/);
  await screen.pressEscape();
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /five-5|combined-error/);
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
  // Let the empty command clear the panel before forcing a full redraw.
  await sleep(100);
  await screen.resize(10, 70);
  assert.doesNotMatch(screen.frame(), /resize-/);
  screen.type('\x03');
  await screen.done();
});

for (const [scheme, background, foreground, high, low, reportInk] of [
  ['dark', '#101010', '#f0f0f0', 54, 22, '224;144;224'],
  ['light', '#f0f0f0', '#101010', 234, 202, '112;32;112'],
] as const) {
  test(`PTY applies a late ${scheme} palette to existing blocks without changing the draft`, async (t) => {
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
        { type: 'user', text: 'question' },
        { ...start('running'), toolName: 'running' },
        { type: 'user', text: '[worker 123 stop] report' },
        end('x'),
        { ...end('y'), isError: true },
        { type: 'error', message: 'oops' },
        { type: 'text_delta', delta: '`inline`' },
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
    function exactLine(output: string, text: string) {
      return output.split('\n').find((line) => plain(line).trim() === text);
    }
    assert.ok(plain(fallback).includes(' > question'));
    assert.match(fallback, /\x1b\]11;\?\x07/);
    assert.match(fallback, /\x1b\]4;15;\?\x07/);
    assert.ok(exactLine(fallback, 'sample')?.includes('\x1b[38;5;2m'));
    assert.ok(exactLine(fallback, 'running …')?.includes('\x1b[38;5;3m'));
    assert.ok(exactLine(fallback, 'sample failed')?.includes('\x1b[38;5;1m'));
    assert.ok(hasColoredLine(fallback, '… queued', '\x1b[38;5;3m'));
    assert.match(fallback, /\x1b\[38;5;1m.*Error:/);
    assert.match(fallback, /\x1b\[38;5;3minline/);
    assert.doesNotMatch(fallback, /\x1b\[48;|\x1b\[38;2;/);

    screen.type('draft');
    await until(() => screen.text().includes('draft'));
    await screen.resize(40, 100);
    const before = screen.text().length;
    const palette = ['#000000', '#d03030', '#30d030', '#d0d030', '#3030d0', '#d030d0'];
    const replies = Array.from(
      { length: 16 },
      (_, i) => `\x1b]4;${i};${palette[i] ?? foreground}\x07`,
    );
    screen.type(
      `\x1b[?1;2c\x1b]10;${foreground}\x07\x1b]11;${background}\x07${replies.join('')}\x1b[?1;2c`,
    );
    await until(() => /inline[^]*\x1b\[\?2026l/.test(screen.text().slice(before)));
    const redraw = screen.text().slice(before);
    function tint(r: number, g: number, b: number) {
      return `\x1b[48;2;${r};${g};${b}m`;
    }
    assert.ok(hasColoredLine(redraw, '> question', tint(low, low, high)));
    for (const [text, color] of [
      ['sample', tint(low, high, low)],
      ['running …', tint(high, high, low)],
      ['sample failed', tint(high, low, low)],
    ] as const)
      assert.ok(exactLine(redraw, text)?.includes(color), text);
    for (const [text, color] of [
      ['question', tint(low, low, high)],
      ['worker', tint(high, low, high)],
      ['… queued', tint(high, high, low)],
      ['command-output', tint(high, low, high)],
      ['oops', tint(high, low, low)],
    ])
      assert.ok(hasColoredLine(redraw, text, color), text);
    assert.match(redraw, /\x1b\[38;2;\d+;\d+;\d+minline/);
    assert.doesNotMatch(redraw, /\x1b\[38;5;/);
    const commandTitle = redraw.split('\n').find((line) => line.includes('/output'));
    assert.ok(commandTitle?.includes(`\x1b[38;2;${reportInk}m\x1b[1m/output`), commandTitle);
    assert.ok(commandTitle?.includes(tint(high, low, high)), commandTitle);
    const reasoning = redraw.split('\n').find((line) => line.includes('pinned-reasoning'));
    assert.ok(reasoning?.includes('\x1b[2m'), reasoning);
    assert.doesNotMatch(reasoning ?? '', /\x1b\[48;/);

    release();
    writeFileSync(path(id, 'status.json'), JSON.stringify({ state: 'idle' }));
    rmSync(path(id, 'thinking.json'));
    rmSync(path(id, 'inbox/queued'));
    appendFileSync(path(id, 'events.jsonl'), lines({ ...end('running'), toolName: 'running' }));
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
  env.NODE_OPTIONS = `--import=${new URL('../support/runner-fixture.ts', import.meta.url)}`;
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
test('PTY reasoning wraps without extra styled rows', async (t) => {
  const h = home(t);
  const { env, ok, path } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const thinking = '1234 5678 9012';
  const release = holdReasoning(t, path, id, thinking);
  const screen = tty(t, env, id);
  await until(() => plain(screen.text()).includes('9012'));
  await screen.resize(10, 4);
  const rows = screen.frame().replaceAll('\r', '').split('\n');
  const editor = rows.findIndex((row) => row.includes('─'));
  const expected = [...new Text(thinking, 1, 0).render(4).map(plain), ''];
  assert.deepEqual(
    rows.slice(0, editor).map((row) => row.trimEnd()),
    expected.map((row) => row.trimEnd()),
  );
  release();
  screen.type('\x03');
  await screen.done();
});

test('PTY shows all live thinking above the editor until the answer starts', async (t) => {
  const h = home(t);
  const { env, ok, path, idle } = h;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `--import=${new URL('../support/runner-fixture.ts', import.meta.url).href}`;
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
  // The transcript has the same text, so wait for the finished panel and not a redraw.
  await until(() => /^ \/last\s+final-answer/m.test(text().slice(before)));
  before = text().length;
  screen.type('/ls\r');
  await until(() => text().slice(before).includes(other));
  const listing = text().slice(before);
  assert.match(listing, /id\s+agent\s+state\s+age\s+cwd\s+prompt/);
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
  await until(
    () =>
      text().includes('Ctrl+C detach') &&
      text().includes('Error:') &&
      text().includes('pty broken'),
  );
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
  const { env, ok, messages } = h;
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
  await until(() => text().includes('Ctrl+C detach'));
  for (const [input, output] of [
    ['/ext get', "missing required argument 'id'"],
    ['/ext get --help', 'Usage: slopq ext get'],
    ['/ext nope', "unknown command 'nope'"],
  ]) {
    const before = text().length;
    screen.type(`${input}\r`);
    await until(() => text().slice(before).includes(output));
  }
  await sleep(100);
  assert.deepEqual(userTexts(messages(id)), []);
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
  const screen = tty(t, env, id, 20);
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes('Ctrl+C detach'));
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
  // Let the secret reach the prompt before cancelling without Enter.
  await sleep(50);
  screen.type('\x03');
  await until(() => text().slice(before).includes('Login cancelled'));
  await until(() => text().slice(before).includes('idle · default'));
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
  await until(() => text().includes('Ctrl+C detach'));
  writeFileSync(
    path(id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  writeFileSync(
    path(id, 'thinking.json'),
    JSON.stringify({ runId: 'held', text: 'pinned-reasoning' }),
  );
  writeFileSync(path(id, 'inbox/queued'), JSON.stringify({ text: 'pinned-queued' }));
  const release = holdRunnerLock(t, path(id, 'lock'));
  await until(() => text().includes('pinned-reasoning') && text().includes('… pinned-queued'));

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
  await screen.resize(20, 71);
  const frame = screen.frame();
  assert.ok(frame.indexOf('pinned-reasoning') < frame.indexOf('… pinned-queued'));
  assert.ok(frame.indexOf('… pinned-queued') < frame.indexOf('Logged in to fake'));
  assert.match(frame, /Ctrl\+C detach/);
  release();
  writeFileSync(path(id, 'status.json'), JSON.stringify({ state: 'idle' }));
  rmSync(path(id, 'thinking.json'));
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

test('PTY interrupt and clear use the attached session without entering chat', async (t) => {
  const h = home(t);
  const { env, ok, path, messages, events, idle } = h;
  h.fake();
  attachFixture(h);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `${env.NODE_OPTIONS} --import=${new URL('../support/runner-fixture.ts', import.meta.url).href}`;
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  const screen = tty(t, env, id);
  function text() {
    return plain(screen.text());
  }
  await until(() => text().includes('Ctrl+C detach'));
  screen.type('tool\r');
  await until(() => existsSync(join(env.HOME, 'tool-ready')) && text().includes('gate …'));
  await screen.resize(10, 71);
  const running = screen
    .rawFrame()
    .split('\n')
    .find((line) => plain(line).includes('gate …'));
  assert.ok(running?.includes('\x1b[38;5;3m'), running);
  screen.type('/interrupt\r');
  await until(() => existsSync(join(env.HOME, 'aborted')));
  assert.deepEqual(userTexts(messages(id)), ['tool']);
  rmSync(gate);
  await idle(id);
  await until(() => text().includes('gate failed'));
  await screen.resize(10, 72);
  const interrupted = screen
    .rawFrame()
    .split('\n')
    .find((line) => plain(line).includes('gate failed'));
  assert.ok(interrupted?.includes('\x1b[38;5;1m'), interrupted);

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
  env.NODE_OPTIONS = `--import=${new URL('../support/runner-fixture.ts', import.meta.url)}`;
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
    await screen.shows('hello\r', '> hello');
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

test('PTY attach exits when the attached session directory is removed', async (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  rmSync(path(id), { recursive: true, force: true });
  await screen.done();
  assert.ok(screen.text().includes(`Session deleted: ${id}`));
  assert.ok(!existsSync(path(id)));
});

test('PTY shell-only commands show an error instead of reaching the model', async (t) => {
  const { env, fake, ok, messages, events } = home(t);
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  for (const name of ['send', 'wait', 'events', 'run'])
    await screen.shows(`/${name} ${id} text\r`, `/${name} only works in the shell`);
  await sleep(100);
  assert.deepEqual(messages(id), []);
  assert.deepEqual(events(id), []);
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

test('PTY detaches while a footer directory gate is held', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({ cwd: env.HOME }, parent);
  const screen = await attached(t, env, parent.id);
  writeFileSync(
    path(worker.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const held = holdDirectoryGate(t, path(worker.id), env.HOME);
  let done: Promise<void> | undefined;
  try {
    await until(() => existsSync(held.ready));
    // Let the attach loop poll the held directory gate before detaching.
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

test('PTY footer finishes a slow check during continuous transcript appends', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  wrapFlock(
    h,
    'slow-footer',
    'if test -e "$HOME/slow-footer" && test "$1" = "-n"; then sleep 0.02; fi',
  );
  const parent = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const screen = await attached(t, env, parent.id);
  const releases = [];
  for (let i = 0; i < 25; i++) {
    const worker = await createSession({ cwd: env.HOME }, parent);
    writeFileSync(
      path(worker.id, 'status.json'),
      JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
    );
    releases.push(holdRunnerLock(t, path(worker.id, 'lock')));
  }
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
  await screen.shows('\r', 'estimates from saved replies');
  const help = screen.text().slice(before);
  const sessionsAt = help.indexOf('Sessions:');
  const agentsAt = help.indexOf('Agents and models:');
  const extensionsAt = help.indexOf('Extensions:');
  const customAt = help.indexOf('Custom:');
  const commandsAt = help.indexOf('Commands:');
  assert.ok(
    sessionsAt >= 0 &&
      agentsAt > sessionsAt &&
      extensionsAt > agentsAt &&
      customAt > extensionsAt &&
      commandsAt > customAt,
    help,
  );
  const sessions = help.slice(sessionsAt, agentsAt);
  const agents = help.slice(agentsAt, extensionsAt);
  const extensions = help.slice(extensionsAt, customAt);
  const custom = help.slice(customAt, commandsAt);
  const commands = help.slice(commandsAt);
  assert.match(sessions, /\/attach <id> +Attach to a session/);
  assert.match(sessions, /\/clear \[id\] +Clear model history/);
  assert.match(sessions, /\/new \[options\] +Create a session/);
  assert.doesNotMatch(sessions, /\/login|\/agents/);
  assert.match(agents, /\/agents \[options\] +List effective agents/);
  assert.match(agents, /\/login \[options\] <provider> +Sign in to a provider/);
  assert.doesNotMatch(agents, /\/attach|\/greet/);
  assert.match(extensions, /\/greet <name> +Print a greeting/);
  assert.match(extensions, /\/usage \[options\] +Show per-model usage/);
  assert.doesNotMatch(extensions, /\/custom|\/help \[command\]/);
  assert.match(custom, /\/custom +Print a custom line/);
  assert.match(commands, /\/help \[command\] +List commands/);
  assert.doesNotMatch(help, /\/\/text/);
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
  function helpBody(output: string) {
    const start = output.lastIndexOf('Usage:');
    const end = output.indexOf('Greet help extra', start) + 'Greet help extra'.length;
    return output
      .slice(start, end)
      .replace(/\r/g, '')
      .split('\n')
      .map((line) => line.trimEnd())
      .filter(Boolean)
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
  await screen.shows('/help send\r', '/send only works in the shell');
  await screen.shows('/help missing\r', "Unknown command 'missing'");
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY Ctrl+V pastes clipboard images, sends markers and drops deleted ones', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  const image = join(env.HOME, 'clip.png');
  const text = join(env.HOME, 'clip.txt');
  writeFileSync(image, Buffer.from(png, 'base64'));
  fakeWlPaste(bin);
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_IMAGE = image;
  env.WL_PASTE_TEXT = text;
  const screen = await attached(t, env, id);

  screen.type('look ');
  screen.type('\x16');
  await until(() => screen.text().includes('[image 1]'));
  screen.type('\r');
  await until(() => messages(id).some((message) => message.role === 'user'));
  await idle(id);
  assert.deepEqual(
    (await Array.fromAsync(slopq.messages(id))).find((message) => message.role === 'user')?.content,
    [
      { type: 'text', text: 'look [image 1]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ],
  );

  writeFileSync(image, 'not an image');
  writeFileSync(text, 'should not paste');
  const invalidAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(invalidAt).includes('not a PNG, JPEG, GIF or WebP file'));
  await sleep(100);
  assert.ok(!screen.text().slice(invalidAt).includes('should not paste'));

  writeFileSync(image, Buffer.from(png, 'base64'));
  const pasteAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(pasteAt).includes('[image 2]'));
  screen.type('\x7f'.repeat('[image 2]'.length));
  screen.type('plain\r');
  await until(() => messages(id).filter((message) => message.role === 'user').length === 2);
  await idle(id);
  const users = (await Array.fromAsync(slopq.messages(id))).filter(
    (message) => message.role === 'user',
  );
  assert.deepEqual(users[1]?.content, [{ type: 'text', text: 'plain' }]);

  rmSync(image);
  rmSync(text);
  const missingAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(missingAt).includes('Nothing to paste'));
  screen.type('\x03');
  await screen.done();
});

test('PTY history recall sends a pasted image again', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  const image = join(env.HOME, 'clip.png');
  writeFileSync(image, Buffer.from(png, 'base64'));
  writeFileSync(join(bin, 'wl-paste'), '#!/bin/sh\ncat "$WL_PASTE_IMAGE"\n', { mode: 0o755 });
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_IMAGE = image;
  const screen = await attached(t, env, id);

  screen.type('again ');
  screen.type('\x16');
  await until(() => screen.text().includes('[image 1]'));
  screen.type('\r');
  await until(() => messages(id).some((message) => message.role === 'user'));
  await idle(id);

  screen.type('\x1b[A');
  await sleep(100);
  screen.type('\r');
  await until(() => messages(id).filter((message) => message.role === 'user').length === 2);
  await idle(id);
  const users = (await Array.fromAsync(slopq.messages(id))).filter(
    (message) => message.role === 'user',
  );
  for (const user of users) {
    assert.deepEqual(user.content, [
      { type: 'text', text: 'again [image 1]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);
  }
  screen.type('\x03');
  await screen.done();
});

test('PTY Ctrl+V pastes clipboard text with normal paste behavior', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  fakeWlPaste(bin);
  const image = join(env.HOME, 'clip.png');
  const text = join(env.HOME, 'clip.txt');
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_IMAGE = image;
  env.WL_PASTE_TEXT = text;
  const screen = await attached(t, env, id);

  writeFileSync(text, 'from the clipboard');
  screen.type('\x16');
  await until(() => screen.text().includes('from the clipboard'));
  screen.type('\r');
  await until(() => userTexts(messages(id)).includes('from the clipboard'));
  await idle(id);

  const long = Array.from({ length: 11 }, (_, index) => `line ${index + 1}`).join('\n');
  writeFileSync(text, long);
  screen.type('\x16');
  await until(() => screen.text().includes('[paste #1 +11 lines]'));
  await sleep(150);
  assert.deepEqual(userTexts(messages(id)), ['from the clipboard']);
  assert.deepEqual(h.pending(id), []);
  screen.type('\r');
  await until(() => userTexts(messages(id)).length === 2);
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['from the clipboard', long]);

  writeFileSync(text, 'before\x1b[201~\rafter');
  const escapeAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(escapeAt).includes('before[201~'));
  await sleep(150);
  assert.deepEqual(userTexts(messages(id)), ['from the clipboard', long]);
  assert.deepEqual(h.pending(id), []);
  assert.ok(screen.text().slice(escapeAt).includes('after'));
  await erase(screen);

  writeFileSync(image, Buffer.from(png, 'base64'));
  writeFileSync(text, 'text should lose');
  const imageAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(imageAt).includes('[image 1]'));
  await sleep(150);
  assert.ok(!screen.text().slice(imageAt).includes('text should lose'));
  await erase(screen);

  rmSync(image);
  rmSync(text);
  const emptyAt = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(emptyAt).includes('Nothing to paste'));
  assert.deepEqual(userTexts(messages(id)), ['from the clipboard', long]);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter waits for a pending text clipboard paste', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  const text = join(env.HOME, 'clip.txt');
  const started = join(env.HOME, 'wl-paste-started');
  const gate = join(env.HOME, 'wl-paste-gate');
  writeFileSync(text, 'pending text');
  writeFileSync(
    join(bin, 'wl-paste'),
    `#!/bin/sh
case "$*" in
  *"--type text"*)
    : > "$WL_PASTE_STARTED"
    while [ -e "$WL_PASTE_GATE" ]; do sleep 0.02; done
    cat "$WL_PASTE_TEXT"
    ;;
  *) exit 1;;
esac`,
    { mode: 0o755 },
  );
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_TEXT = text;
  env.WL_PASTE_STARTED = started;
  env.WL_PASTE_GATE = gate;
  writeFileSync(gate, '');
  const screen = await attached(t, env, id);

  screen.type('\x16');
  await until(() => existsSync(started));
  screen.type('\x16');
  screen.type('\r');
  await sleep(200);
  assert.deepEqual(h.pending(id), []);
  assert.deepEqual(messages(id), []);
  const pasteAt = screen.text().length;
  rmSync(gate);
  await until(() => screen.text().slice(pasteAt).includes('pending text'));
  screen.type('\r');
  await until(() => userTexts(messages(id)).includes('pending text'));
  await idle(id);
  assert.deepEqual(userTexts(messages(id)), ['pending text']);
  screen.type('\x03');
  await screen.done();
});

test('PTY Ctrl+V without clipboard access shows a message', async (t) => {
  const h = home(t);
  const { env, fake, ok, messages } = h;
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = await attached(t, env, id);
  const before = screen.text().length;
  screen.type('\x16');
  await until(() => screen.text().slice(before).includes('Clipboard access is not available'));
  assert.deepEqual(messages(id), []);
  screen.type('\x03');
  await screen.done();
});

test('PTY Enter during a clipboard paste waits for the paste and ignores repeat Ctrl+V', async (t) => {
  const h = localHome(t);
  const { env, ok, messages, idle } = h;
  h.fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const bin = join(env.HOME, 'bin');
  mkdirSync(bin);
  const image = join(env.HOME, 'clip.png');
  const started = join(env.HOME, 'wl-paste-started');
  const gate = join(env.HOME, 'wl-paste-gate');
  writeFileSync(image, Buffer.from(png, 'base64'));
  writeFileSync(
    join(bin, 'wl-paste'),
    '#!/bin/sh\n: > "$WL_PASTE_STARTED"\nwhile [ -e "$WL_PASTE_GATE" ]; do sleep 0.02; done\ncat "$WL_PASTE_IMAGE"\n',
    { mode: 0o755 },
  );
  env.PATH = `${bin}:${env.PATH}`;
  env.WAYLAND_DISPLAY = 'wayland-test';
  env.WL_PASTE_IMAGE = image;
  env.WL_PASTE_STARTED = started;
  env.WL_PASTE_GATE = gate;
  writeFileSync(gate, '');
  const screen = await attached(t, env, id);

  screen.type('look ');
  screen.type('\x16');
  await until(() => existsSync(started));
  screen.type('\x16');
  screen.type('\r');
  await sleep(200);
  assert.deepEqual(h.pending(id), []);
  assert.deepEqual(messages(id), []);

  const markerAt = screen.text().length;
  rmSync(gate);
  await until(() => screen.text().slice(markerAt).includes('[image 1]'));
  screen.type('\r');
  await until(() => messages(id).filter((message) => message.role === 'user').length === 1);
  await idle(id);
  assert.deepEqual(
    (await Array.fromAsync(slopq.messages(id))).find((message) => message.role === 'user')?.content,
    [
      { type: 'text', text: 'look [image 1]' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ],
  );

  writeFileSync(gate, '');
  rmSync(started);
  screen.type('\x16');
  await until(() => existsSync(started));
  screen.type('\x03');
  await screen.done();
  assert.equal(messages(id).filter((message) => message.role === 'user').length, 1);
});

test('PTY extension help command wins in attach', async (t) => {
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
  await screen.shows('/help\r', 'extension help');
  assert.match(screen.text(), /cannot\s+add command 'help'/);
  await erase(screen);
  await screen.shows('/new --help\r', 'Usage: slopq new');
  screen.type('\x03');
  await screen.done();
});
