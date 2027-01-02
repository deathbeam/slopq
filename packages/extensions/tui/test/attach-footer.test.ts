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

import { visibleWidth } from '@earendil-works/pi-tui';

import { attached, plain, tty, userTexts } from '../../../../test/support/attach-helpers.ts';
import {
  holdRunnerLock,
  home,
  localHome,
  until,
  writeAgent,
} from '../../../../test/support/home.ts';
import { lines, usage } from '../../../../test/support/transcript-fixture.ts';
import { createSession, type SessionState, writeJsonAtomic } from '../../../cli/src/session.ts';
import { renderFooter } from '../src/attach.ts';
import { Transcript } from '../src/transcript.ts';

function waitFooter(
  screen: Awaited<ReturnType<typeof attached>>,
  state: SessionState,
  action: () => unknown,
) {
  return screen.after(action, new RegExp(`${state} · (?:[^\n·]+ · )*default · faux/faux-1`));
}

test('footer percentage colours and states use their tones', () => {
  const transcript = new Transcript();
  const theme = transcript.theme;
  const cases = [
    ['context', 70.49, 70, 2],
    ['context', 70.5, 71, 3],
    ['context', 90.5, 91, 1],
    ['cache', 74.49, 74, 1],
    ['cache', 74.5, 75, 3],
    ['cache', 89.5, 90, 2],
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
        cache: kind === 'cache' ? { ratio: raw / 100, tokens: 1200 } : undefined,
        timing: undefined,
      },
      theme,
    });
    const prefix = kind === 'context' ? `CTX ${raw}/100 ` : 'CACHE 1.2k ';
    const percent = `\x1b[38;5;${color}m${label}%\x1b[39m`;
    assert.ok(line.includes(`${prefix}${percent}`), `${kind} ${raw}: ${JSON.stringify(line)}`);
    assert.ok(plain(line).includes(`${prefix}${label}%`));
  }
  for (const [state, color] of [
    ['idle', theme.success.fg],
    ['running', theme.pending.fg],
    ['pending', theme.pending.fg],
    ['waiting', theme.pending.fg],
    ['error', theme.failure.fg],
    ['killed', theme.failure.fg],
  ] as const) {
    const line = renderFooter({
      width: 120,
      state,
      agent: 'agent',
      model: 'm',
      cwd: '/tmp',
      usage: transcript.state.usage,
      theme,
    });
    assert.ok(plain(line).startsWith(`${state} · `), JSON.stringify(plain(line)));
    assert.ok(line.startsWith(color(state)), JSON.stringify(line));
  }
});

test('footer sanitizes before colouring and resets colours truncated inside percentages', () => {
  const options = {
    state: 'idle' as const,
    agent: 'orchestrator\x1b[38;5;1m',
    model: 'combo/strong:high\n\x1b[3J',
    cwd: '/tmp\x1b]52;c;secret\x07',
    usage: {
      context: { tokens: 70, window: 100 },
      cache: { ratio: 0.9, tokens: 1200 },
      timing: undefined,
    },
    theme: new Transcript().theme,
  };
  const full = renderFooter({ ...options, width: 500 });
  const text = plain(full);
  assert.ok(text.includes('orchestrator'));
  assert.ok(text.includes('combo/strong:high'));
  assert.ok(text.includes('CTX 70/100 70% · CACHE 1.2k 90%'));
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
    usage: {
      context: { tokens: 70, window: 100 },
      cache: { ratio: 0.9, tokens: 1200 },
      timing: undefined,
    },
    theme,
  };
  const hints = 'Ctrl+C detach · Ctrl+O details';
  const wide = renderFooter({ ...options, width: 120 });
  assert.equal(visibleWidth(wide), 120);
  const plainWide = plain(wide);
  assert.match(
    plainWide,
    /^idle · CTX 70\/100 70% · CACHE 1\.2k 90% · agent · m · \/tmp\/宽文件夹 +Ctrl\+C detach · Ctrl\+O details$/,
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
  assert.ok(plain(truncated).startsWith('idle · CTX 70/100 70% · CACHE 1.2k 90%'));
  assert.ok(visibleWidth(truncated) <= leftWidth - 1);
});

test('footer shows response timing before agent and cuts cwd first when narrow', () => {
  const theme = new Transcript().theme;
  const options = {
    state: 'idle' as const,
    agent: 'agent',
    model: 'model',
    cwd: '/tmp',
    usage: {
      context: { tokens: 70, window: 100 },
      cache: { ratio: 0.9, tokens: 1200 },
      timing: { firstTokenMs: 1200, tokensPerSecond: 42 },
    },
    theme,
  };
  const line = renderFooter({ ...options, width: 200 });
  const text = plain(line);
  assert.match(
    text,
    /^idle · CTX 70\/100 70% · CACHE 1\.2k 90% · 1\.2s TTFT · 42 TOK\/S · agent · model · \/tmp/,
  );
  const withoutRate = renderFooter({
    ...options,
    width: 200,
    usage: { ...options.usage, timing: { firstTokenMs: 1200 } },
  });
  assert.ok(plain(withoutRate).includes('1.2s TTFT · agent · model'), plain(withoutRate));

  const base = 'idle · CTX 70/100 70% · CACHE 1.2k 90% · 1.2s TTFT · 42 TOK/S · agent · model';
  const narrow = renderFooter({ ...options, width: visibleWidth(base) + 5 });
  assert.ok(plain(narrow).includes('model'), plain(narrow));
  assert.ok(!plain(narrow).includes('/tmp'), plain(narrow));
  assert.ok(visibleWidth(narrow) <= visibleWidth(base) + 5);
});

test('PTY footer replays and updates usage and clears it', async (t) => {
  const h = localHome(t);
  const { env, path } = h;
  const session = await createSession({ cwd: env.HOME, model: 'faux/faux-1' });
  const events = path(session.id, 'events.jsonl');
  const messages = path(session.id, 'messages.jsonl');
  appendFileSync(
    messages,
    lines({
      role: 'assistant',
      content: [],
      stopReason: 'stop',
      contextWindow: 200000,
      usage: usage(0, 10000, 0, 50000),
    }),
  );
  const screen = tty(t, env, session.id);
  await until(() => plain(screen.text()).includes('CTX 60k/200k 30% · CACHE 0 0%'));

  const stats = 'CTX 124k/200k 62% · CACHE 99k 66%';
  await screen.after(
    () =>
      appendFileSync(
        messages,
        lines({
          role: 'assistant',
          content: [],
          stopReason: 'stop',
          contextWindow: 200000,
          usage: usage(1000, 24000, 99000, 0),
        }),
      ),
    stats,
  );
  await screen.resize(10, 120);
  assert.ok(screen.frame().includes(stats), screen.frame());

  await screen.after(() => {
    writeFileSync(messages, '');
    appendFileSync(events, lines({ type: 'clear' }));
  }, '[cleared]');
  await screen.resize(10, 100);
  assert.doesNotMatch(screen.frame(), /CACHE|CTX|124k/);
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
    const release = holdRunnerLock(t, path(active.id, 'lock'));
    await waitFooter(screen, 'waiting', () =>
      writeJsonAtomic(path(active.id), 'status.json', {
        state: 'running',
        runId: 'held',
        pid: process.pid,
      }),
    );
    assert.match(screen.rawFrame(), /\x1b\[38;5;3mwaiting/);

    await waitFooter(screen, 'idle', () => {
      release();
      writeJsonAtomic(path(active.id), 'status.json', { state: 'idle' });
    });
  }
  screen.type('\x03');
  await screen.done();
});

test('PTY queues prompts in order and delivers them after the tool finishes', async (t) => {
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
  const external = ok(['send', id, 'external']).trim();
  const same = ok(['send', id, 'same text']).trim();
  const duplicate = ok(['send', id, 'same text']).trim();
  const report = ok(['send', id, '[worker 1234-5678 stop] report']).trim();
  const final = ok(['send', id, 'final marker']).trim();
  const queuedIds = [own, external, same, duplicate, report, final].sort();
  assert.deepEqual(h.pending(id), queuedIds);
  await until(() => plain(screen.text()).includes('final marker'));

  const queuedText = new Map(
    queuedIds.map((requestId) => [
      requestId,
      JSON.parse(readFileSync(path(id, `inbox/${requestId}`), 'utf8')).text as string,
    ]),
  );
  rmSync(gate);
  await idle(id);
  const messages = h.messages(id);
  const users = messages.filter((message) => message.role === 'user');
  assert.deepEqual(
    users.map((message) => message.requestId),
    [toolRequestId, ...queuedIds],
  );
  assert.deepEqual(userTexts(messages), [
    'tool',
    ...queuedIds.map((requestId) => queuedText.get(requestId)),
  ]);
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
  screen.type('\x03');
  await screen.done();
});

test('PTY footer and commands follow model, agent and cwd edits', async (t) => {
  const h = home(t);
  const { env, ok } = h;
  h.fake();
  h.extension(
    'where.mjs',
    `export default api => api.registerCommand('where', (command, ctx) => {
       command.description('Print cwd').action(() => ctx.print('CWD:' + ctx.cwd));
     });`,
  );
  writeAgent(env.HOME, 'two', '---\ntools: []\n---\nTwo.');
  const moved = join(env.HOME, 'moved');
  mkdirSync(join(moved, 'child'), { recursive: true });
  const id = ok(['new', '--model', 'faux/faux-1', '--title', 'Editable']).trim();
  const screen = tty(t, env, id);
  await until(() => plain(screen.text()).includes('default · faux/faux-1'));
  screen.type('/set --model faux/faux-2:high\r');
  await until(() => plain(screen.text()).includes('default · faux/faux-2:high'));
  screen.type('/set --agent two\r');
  await until(() => plain(screen.text()).includes('two · faux/faux-2:high'));
  assert.equal(JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8')).agent, 'two');
  await screen.ready();
  screen.type(`/set --cwd ${moved}\r`);
  await until(() => plain(screen.text()).includes('~/moved'));
  assert.equal(JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8')).cwd, moved);
  await screen.ready();
  await screen.shows('/where\r', `CWD:${moved}`);
  await screen.ready();
  await screen.shows('/new --cwd ', 'child/');
  screen.type('\x03');
  await screen.done();
});
