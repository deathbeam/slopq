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

import { visibleWidth } from '@earendil-works/pi-tui';
import { slopq } from '@slopq/cli';

import { createSession, type SessionState } from '../../../packages/cli/src/session.ts';
import { sessionSubject } from '../../../packages/cli/src/text.ts';
import { PendingInputs, renderFooter } from '../../../packages/extensions/tui/src/attach.ts';
import { Transcript } from '../../../packages/extensions/tui/src/transcript.ts';
import { attached, plain, tty, userTexts } from '../../support/attach-helpers.ts';
import { holdRunnerLock, home, localHome, until, wrapFlock } from '../../support/home.ts';
import { lines, usage } from '../../support/transcript-fixture.ts';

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
  function request(id: string, text: string) {
    writeFileSync(h.path(session.id, `inbox/${id}`), JSON.stringify({ text }));
  }
  function commit(id: string, text: string) {
    appendFileSync(
      h.path(session.id, 'messages.jsonl'),
      lines({ role: 'user', requestId: id, content: [{ type: 'text', text }], timestamp: 0 }),
    );
  }
  let controller = new AbortController();
  let transcript = new Transcript();
  let pending = new PendingInputs();
  let finished = Promise.resolve();
  function start() {
    controller = new AbortController();
    transcript = new Transcript();
    pending = new PendingInputs();
    const current = controller;
    finished = (async () => {
      for await (const update of slopq.watch(session.id, { signal: current.signal })) {
        if (update.type === 'event') transcript.event(update.event);
        else if (update.type === 'message') transcript.message(update.message);
        else if (update.type === 'queued') pending.set(update.prompts, transcript.theme);
      }
    })().catch((error) => {
      if (!current.signal.aborted) throw error;
    });
  }
  async function stop() {
    controller.abort();
    await finished;
  }
  t.after(stop);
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
  start();
  await until(() => rows().length === 3);
  const spaced = pending.render(120).map((line) => plain(line).trim());
  assert.deepEqual(spaced.slice(0, 4), ['', '… same text', '', '']);
  assert.equal(spaced.length, 12);
  assert.deepEqual(rows(), ['… same text', '… same text', `… ${sessionSubject(unsafe)}`]);
  assert.ok(
    pending
      .render(120)
      .some((line) => line.includes('\x1b[38;5;3m') && plain(line).includes('… same text')),
  );
  request('a', 'changed in place');
  await sleep(150);
  assert.deepEqual(rows().slice(0, 2), ['… same text', '… same text']);
  for (const width of [4, 9, 24])
    assert.ok(pending.render(width).every((line) => visibleWidth(line) <= width));
  assert.doesNotMatch(rows().join(''), /secret|\u202e|\x1b\]52/);

  commit('a', 'same text');
  await until(() => rows().filter((row) => row === '… same text').length === 1);
  assert.ok(existsSync(h.path(session.id, 'inbox/a')));
  rmSync(h.path(session.id, 'inbox/a'));
  appendFileSync(
    h.path(session.id, 'events.jsonl'),
    lines({ type: 'user', requestId: 'a', text: 'same text' }),
  );
  await until(() => plain(transcript.render(200).join('\n')).match(/> same text/g)?.length === 1);

  await stop();
  request('d', 'committed crash');
  commit('d', 'committed crash');
  start();
  await until(
    () =>
      rows().length === 2 &&
      plain(transcript.render(200).join('\n')).match(/> same text/g)?.length === 1,
  );
  assert.deepEqual(rows(), ['… same text', `… ${sessionSubject(unsafe)}`]);

  for (const id of h.pending(session.id)) rmSync(h.path(session.id, `inbox/${id}`));
  writeFileSync(h.path(session.id, 'messages.jsonl'), '');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'clear' }));
  await until(
    () =>
      rows().length === 0 &&
      pending.render(120).length === 0 &&
      plain(transcript.render(200).join('\n')).includes('[cleared]'),
  );
  assert.deepEqual(rows(), []);
  assert.deepEqual(pending.render(120), []);

  request('d', 'after clear');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'interrupt', runId: 'held' }));
  writeFileSync(h.path(session.id, 'inbox/invalid'), JSON.stringify({ text: 42 }));
  writeFileSync(h.path(session.id, 'inbox/malformed'), '{');
  writeFileSync(h.path(session.id, 'inbox/null'), 'null');
  symlinkSync('missing-target', h.path(session.id, 'inbox/gone'));
  mkdirSync(h.path(session.id, 'inbox/z-directory'));
  await until(() => rows().length === 1);
  assert.deepEqual(rows(), ['… after clear']);
  await sleep(150);
  assert.deepEqual(rows(), ['… after clear']);
  request('malformed', 'now valid');
  await until(() => rows().length === 2);
  assert.deepEqual(rows(), ['… after clear', '… now valid']);
  rmSync(h.path(session.id, 'inbox/malformed'));
  rmSync(h.path(session.id, 'inbox/d'));
  await until(() => rows().length === 0 && pending.render(120).length === 0);
  assert.deepEqual(rows(), []);
  assert.deepEqual(pending.render(120), []);
  await stop();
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
  env.NODE_OPTIONS = `--import=${new URL('../../support/runner-fixture.ts', import.meta.url).href}`;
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
  env.NODE_OPTIONS = `${env.NODE_OPTIONS} --import=${new URL('../../support/runner-fixture.ts', import.meta.url).href}`;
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
