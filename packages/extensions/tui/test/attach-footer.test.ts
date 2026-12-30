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

import { attached, plain, tty, userTexts } from '../../../../test/support/attach-helpers.ts';
import {
  holdRunnerLock,
  home,
  localHome,
  until,
  wrapFlock,
  writeAgent,
} from '../../../../test/support/home.ts';
import { lines, usage } from '../../../../test/support/transcript-fixture.ts';
import { createSession, type SessionState } from '../../../cli/src/session.ts';
import { renderFooter } from '../src/attach.ts';
import { Transcript } from '../src/transcript.ts';

async function waitFooter(
  screen: Awaited<ReturnType<typeof attached>>,
  state: SessionState,
  before: number,
) {
  const footer = new RegExp(`${state} · (?:[^\n·]+ · )?default · faux/faux-1`);
  await until(() => footer.test(screen.text().slice(before)));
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
    const prefix = kind === 'context' ? `${raw}/100 ` : '1.2k ';
    const suffix = kind === 'cache' ? ' cached' : '';
    const percent = `\x1b[38;5;${color}m${label}%\x1b[39m`;
    assert.ok(
      line.includes(`${prefix}${percent}${suffix}`),
      `${kind} ${raw}: ${JSON.stringify(line)}`,
    );
    assert.ok(plain(line).includes(`${prefix}${label}%${suffix}`));
  }
});

test('footer shows killed in the error colour', () => {
  const transcript = new Transcript();
  const line = renderFooter({
    width: 120,
    state: 'killed',
    agent: 'agent',
    model: 'm',
    cwd: '/tmp',
    usage: transcript.usageStats,
    theme: transcript.theme,
  });
  assert.ok(plain(line).startsWith('killed · '), JSON.stringify(plain(line)));
  assert.ok(line.startsWith(transcript.theme.failure.fg('killed')), JSON.stringify(line));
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
  assert.ok(text.includes('70/100 70% (1.2k 90% cached)'));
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

test('footer right-aligns the key hints and drops them whole when they do not fit', () => {
  const theme = new Transcript().theme;
  const options = {
    state: 'idle' as const,
    agent: 'agent',
    model: 'm',
    cwd: '/tmp/宽文件夹',
    usage: { context: { tokens: 70, window: 100 }, cache: 0.9, cacheTokens: 1200 },
    theme,
  };
  const hints = 'Ctrl+C detach · Ctrl+O details';
  const wide = renderFooter({ ...options, width: 120 });
  assert.equal(visibleWidth(wide), 120);
  const plainWide = plain(wide);
  assert.match(
    plainWide,
    /^idle · 70\/100 70% \(1\.2k 90% cached\) · agent · m · \/tmp\/宽文件夹 +Ctrl\+C detach · Ctrl\+O details$/,
  );
  const leftText = plainWide.slice(0, plainWide.length - hints.length).trimEnd();
  const leftWidth = visibleWidth(leftText);
  const hintsWidth = visibleWidth(hints);
  const exact = renderFooter({ ...options, width: leftWidth + hintsWidth });
  assert.equal(visibleWidth(exact), leftWidth + hintsWidth);
  assert.equal(plain(exact), `${leftText}${hints}`);
  const narrow = renderFooter({ ...options, width: leftWidth + hintsWidth - 1 });
  assert.ok(!plain(narrow).includes('Ctrl'));
  assert.equal(visibleWidth(narrow), leftWidth);
  const truncated = renderFooter({ ...options, width: leftWidth - 1 });
  assert.ok(!plain(truncated).includes('Ctrl'));
  assert.ok(plain(truncated).startsWith('idle · 70/100 70% (1.2k 90% cached)'));
  assert.ok(visibleWidth(truncated) <= leftWidth - 1);
});

test('queued previews follow IDs through handoff, kill recovery and clear', async (t) => {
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
  let finished = Promise.resolve();
  function start() {
    controller = new AbortController();
    transcript = new Transcript();
    const current = controller;
    finished = (async () => {
      for await (const update of slopq.transcript(session.id, {
        watch: true,
        signal: current.signal,
      }))
        transcript.apply(update);
    })().catch((error) => {
      if (!current.signal.aborted) throw error;
    });
  }
  async function stop() {
    controller.abort();
    await finished;
  }
  t.after(stop);
  function queuedIds() {
    return transcript.state.items
      .filter((item) => item.kind === 'row' && item.type === 'queued')
      .map((row) => row.id)
      .sort();
  }
  function render(width = 120) {
    return plain(transcript.render(width).join('\n'));
  }
  const unsafe = 'first\n\x1b]52;c;secret\x07\t\u202e' + 'x'.repeat(100);
  request('b', 'same text');
  request('a', 'same text');
  request('c', unsafe);
  start();
  await until(() => queuedIds().length === 3);
  assert.deepEqual(queuedIds(), ['queued-a', 'queued-b', 'queued-c']);
  const raw = transcript.render(120).join('\n');
  assert.doesNotMatch(raw, /secret|\u202e|\x1b\]52/);
  assert.match(plain(raw), /same text/);
  assert.match(plain(raw), /first x+/);
  assert.ok(raw.includes('\x1b[38;5;3m'));
  for (const width of [4, 9, 24])
    assert.ok(transcript.render(width).every((line) => visibleWidth(line) <= width));
  request('a', 'changed in place');
  request('probe', 'probe');
  await until(() => queuedIds().includes('queued-probe'));
  assert.deepEqual(queuedIds(), ['queued-a', 'queued-b', 'queued-c', 'queued-probe']);
  rmSync(h.path(session.id, 'inbox/probe'));
  await until(() => !queuedIds().includes('queued-probe'));
  assert.deepEqual(queuedIds(), ['queued-a', 'queued-b', 'queued-c']);

  commit('a', 'same text');
  await until(() => !queuedIds().includes('queued-a'));
  assert.ok(existsSync(h.path(session.id, 'inbox/a')));
  rmSync(h.path(session.id, 'inbox/a'));
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'user', requestId: 'a' }));
  await until(() =>
    transcript.state.items.some((item) => item.kind === 'user' && item.text === 'same text'),
  );
  assert.deepEqual(queuedIds(), ['queued-b', 'queued-c']);

  await stop();
  request('d', 'committed kill');
  commit('d', 'committed kill');
  start();
  await until(() => queuedIds().length === 2);
  assert.deepEqual(queuedIds(), ['queued-b', 'queued-c']);
  assert.match(render(), /same text/);

  for (const id of h.pending(session.id)) rmSync(h.path(session.id, `inbox/${id}`));
  writeFileSync(h.path(session.id, 'messages.jsonl'), '');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'clear' }));
  await until(
    () =>
      queuedIds().length === 0 && plain(transcript.render(120).join('\n')).includes('[cleared]'),
  );
  assert.deepEqual(queuedIds(), []);

  request('d', 'after clear');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'interrupt', runId: 'held' }));
  writeFileSync(h.path(session.id, 'inbox/invalid'), JSON.stringify({ text: 42 }));
  writeFileSync(h.path(session.id, 'inbox/malformed'), '{');
  writeFileSync(h.path(session.id, 'inbox/null'), 'null');
  symlinkSync('missing-target', h.path(session.id, 'inbox/gone'));
  mkdirSync(h.path(session.id, 'inbox/z-directory'));
  await until(() => queuedIds().length === 1);
  assert.deepEqual(queuedIds(), ['queued-d']);
  assert.match(render(), /after clear/);
  request('malformed', 'now valid');
  await until(() => queuedIds().length === 2);
  assert.deepEqual(queuedIds(), ['queued-d', 'queued-malformed']);
  rmSync(h.path(session.id, 'inbox/malformed'));
  rmSync(h.path(session.id, 'inbox/d'));
  await until(() => queuedIds().length === 0);
  assert.deepEqual(queuedIds(), []);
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
  await until(() => plain(screen.text()).includes('60k/200k 30% (0 0% cached)'));

  appendFileSync(
    log,
    lines({
      type: 'assistant_end',
      stopReason: 'stop',
      contextWindow: 200000,
      usage: usage(1000, 24000, 99000, 0),
    }),
  );
  const stats = '124k/200k 62% (99k 66% cached)';
  await until(() => plain(screen.text()).includes(stats));
  await screen.resize(10, 90);
  assert.ok(screen.frame().includes(stats), screen.frame());
  assert.ok(screen.frame().indexOf('idle') < screen.frame().indexOf(stats));
  assert.ok(screen.frame().indexOf(stats) < screen.frame().indexOf('default'));
  assert.ok(screen.frame().indexOf('default') < screen.frame().indexOf('faux/faux-1'));
  assert.doesNotMatch(screen.frame(), /Ctrl\+C detach|Ctrl\+O details/);

  await screen.resize(10, 120);
  assert.ok(screen.frame().includes(`${stats} · default · faux/faux-1 · ~`), screen.frame());
  assert.ok(screen.frame().includes('Ctrl+C detach · Ctrl+O details'), screen.frame());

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
      { type: 'user', requestId: 'marker' },
    ),
  );
  appendFileSync(
    h.path(session.id, 'messages.jsonl'),
    lines({
      role: 'user',
      requestId: 'marker',
      content: [{ type: 'text', text: 'still-here' }],
      timestamp: 0,
    }),
  );
  await until(() => plain(screen.text().slice(before)).includes('still-here'));
  await screen.resize(10, 90);
  assert.ok(screen.frame().includes(stats), screen.frame());

  const cleared = screen.text().length;
  appendFileSync(log, lines({ type: 'clear' }));
  await until(() => plain(screen.text().slice(cleared)).includes('[cleared]'));
  await screen.resize(10, 120);
  assert.doesNotMatch(screen.frame(), /cached|124k/);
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
  env.NODE_OPTIONS = `--import=${new URL('../../../../test/support/runner-fixture.ts', import.meta.url).href}`;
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
  function previews(frame: string) {
    return frame
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('○ you '));
  }
  await until(() => {
    const text = plain(screen.text());
    return (
      text.includes('own queued') &&
      text.includes('[worker 1234-5678 stop] report') &&
      text.includes('final marker')
    );
  });
  await screen.resize(60, 120);
  const ptyPreviews = previews(screen.frame());
  assert.equal(ptyPreviews.length, 6);
  assert.ok(ptyPreviews.every((line) => line.includes('you ')));
  assert.equal(ptyPreviews.filter((line) => line.includes('same text')).length, 2);
  assert.ok(ptyPreviews.some((line) => line.includes('own queued')));
  assert.ok(ptyPreviews.some((line) => line.includes('[worker 1234-5678 stop] report')));
  assert.ok(ptyPreviews.some((line) => line.includes('final marker')));
  assert.ok(ptyPreviews.some((line) => line.includes('external x')));
  assert.doesNotMatch(screen.rawFrame(), /secret|\u202e|\x1b\]52/);
  await screen.resize(60, 24);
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
  await until(() => plain(reattached.text()).includes('own queued'));
  await reattached.resize(60, 120);
  assert.equal(previews(reattached.frame()).length, 6);

  rmSync(gate);
  await idle(id);
  await until(() => /^\s*final marker\s*$/m.test(plain(reattached.text())));
  await reattached.resize(60, 121);
  const frame = reattached.frame();
  assert.deepEqual(previews(frame), []);
  assert.match(plain(frame), /final marker/);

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

  const frameText = plain(frame);
  const usersInOrder = [
    'tool',
    'own queued',
    'external',
    'same text',
    'same text',
    '[worker 1234-5678 stop] report',
    'final marker',
  ];
  let cursor = -1;
  for (const text of usersInOrder) {
    const next = frameText.indexOf(text, cursor + 1);
    assert.ok(next > cursor, `${text} after ${cursor}`);
    cursor = next;
  }
  assert.equal(frameText.split('[worker 1234-5678 stop]').length - 1, 1);
  reattached.type('\x03');
  await reattached.done();
});

test('PTY shows sender agent names from sessions for reports and parent instructions', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const parent = await createSession({
    agent: 'orchestrator',
    cwd: env.HOME,
    model: 'faux/faux-1',
  });
  const worker = await createSession({ agent: 'reviewer', cwd: env.HOME }, parent);
  appendFileSync(path(parent.id, 'events.jsonl'), lines({ type: 'user', requestId: 'r' }));
  appendFileSync(
    path(parent.id, 'messages.jsonl'),
    lines({
      role: 'user',
      requestId: 'r',
      content: [{ type: 'text', text: 'worker report' }],
      timestamp: 0,
      sender: { id: worker.id, reason: 'stop' },
    }),
  );
  const parentScreen = await attached(t, env, parent.id);
  await until(() => plain(parentScreen.text()).includes('reviewer'));
  assert.match(plain(parentScreen.text()), /reviewer[^]*worker report/);
  assert.doesNotMatch(parentScreen.frame(), /^ *> worker report/m);
  parentScreen.type('\x03');
  await parentScreen.done();

  appendFileSync(path(worker.id, 'events.jsonl'), lines({ type: 'user', requestId: 'i' }));
  appendFileSync(
    path(worker.id, 'messages.jsonl'),
    lines({
      role: 'user',
      requestId: 'i',
      content: [{ type: 'text', text: 'parent instruction' }],
      timestamp: 0,
      sender: { id: parent.id },
    }),
  );
  const workerScreen = await attached(t, env, worker.id);
  await until(() => plain(workerScreen.text()).includes('orchestrator'));
  assert.match(plain(workerScreen.text()), /orchestrator[^]*parent instruction/);
  assert.doesNotMatch(workerScreen.frame(), /^ *> parent instruction/m);
  workerScreen.type('\x03');
  await workerScreen.done();
});

test('PTY footer shows killed when a running owner dies', async (t) => {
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
  await waitFooter(screen, 'killed', before);
  screen.type('\x03');
  await screen.done();
});

test('PTY footer follows a normal run from running back to idle', async (t) => {
  const h = home(t);
  const { env, ok, idle } = h;
  h.fake();
  env.NODE_OPTIONS = `${env.NODE_OPTIONS} --import=${new URL('../../../../test/support/runner-fixture.ts', import.meta.url).href}`;
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const gate = join(env.HOME, 'tool');
  writeFileSync(gate, '');
  const screen = await attached(t, env, id);
  let before = screen.text().length;
  screen.type('tool\r');
  await until(
    () =>
      existsSync(join(env.HOME, 'tool-ready')) &&
      /running · [^\n]*default · faux\/faux-1/.test(plain(screen.text().slice(before))),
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

test('PTY footer follows model and agent edits', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.fake();
  writeAgent(env.HOME, 'two', '---\ntools: []\n---\nTwo.');
  const id = ok(['new', '--model', 'faux/faux-1', '--title', 'Editable']).trim();
  const screen = tty(t, env, id);
  await until(() => plain(screen.text()).includes('default · faux/faux-1'));
  screen.type('/edit --model faux/faux-2:high\r');
  await until(() => plain(screen.text()).includes('default · faux/faux-2:high'));
  screen.type('/edit --agent two\r');
  await until(() => plain(screen.text()).includes('two · faux/faux-2:high'));
  assert.equal(JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8')).agent, 'two');
  screen.type('\x03');
  await screen.done();
});
