import assert from 'node:assert/strict';
import cp, { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';

import { createSlopq } from '../src/api.ts';
import { clear, last, listSessions, readSessionState, rm, send, wait } from '../src/runner.ts';
import {
  clearProviderData,
  createSession,
  loadSession,
  providerData,
  type SessionMessage,
  type SessionStatus,
  sessionConfig,
  sessionDir,
  sessionsDir,
} from '../src/session.ts';
import { freshAgent } from './agent.ts';
import { bin, holdRunnerLock, home, localHome, runChild, until, withEnv } from './home.ts';

const gate = `--import=${new URL('./gate-fixture.ts', import.meta.url)}`;

function session(t: TestContext, agent = 'default') {
  const h = home(t);
  const { env, ok } = h;
  const id = ok(['new', '--agent', agent, '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `--import=${new URL('./runner-fixture.ts', import.meta.url)}`;
  function file(name: string) {
    return join(env.HOME, name);
  }
  async function start(...args: string[]) {
    const options = ['wait', 'last'].includes(args[0]) ? { ...env, NODE_OPTIONS: gate } : env;
    const child = await promisify(execFile)(process.execPath, [bin, ...args], {
      env: options,
      cwd: env.HOME,
      timeout: 15000,
    });
    assert.equal(child.stderr, '');
    return child.stdout.trim();
  }
  return {
    ...h,
    id,
    file,
    start,
    path: (name: string) => h.path(id, name),
    status: () => h.json(id, 'status'),
    pending: (target = id) => h.pending(target),
    idle: () => h.idle(id),
    events: (target = id) => h.events(target),
    messages: () => h.messages(id),
    send: (...args: string[]) => ok(['send', id, ...args]).trim(),
    hold: (name: string) => writeFileSync(file(name), ''),
    release: (name: string) => rmSync(file(name)),
    wait: (name: string) => until(() => existsSync(file(name))),
  };
}

function running(status: SessionStatus) {
  assert.equal(status.state, 'running');
  return status;
}

function firstText(message: SessionMessage | undefined) {
  assert.ok(message);
  const [block] = message.content;
  assert.ok(block && typeof block !== 'string' && block.type === 'text');
  return block.text;
}

function liveText(s: ReturnType<typeof session>) {
  try {
    const value = JSON.parse(readFileSync(s.path('thinking.json'), 'utf8')) as { text?: unknown };
    return typeof value.text === 'string' ? value.text : '';
  } catch {
    return '';
  }
}

function rejects(
  s: ReturnType<typeof session>,
  pattern: RegExp,
  id = s.id,
  commands = ['wait', 'last'],
) {
  for (const command of commands) {
    const child = s.cli([command, id]);
    assert.equal(child.status, 1, command);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, pattern);
  }
}

test('a held gate lets timers run and cancellation reaps each blocked flock', async (t) => {
  const h = localHome(t);
  const session = createSession({ model: 'faux/faux-1' });
  const { id } = session;
  writeFileSync(h.path(id, 'inbox/queued'), '{}');
  const holder = cp.spawn('flock', ['-F', h.path(id), 'bash', '-c', 'echo ready; read -t 3']);
  await once(holder.stdout, 'data');
  const helpers = t.mock.method(cp, 'spawn');
  syncBuiltinESMExports();
  try {
    assert.equal(await readSessionState(session, { nonblocking: true }), undefined);
    helpers.mock.resetCalls();
    const controller = new AbortController();
    const { signal } = controller;
    const pending = [
      last(id, undefined, signal),
      listSessions(undefined, { signal }),
      rm(id, undefined, signal),
      clear(id, undefined, signal),
    ];
    await until(() => helpers.mock.callCount() === pending.length);
    assert.equal(holder.exitCode, null);
    controller.abort();
    await Promise.all(
      pending.map((operation) => assert.rejects(operation, { name: 'AbortError' })),
    );
    for (const { result } of helpers.mock.calls) assert.equal(result?.signalCode, 'SIGKILL');
    for (const fd of fs.readdirSync('/proc/self/fd')) {
      const file = `/proc/self/fd/${fd}`;
      if (existsSync(file)) assert.notEqual(fs.readlinkSync(file), h.path(id));
    }
    assert.deepEqual(h.pending(id), ['queued']);
  } finally {
    holder.stdin.end();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  await until(() => h.unlocked(id));
});

test('send rejects --follow-up before enqueue but accepts literal text after --', async (t) => {
  const s = session(t);
  const rejected = s.cli(['send', s.id, '--follow-up', 'later']);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /^error: unknown option '--follow-up'/);
  assert.deepEqual(s.pending(), []);
  assert.ok(!existsSync(s.path('lock')));
  s.send('--', '--follow-up');
  await s.idle();
  assert.equal(firstText(s.messages()[0]), '--follow-up');
});

test('direct and CLI send reject saved sessions without a model before starting a runner', async (t) => {
  const s = session(t);
  const metaPath = s.path('meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  delete meta.model;
  writeFileSync(metaPath, JSON.stringify(meta));
  withEnv(t, s.env);
  await assert.rejects(send(s.id, 'hello'), /Select a model/);
  const rejected = s.cli(['send', s.id, 'hello']);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /Select a model/);
  assert.deepEqual(s.pending(), []);
  assert.ok(!existsSync(s.path('lock')));
  assert.ok(!existsSync(s.path('runner.log')));
});

test('send → wait → last works in pipes without a provider; clear removes the answer', (t) => {
  const s = session(t);
  delete s.env.NODE_OPTIONS;
  assert.equal(s.ok(['wait', s.id]), '');
  rejects(s, /No final answer/, s.id, ['last']);
  assert.ok(!existsSync(s.path('lock')));
  s.fake([
    fauxAssistantMessage([fauxThinking('private'), fauxText('one'), fauxText('two 👋')], {
      stopReason: 'length',
    }),
  ]);
  const request = s.ok(['send', s.id], 'question\n').trim();
  delete s.env.NODE_OPTIONS;
  assert.equal(s.ok(['wait', s.id]), '');
  assert.equal(s.ok(['last', s.id]), 'one\ntwo 👋\n');
  const [first] = s.messages();
  assert.equal(first.role, 'user');
  assert.equal(first.requestId, request);
  s.ok(['clear', s.id]);
  assert.equal(s.ok(['wait', s.id]), '');
  rejects(s, /No final answer/, s.id, ['last']);
});

test('a newer incomplete, thinking-only or torn record hides a previous answer without repair', (t) => {
  const s = session(t);
  delete s.env.NODE_OPTIONS;
  const history = s.path('messages.jsonl');
  function append(message: unknown) {
    return appendFileSync(history, `${JSON.stringify(message)}\n`);
  }
  append(fauxAssistantMessage('old'));
  for (const newer of [
    { role: 'user', content: 'new' },
    { role: 'toolResult', content: 'partial' },
    fauxAssistantMessage('partial', { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxThinking('hidden')]),
  ]) {
    append(newer);
    rejects(s, /Incomplete|No final answer/, s.id, ['last']);
  }
  append(fauxAssistantMessage('old'));
  appendFileSync(history, '{"newer":');
  const before = readFileSync(history);
  rejects(s, /Incomplete/);
  assert.deepEqual(readFileSync(history), before);
});

test('observers never wake abandoned requests, even when an old answer exists', (t) => {
  const s = session(t);
  delete s.env.NODE_OPTIONS;
  writeFileSync(s.path('messages.jsonl'), `${JSON.stringify(fauxAssistantMessage('old'))}\n`);
  writeFileSync(s.path('inbox/left'), JSON.stringify({ text: 'not consumed' }));
  rejects(s, /Pending requests/);
  assert.deepEqual(s.pending(), ['left']);
  assert.deepEqual(s.events(), []);
  assert.ok(!existsSync(s.path('lock')) && !existsSync(s.path('runner.log')));
});

test('invalid inbox text fails before committing or removing requests', (t) => {
  const s = session(t);
  writeFileSync(s.path('inbox/0'), JSON.stringify({ text: 42 }));
  const next = s.send('next');
  delete s.env.NODE_OPTIONS;
  rejects(s, /Expected prompt text/);
  assert.deepEqual(s.pending(), ['0', next]);
  assert.deepEqual(s.messages(), []);
});

test('ls counts a newly published request as activity before the sender wakes a runner', async (t) => {
  const s = session(t);
  const then = Date.now() / 1000 - 9000;
  for (const name of ['status.json', 'events.jsonl']) utimesSync(s.path(name), then, then);
  s.hold('publish');
  s.hold('launch');
  const sender = s.start('send', s.id, 'queued');
  let waiter: Promise<string> | undefined;
  try {
    await s.wait('publish-ready');
    s.hold('contend');
    waiter = s.start('wait', s.id);
    await s.wait('wait-blocked');
    s.release('publish');
    await s.wait('launch-ready');
    assert.equal(s.status().state, 'idle');
    assert.equal(s.pending().length, 1);
    assert.match(s.ok(['ls']), new RegExp(`^${s.id}\\tdefault\\tpending\\t\\d+s\\t[^\\t]+\\t\\n$`));
    s.release('launch');
  } finally {
    rmSync(s.file('publish'), { force: true });
    rmSync(s.file('launch'), { force: true });
    await sender;
    assert.equal(await waiter, '');
  }
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map(firstText),
    ['queued'],
  );
});

test('concurrent sends batch each ID once, including identical text; staggered deltas stay compact and sequenced', async (t) => {
  const s = session(t);
  s.fake();
  assert.equal(s.ok(['send', s.id], ' \n'), '');
  assert.deepEqual(s.pending(), []);
  const text = 'same long text for more than one chunk 👋';
  function batch() {
    return Promise.all(Array.from({ length: 3 }, () => s.start('send', s.id, text)));
  }
  const first = await batch();
  await s.idle();
  const second = await batch();
  await s.idle();
  const ids = [...first, ...second];
  const ordered = [...ids].sort();
  assert.equal(new Set(ids).size, ids.length);
  const messages = s.messages();
  const users = messages.filter((message) => message.role === 'user');
  assert.deepEqual(
    users.map((message) => message.requestId),
    ordered,
  );
  assert.deepEqual(users.map(firstText), Array(6).fill(text));
  assert.deepEqual(
    messages.map((message) => message.role),
    ['user', 'user', 'user', 'assistant', 'user', 'user', 'user', 'assistant'],
  );
  const events = s.events();
  assert.equal(events.filter((event) => event.type === 'run_start').length, 2);
  assert.deepEqual(
    events.filter((event) => event.type === 'user').map((event) => event.requestId),
    ordered,
  );
  assert.deepEqual(
    events.map((e) => e.seq),
    events.map((_, i) => i + 1),
  );
  assert.equal(
    events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.delta)
      .join(''),
    text.repeat(2),
  );
  const answers = messages.filter((message) => message.role === 'assistant');
  const endings = events.filter((event) => event.type === 'assistant_end');
  assert.equal(endings.length, answers.length);
  for (const [index, ending] of endings.entries()) {
    assert.equal(ending.contextWindow, 128000);
    assert.deepEqual(ending.usage, answers[index].usage);
  }
  assert.doesNotMatch(JSON.stringify(events), /private|partial/);
});

test('initial batches preserve duplicate and mixed parent inputs and report once per run', async (t) => {
  const h = home(t);
  h.fake();
  withEnv(t, h.env);
  const parent = createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  const release = holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  const first = await send(worker.id, 'same', parent.id);
  const second = await send(worker.id, 'same');
  const third = await send(worker.id, 'scoped', parent.id);
  assert.deepEqual(h.pending(worker.id), [first, second, third].sort());
  release();
  const fourth = await send(worker.id, 'same');
  await h.idle(worker.id);
  await h.idle(parent.id);

  const messages = h.messages(worker.id);
  const users = messages.filter((message) => message.role === 'user');
  assert.deepEqual(
    messages.map((message) => message.role),
    ['user', 'user', 'user', 'user', 'assistant'],
  );
  assert.deepEqual(
    users.map((message) => message.requestId),
    [first, second, third, fourth],
  );
  assert.deepEqual(users.map(firstText), ['same', 'same', 'scoped', 'same']);
  assert.deepEqual(
    users.map((message) => message.parentId),
    [parent.id, undefined, parent.id, undefined],
  );
  assert.equal(h.events(worker.id).filter((event) => event.type === 'run_start').length, 1);
  function reports() {
    return h
      .messages(parent.id)
      .filter((message) => message.role === 'user')
      .map(firstText)
      .filter((value) => value.startsWith(`[worker ${worker.id}`));
  }
  assert.deepEqual(reports(), [`[worker ${worker.id} stop] same`]);

  const fifth = await send(worker.id, 'ordinary');
  await h.idle(worker.id);
  await h.idle(parent.id);
  assert.deepEqual(reports(), [`[worker ${worker.id} stop] same`]);
  assert.equal(h.events(worker.id).filter((event) => event.type === 'run_start').length, 2);
  assert.deepEqual(
    h
      .messages(worker.id)
      .slice(-2)
      .map((message) => message.role),
    ['user', 'assistant'],
  );
  assert.equal(
    h
      .messages(worker.id)
      .filter((message) => message.role === 'user')
      .at(-1)?.requestId,
    fifth,
  );
});

test('assistant_end uses the stream model window after a prepareRequest switch', async (t) => {
  const s = session(t);
  s.extension(
    'switch-model.mjs',
    `export default api => api.on('prepareRequest', (_, ctx) => {
      const model = ctx.registry.getModel('faux', 'faux-2');
      model.contextWindow = 64000;
      return { model };
    });`,
  );
  s.send('question');
  await s.idle();
  const answer = s.messages().at(-1);
  assert.ok(answer?.role === 'assistant');
  assert.equal(answer.model, 'faux-2');
  const ending = s.events().findLast((event) => event.type === 'assistant_end');
  assert.ok(ending && ending.type === 'assistant_end');
  assert.equal(ending.contextWindow, 64000);
});

test('assistant_end omits non-finite combo context windows', async (t) => {
  const h = home(t);
  h.env.NODE_OPTIONS = `--import=${new URL('./runner-fixture.ts', import.meta.url).href}`;
  h.settings({ combos: { empty: ['missing/a'] } });
  const id = h.ok(['new', '--model', 'combo/empty']).trim();
  h.ok(['send', id, 'goal']);
  await h.idle(id);
  const ending = h.events(id).findLast((event) => event.type === 'assistant_end');
  assert.ok(ending && ending.type === 'assistant_end');
  assert.equal('contextWindow' in ending, false);
  assert.doesNotMatch(readFileSync(h.path(id, 'events.jsonl'), 'utf8'), /"contextWindow":null/);
});

test('assistant_end does not reuse a window for an error created without a request', async (t) => {
  const s = session(t);
  s.extension(
    'bigint.mjs',
    `export default api => api.on('afterToolCall', () => ({ details: 1n }));`,
  );
  s.send('tool');
  await s.idle();
  const endings = s.events().filter((event) => event.type === 'assistant_end');
  assert.equal(endings.length, 2);
  assert.equal(endings[0].contextWindow, 128000);
  assert.equal(endings[1].stopReason, 'error');
  assert.equal('contextWindow' in endings[1], false);
});

test('live thinking is replaceable, temporary and absent from events', async (t) => {
  const s = session(t);
  for (const name of ['hold-thinking_delta-0', 'hold-thinking_delta-1', 'hold-text_start-2'])
    s.hold(name);
  s.send('live-replace');
  await s.wait('thinking_delta-0-ready');
  await until(() => liveText(s) === 'first');
  const { runId } = running(s.status());
  const saved = JSON.parse(readFileSync(s.path('thinking.json'), 'utf8')) as {
    runId: string;
    text: string;
  };
  assert.equal(saved.runId, runId);
  assert.equal(fs.statSync(s.path('thinking.json')).mode & 0o777, 0o600);

  s.release('hold-thinking_delta-0');
  await s.wait('thinking_delta-1-ready');
  await until(() => liveText(s) === 'second');
  assert.ok(!liveText(s).includes('first'));
  s.release('hold-thinking_delta-1');
  await s.wait('text_start-2-ready');
  await until(() => !existsSync(s.path('thinking.json')));
  s.release('hold-text_start-2');
  await s.idle();
  assert.equal(liveText(s), '');
  assert.doesNotMatch(readFileSync(s.path('events.jsonl'), 'utf8'), /first|second|thinking/);
});

test('live thinking is kept whole and disappears on error', async (t) => {
  const s = session(t);
  s.hold('hold-thinking_end-0');
  s.send('live-long');
  await s.wait('thinking_end-0-ready');
  const expected = `${'a'.repeat(100)}😀${'b'.repeat(4090)}👋`;
  await until(() => liveText(s) === expected);
  assert.equal(fs.statSync(s.path('thinking.json')).mode & 0o777, 0o600);
  s.release('hold-thinking_end-0');
  await s.idle();
  const last = s.messages().at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'error');
  assert.equal(liveText(s), '');
  assert.doesNotMatch(readFileSync(s.path('events.jsonl'), 'utf8'), /😀|👋|a{100}/);
});

test('live thinking survives tools and is cleared on interrupt, clear and the next run', async (t) => {
  const s = session(t);
  s.hold('tool');
  s.send('live-tool');
  await s.wait('tool-ready');
  await until(() => liveText(s) === 'tool thought');
  s.ok(['interrupt', s.id]);
  await s.wait('aborted');
  await until(() => liveText(s) === '');
  s.release('tool');
  await s.idle();

  writeFileSync(s.path('thinking.json'), JSON.stringify({ runId: 'stale', text: 'stale thought' }));
  s.ok(['clear', s.id]);
  assert.equal(liveText(s), '');
  writeFileSync(s.path('thinking.json'), JSON.stringify({ runId: 'stale', text: 'stale thought' }));
  s.hold('hold-thinking_start-0');
  s.send('live-replace');
  await s.wait('thinking_start-0-ready');
  assert.equal(liveText(s), '');
  s.release('hold-thinking_start-0');
  await s.idle();
  assert.equal(liveText(s), '');
});

for (const [clock, secondNow] of [
  ['equal timestamps', 1_700_000_000_000],
  ['a rolling-back clock', 1_699_999_999_999],
] as const) {
  test(`send preserves publication order with ${clock}`, async (t) => {
    const h = home(t);
    h.fake();
    const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
    h.preload(`import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
if (process.argv[2] === 'send') {
  Date.now = () => Number(process.env.SEND_NOW);
  crypto.randomUUID = () => process.env.SEND_UUID;
  syncBuiltinESMExports();
}`);
    function sendAt(text: string, now: number, uuid: string) {
      h.env.SEND_NOW = String(now);
      h.env.SEND_UUID = uuid;
      return h.ok(['send', id, text]).trim();
    }
    const fd = fs.openSync(h.path(id, 'lock'), 'a', 0o600);
    function flock(flag: '-x' | '-u') {
      const child = cp.spawnSync('flock', [flag, '3'], {
        encoding: 'utf8',
        stdio: ['ignore', 'ignore', 'pipe', fd],
      });
      assert.equal(child.status, 0, child.stderr);
    }
    const published: string[] = [];
    let queued: string[] = [];
    try {
      flock('-x');
      published.push(sendAt('first', 1_700_000_000_000, 'ffffffff-ffff-ffff-ffff-ffffffffffff'));
      published.push(sendAt('second', secondNow, '00000000-0000-0000-0000-000000000000'));
      queued = h.pending(id);
    } finally {
      try {
        flock('-u');
      } finally {
        fs.closeSync(fd);
      }
    }
    const [first, second] = published;
    const wake = sendAt('wake', 1_700_000_001_000, '11111111-1111-1111-1111-111111111111');
    await h.idle(id);
    assert.equal(new Set([first, second, wake]).size, 3);
    assert.deepEqual(queued, [first, second]);
    assert.deepEqual(
      h
        .messages(id)
        .filter((message) => message.role === 'user')
        .map((message) => [firstText(message), message.requestId]),
      [
        ['first', first],
        ['second', second],
        ['wake', wake],
      ],
    );
  });
}

test('unlock, rescan and reacquisition exclude wait and send even with the client descriptor still open', async (t) => {
  const s = session(t);
  for (const name of ['client', 'settled', 'unlock', 'tool']) s.hold(name);
  const sender = s.start('send', s.id, 'held');
  await s.wait('client-ready');
  await s.wait('settled-ready');
  const second = await s.start('send', s.id, 'tool');
  assert.deepEqual(s.pending(), [second]);
  s.release('settled');
  await s.wait('unlock-ready');
  s.hold('contend');
  const waiter = s.start('wait', s.id);
  const third = s.start('send', s.id, 'during-release');
  await Promise.all([s.wait('wait-blocked'), s.wait('send-blocked')]);
  assert.deepEqual(s.pending(), [second]);
  s.release('unlock');
  await s.wait('tool-ready');
  await s.wait('wait-busy');
  await s.wait(`steer-${await third}`);
  s.release('tool');
  assert.equal(await waiter, '');
  assert.deepEqual(s.pending(), []);
  s.release('client');
  assert.deepEqual(
    s
      .events()
      .filter((e) => e.type === 'user')
      .map((e) => e.requestId),
    [await sender, second, await third],
  );
});

test('last excludes clear; clear hands late work to a runner before wait can see the empty history', async (t) => {
  const s = session(t);
  s.send('old');
  await s.idle();
  const meta = readFileSync(s.path('meta.json'));
  const before = s.events();
  for (const name of ['observe', 'settled', 'unlock']) s.hold(name);
  const reader = s.start('last', s.id);
  await s.wait('observe-ready');
  s.hold('contend');
  const clear = s.start('clear', s.id);
  await s.wait('clear-blocked');
  s.release('observe');
  assert.equal(await reader, 'old');
  await s.wait('settled-ready');
  const next = await s.start('send', s.id, 'history');
  assert.deepEqual(s.pending(), [next]);
  s.release('settled');
  await s.wait('unlock-ready');
  const waiter = s.start('wait', s.id);
  await s.wait('wait-blocked');
  s.release('unlock');
  await clear;
  assert.equal(await waiter, '');
  assert.deepEqual(readFileSync(s.path('meta.json')), meta);
  assert.deepEqual(s.events().slice(0, before.length), before);
  assert.equal(s.events()[before.length].type, 'clear');
  const messages = s.messages();
  assert.deepEqual(messages.map(firstText), ['history', 'history']);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].requestId, next);
});

test('named provider affinity persists in meta.json across processes and preserves meta fields', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  const created = createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const dir = sessionDir(created.id);
  const metaPath = join(dir, 'meta.json');
  const initialMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
  assert.equal(
    providerData('mistral', created.id, () => 'mistral-affinity'),
    'mistral-affinity',
  );
  assert.equal(
    providerData('mistral', created.id, () => {
      throw new Error('cached affinity was not reused');
    }),
    'mistral-affinity',
  );
  assert.equal(
    providerData('opencode', created.id, () => 'opencode-affinity'),
    'opencode-affinity',
  );
  const structured = { token: 'abc', flags: [1, true] };
  assert.deepEqual(
    providerData('structured', created.id, () => structured),
    structured,
  );
  assert.deepEqual(
    providerData('structured', created.id, () => {
      throw new Error('cached provider data was not reused');
    }),
    structured,
  );
  assert.equal(
    providerData('custom-provider', created.id, () => 'custom-affinity'),
    'custom-affinity',
  );
  assert.equal(fs.statSync(metaPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(existsSync(join(dir, 'provider-data.json')), false);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.startsWith('.')),
    [],
  );
  const { providerData: affinity, ...rest } = JSON.parse(readFileSync(metaPath, 'utf8'));
  assert.deepEqual(rest, initialMeta);
  assert.deepEqual(affinity, {
    mistral: 'mistral-affinity',
    opencode: 'opencode-affinity',
    structured,
    'custom-provider': 'custom-affinity',
  });
  const source = new URL('../src/session.ts', import.meta.url).href;
  const output = await runChild(
    h.env,
    `import { providerData } from ${JSON.stringify(source)};
     console.log(providerData('mistral', ${JSON.stringify(created.id)}, () => {
       throw new Error('persisted provider data was not reused');
     }), JSON.stringify(providerData('structured', ${JSON.stringify(created.id)}, () => {
       throw new Error('persisted provider data was not reused');
     })));`,
  );
  assert.equal(output.trim(), `mistral-affinity ${JSON.stringify(structured)}`);
});

test('one-off provider affinity is process-local and never persisted', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  assert.equal(
    providerData('mistral', undefined, () => 'local-one'),
    'local-one',
  );
  assert.equal(
    providerData('mistral', undefined, () => 'different'),
    'local-one',
  );
  assert.equal(
    providerData('opencode', undefined, () => 'local-two'),
    'local-two',
  );
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
  const source = new URL('../src/session.ts', import.meta.url).href;
  const output = await runChild(
    h.env,
    `import { providerData } from ${JSON.stringify(source)};
     console.log(providerData('mistral', undefined, () => 'fresh-process'));`,
  );
  assert.equal(output.trim(), 'fresh-process');
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
});

test('non-UUID session IDs keep provider affinity process-local without touching state', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  assert.equal(
    providerData('mistral', 'external-session', () => 'external-affinity'),
    'external-affinity',
  );
  assert.equal(
    providerData('mistral', 'external-session', () => {
      throw new Error('cached external affinity was not reused');
    }),
    'external-affinity',
  );
  assert.equal(
    providerData('opencode', 'external-session', () => 'external-opencode'),
    'external-opencode',
  );
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
  const source = new URL('../src/session.ts', import.meta.url).href;
  const output = await runChild(
    h.env,
    `import { providerData } from ${JSON.stringify(source)};
     console.log(providerData('mistral', 'external-session', () => 'fresh-external-affinity'));
    `,
  );
  assert.equal(output.trim(), 'fresh-external-affinity');
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);
});

test('one-off agent provider affinity stays process-local while named sessions use meta.json', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  const pi = import.meta.resolve('@earendil-works/pi-ai');
  h.extension(
    'affinity.mjs',
    `import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(pi)};
     import { providerData } from 'slopq';
     export default (api) => {
       const faux = fauxProvider({ provider: 'local', models: [{ id: 'one' }] });
       faux.setResponses([fauxAssistantMessage('ok')]);
       const wrap = (stream) => (model, context, options) => {
         providerData('local', options?.sessionId, () => 'generated-affinity');
         return stream(model, context, options);
       };
       api.registerProvider({
         ...faux.provider,
         stream: wrap(faux.provider.stream),
         streamSimple: wrap(faux.provider.streamSimple),
       });
     };`,
  );
  await (await freshAgent(sessionConfig({ model: 'local/one', cwd: h.env.HOME }))).prompt('hello');
  assert.equal(existsSync(h.env.XDG_STATE_HOME), false);

  const created = createSession({ model: 'local/one', cwd: h.env.HOME });
  await (await freshAgent(loadSession(created.id))).prompt('hello');
  const dir = sessionDir(created.id);
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  assert.deepEqual(meta.providerData, { local: 'generated-affinity' });
  assert.equal(existsSync(join(dir, 'provider-data.json')), false);
});

test('clear removes provider affinity from meta before truncating history and preserves meta', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  const created = createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const dir = sessionDir(created.id);
  const metaPath = join(dir, 'meta.json');
  const messagesPath = join(dir, 'messages.jsonl');
  const initialMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
  writeFileSync(messagesPath, `${JSON.stringify(fauxAssistantMessage('old'))}\n`);
  assert.equal(
    providerData('mistral', created.id, () => 'old-affinity'),
    'old-affinity',
  );
  const truncate = fs.truncateSync;
  let metaAtTruncate: Record<string, unknown> | undefined;
  t.mock.method(fs, 'truncateSync', ((...args: unknown[]) => {
    metaAtTruncate = JSON.parse(readFileSync(metaPath, 'utf8'));
    return (truncate as (...value: unknown[]) => void)(...args);
  }) as typeof fs.truncateSync);
  syncBuiltinESMExports();
  try {
    await clear(created.id);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(metaAtTruncate?.providerData, undefined);
  assert.deepEqual(metaAtTruncate, initialMeta);
  assert.equal(readFileSync(messagesPath, 'utf8'), '');
  assert.deepEqual(JSON.parse(readFileSync(metaPath, 'utf8')), initialMeta);
  assert.equal(
    providerData('mistral', created.id, () => 'new-affinity'),
    'new-affinity',
  );
  const { providerData: affinity, ...rest } = JSON.parse(readFileSync(metaPath, 'utf8'));
  assert.deepEqual(rest, initialMeta);
  assert.deepEqual(affinity, { mistral: 'new-affinity' });
});

test('rm removes provider affinity and clears its process-local cache without recreating meta', async (t) => {
  const h = home(t);
  withEnv(t, h.env);
  const created = createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const dir = sessionDir(created.id);
  assert.equal(
    providerData('opencode', created.id, () => 'old-affinity'),
    'old-affinity',
  );
  await rm(created.id);
  assert.equal(existsSync(dir), false);
  clearProviderData(created.id);
  assert.equal(existsSync(dir), false);
  assert.equal(
    providerData('opencode', created.id, () => 'new-affinity'),
    'new-affinity',
  );
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(join(dir, 'meta.json')), false);
});

test('send behind an idle waiter wakes its own runner and commits once', async (t) => {
  const s = session(t);
  const first = s.send('first');
  await s.idle();
  s.hold('observe');
  const waiter = s.start('wait', s.id);
  await s.wait('observe-ready');
  s.hold('contend');
  const sender = s.start('send', s.id, 'second');
  await s.wait('send-blocked');
  assert.deepEqual(s.pending(), []);
  s.release('observe');
  assert.equal(await waiter, '');
  const second = await sender;
  await s.idle();
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map((m) => m.requestId),
    [first, second],
  );
});

test('a probe surviving SIGKILL of the observer keeps send behind the directory gate', async (t) => {
  const s = session(t);
  s.ok(['clear', s.id]); // Create the runner lock without starting a runner.
  s.hold('probe');
  let helper: string | undefined;
  let sender: Promise<string>;
  try {
    await assert.rejects(s.start('wait', s.id), { signal: 'SIGKILL' });
    helper = readFileSync(s.file('probe-ready'), 'utf8').trim();
    s.hold('contend');
    sender = s.start('send', s.id, 'after crash');
    await until(() => existsSync(s.file('send-blocked')) || s.pending().length);
    assert.ok(
      existsSync(s.file('send-blocked')),
      'sender acquired the gate while the probe was still held',
    );
    assert.deepEqual(s.pending(), []);
    assert.ok(existsSync(`/proc/${helper}`));
  } finally {
    s.release('probe');
    if (helper) await until(() => !existsSync(`/proc/${helper}`));
  }
  const request = await sender;
  await s.idle();
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map((m) => m.requestId),
    [request],
  );
});

test('an idle parent waiter stays for a future worker report', async (t) => {
  const s = session(t, 'orchestrator');
  s.env.NODE_OPTIONS = `${gate} --import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  const first = s.send(
    JSON.stringify(fauxToolCall('worker', { task: 'assigned task', model: 'faux/faux-1' })),
  );
  await s.idle();
  await s.wait('ready');
  const worker = firstText(s.messages().at(-1));
  s.hold('observe');
  const waiter = s.start('wait', s.id);
  await s.wait('observe-ready');
  s.hold('contend');
  s.hold('release');
  await s.wait(`${worker}-blocked`);
  assert.deepEqual(s.pending(), []);
  s.release('observe');
  assert.equal(await waiter, '');
  // The report must already be handled, rather than arriving after wait returns.
  const users = s.messages().filter((m) => m.role === 'user');
  assert.equal(users.length, 2);
  assert.equal(users[0].requestId, first);
  assert.match(firstText(users[1]), new RegExp(`^\\[worker ${worker} stop\\] done`));
  assert.equal(await s.start('last', s.id), 'ack');
  assert.equal(await s.start('wait', worker), '');
  await s.idle();
});

test('wait includes active workers for CLI and client until the parent handles the report', async (t) => {
  const s = session(t, 'orchestrator');
  withEnv(t, s.env);
  s.env.NODE_OPTIONS = `${gate} --import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  s.send(JSON.stringify(fauxToolCall('worker', { task: 'assigned task', model: 'faux/faux-1' })));
  await s.idle();
  await s.wait('ready');
  const worker = firstText(s.messages().at(-1));
  assert.equal(s.json(worker, 'status').state, 'running');

  let cliReturned = false;
  let clientReturned = false;
  const cliWaiter = s.start('wait', s.id).then((value) => {
    cliReturned = true;
    return value;
  });
  const clientWaiter = createSlopq()
    .wait(s.id)
    .then(() => {
      clientReturned = true;
    });
  await sleep(250);
  const returnedWhileWorkerRan = [cliReturned, clientReturned];
  s.hold('release');
  await Promise.all([cliWaiter, clientWaiter]);

  assert.deepEqual(returnedWhileWorkerRan, [false, false]);
  assert.equal(await s.start('last', s.id), 'ack');
  assert.equal(s.json(worker, 'status').state, 'idle');
});

test('wait and ls include a running grandchild below an idle worker', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  s.env.NODE_OPTIONS = `${gate} --import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  const grandchild = createSession({}, loadSession(worker.id));
  await send(grandchild.id, 'assigned task', worker.id);
  await s.wait('ready');

  async function stateOf(id: string) {
    return (await listSessions()).find((row) => row.id === id)?.state;
  }
  const before = [await stateOf(grandchild.id), await stateOf(worker.id), await stateOf(parent.id)];
  let returned = false;
  let scopedReturned = false;
  const waiter = s.start('wait', parent.id).then((value) => {
    returned = true;
    return value;
  });
  const scopedWaiter = createSlopq(loadSession(parent.id))
    .wait(worker.id)
    .then(() => {
      scopedReturned = true;
    });
  await sleep(250);
  const returnedWhileGrandchildRan = [returned, scopedReturned];
  s.hold('release');
  await Promise.all([waiter, scopedWaiter]);

  assert.deepEqual(before, ['running', 'waiting', 'waiting']);
  assert.deepEqual(returnedWhileGrandchildRan, [false, false]);
  assert.equal(s.json(grandchild.id, 'status').state, 'idle');
  assert.equal(s.json(worker.id, 'status').state, 'idle');
  assert.equal(await s.start('last', worker.id), 'ack');
  const workerMessages = readFileSync(join(sessionDir(worker.id), 'messages.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as SessionMessage);
  assert.match(firstText(workerMessages.at(-2)), new RegExp(`^\\[worker ${grandchild.id} stop\\]`));
});

test('wait ignores worker failures and crashes but preserves the parent error', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  const client = createSlopq();
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(
    join(sessionDir(worker.id), 'status.json'),
    JSON.stringify({ state: 'error', message: 'worker failed' }),
  );
  await client.wait(parent.id);

  const grandchild = createSession({}, loadSession(worker.id));
  writeFileSync(
    join(sessionDir(grandchild.id), 'inbox', 'queued'),
    JSON.stringify({ text: 'work' }),
  );
  holdRunnerLock(t, join(sessionDir(grandchild.id), 'lock'));
  const states = new Map((await listSessions()).map(({ id, state }) => [id, state]));
  assert.equal(states.get(worker.id), 'error');
  assert.equal(states.get(parent.id), 'idle');
  await client.wait(parent.id);

  writeFileSync(
    join(sessionDir(worker.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'crashed', pid: 999999 }),
  );
  await client.wait(parent.id);

  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'work' }));
  holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  writeFileSync(
    join(sessionDir(parent.id), 'status.json'),
    JSON.stringify({ state: 'error', message: 'parent failed' }),
  );
  await assert.rejects(client.wait(parent.id), /parent failed/);
});

test('wait ignores an orphaned worker inbox but the worker itself still fails', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  const client = createSlopq();
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'work' }));
  const states = new Map((await listSessions()).map(({ id, state }) => [id, state]));
  assert.equal(states.get(worker.id), 'pending');
  assert.equal(states.get(parent.id), 'idle');
  await client.wait(parent.id);
  await assert.rejects(client.wait(worker.id), /Pending requests without a runner/);
});

test('wait carries a live grandchild through an orphaned pending worker', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  const grandchild = createSession({}, loadSession(worker.id));
  const client = createSlopq();
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'work' }));
  writeFileSync(
    join(sessionDir(grandchild.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const release = holdRunnerLock(t, join(sessionDir(grandchild.id), 'lock'));
  async function stateOf(id: string) {
    return (await listSessions()).find((row) => row.id === id)?.state;
  }
  const before = [await stateOf(grandchild.id), await stateOf(worker.id), await stateOf(parent.id)];
  let returned = false;
  const waiter = client.wait(parent.id).then(() => {
    returned = true;
  });
  await sleep(250);
  const returnedWhileGrandchildRan = returned;
  writeFileSync(join(sessionDir(grandchild.id), 'status.json'), JSON.stringify({ state: 'idle' }));
  release();
  await waiter;

  assert.deepEqual(
    { before, returnedWhileGrandchildRan },
    { before: ['running', 'pending', 'waiting'], returnedWhileGrandchildRan: false },
  );
  assert.deepEqual(
    [await stateOf(grandchild.id), await stateOf(worker.id), await stateOf(parent.id)],
    ['idle', 'pending', 'idle'],
  );
});

test('wait rechecks a new grandchild before returning', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  const grandchild = createSession({}, loadSession(worker.id));
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(
    join(sessionDir(grandchild.id), 'inbox', 'queued'),
    JSON.stringify({ text: 'work' }),
  );
  holdRunnerLock(t, join(sessionDir(grandchild.id), 'lock'));

  const readDir = fsp.readdir;
  let sessionReads = 0;
  t.mock.method(fsp, 'readdir', (async (dir: string) => {
    if (dir === sessionsDir() && ++sessionReads === 1) return [parent.id, worker.id];
    return readDir(dir);
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  let returned = false;
  const waiter = createSlopq()
    .wait(parent.id)
    .then(() => {
      returned = true;
    });
  try {
    await until(() => sessionReads >= 2);
    await sleep(50);
    const returnedBeforeDelete = returned;
    rmSync(sessionDir(grandchild.id), { recursive: true, force: true });
    await waiter;
    assert.equal(returnedBeforeDelete, false);
  } finally {
    rmSync(sessionDir(grandchild.id), { recursive: true, force: true });
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait compares session IDs for a new worker before its first message', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  const readDir = fsp.readdir;
  let sessionReads = 0;
  t.mock.method(fsp, 'readdir', (async (dir: string) => {
    if (dir === sessionsDir() && ++sessionReads === 1) return [parent.id];
    return readDir(dir);
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  try {
    await createSlopq().wait(parent.id);
    assert.equal(sessionReads, 4);
    assert.deepEqual(s.pending(worker.id), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait does not reuse a snapshot across clear', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('old'))}\n`,
  );
  const readDir = fsp.readdir;
  let sessionReads = 0;
  t.mock.method(fsp, 'readdir', (async (dir: string) => {
    if (dir === sessionsDir() && ++sessionReads === 2) await clear(parent.id);
    return readDir(dir);
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  try {
    await createSlopq().wait(parent.id);
    assert.equal(sessionReads, 4);
    assert.equal(readFileSync(join(sessionDir(parent.id), 'messages.jsonl'), 'utf8'), '');
    assert.equal(s.events(parent.id).at(-1)?.type, 'clear');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait rechecks the tree if the root changed after both snapshots', async (t) => {
  const h = localHome(t);
  const { id } = createSession({ model: 'faux/faux-1' });
  const { stat } = fsp;
  let markers = 0;
  t.mock.method(fsp, 'stat', (async (path: string) => {
    const result = await stat(path);
    if (path === h.path(id, 'events.jsonl') && ++markers === 2) await clear(id);
    return result;
  }) as typeof fsp.stat);
  syncBuiltinESMExports();
  try {
    await wait(id);
    assert.equal(markers, 6); // Two snapshots and a gated root check, twice.
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait tolerates a worker deleted while it is active', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  writeFileSync(
    join(sessionDir(parent.id), 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('answer'))}\n`,
  );
  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'work' }));
  holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  let returned = false;
  const waiter = createSlopq()
    .wait(parent.id)
    .then(() => {
      returned = true;
    });
  await sleep(100);
  const returnedBeforeDelete = returned;
  rmSync(sessionDir(worker.id), { recursive: true, force: true });
  await waiter;
  assert.equal(returnedBeforeDelete, false);
});

test('failure retains uncommitted input but retries on a new send during handoff', async (t) => {
  const s = session(t);
  s.hold('fail-once');
  s.hold('settled');
  const first = s.send('first');
  await s.wait('settled-ready');
  assert.equal(s.status().state, 'error');
  const second = await s.start('send', s.id, 'retry');
  assert.deepEqual(s.pending(), [first, second]);
  s.release('settled');
  assert.equal(await s.start('wait', s.id), '');
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map((m) => m.requestId),
    [first, second],
  );
  assert.deepEqual(
    s.messages().map((message) => message.role),
    ['user', 'user', 'assistant'],
  );
  assert.deepEqual(s.messages().map(firstText), ['first', 'retry', 'retry']);
  assert.equal(s.events().filter((e) => e.type === 'error').length, 1);
});

test('tools finish before ordered steers batch into one next turn; idle runner exits and next send restores history', async (t) => {
  const s = session(t);
  s.hold('tool');
  const first = s.send('tool');
  await s.wait('tool-ready');
  const { pid } = running(s.status());
  const waiter = s.start('wait', s.id);
  await s.wait('wait-busy');
  rejects(s, /busy/, s.id, ['last']);
  assert.match(s.cli(['clear', s.id]).stderr, /busy/);
  const steer = s.send('steer');
  const later = s.send('later');
  await s.wait(`steer-${steer}`);
  await s.wait(`steer-${later}`);
  assert.deepEqual(s.pending(), [steer, later]);
  assert.equal(s.ok(['ls']).split('\t')[2], 'running');
  s.release('tool');
  assert.equal(await waiter, '');
  assert.equal(await s.start('last', s.id), 'later');
  await until(() => !existsSync(`/proc/${pid}`));
  assert.doesNotMatch(readFileSync(s.file('effects'), 'utf8'), /\/lock/);
  assert.deepEqual(
    s.messages().map((m) => {
      const [block] = m.content;
      return typeof block !== 'string' && block.type === 'toolCall' ? block.name : firstText(m);
    }),
    ['tool', 'gate', 'result', 'steer', 'later', 'later'],
  );
  assert.deepEqual(
    s
      .messages()
      .filter((message) => message.role === 'user')
      .map((message) => message.requestId),
    [first, steer, later],
  );
  const events = s.events();
  assert.equal(events.filter((e) => e.type === 'run_start').length, 1);
  assert.deepEqual(
    events
      .filter((e) => 'toolName' in e)
      .map((e) => [e.type, e.toolName, 'isError' in e ? e.isError : undefined]),
    [
      ['tool_execution_start', 'gate', undefined],
      ['tool_execution_end', 'gate', false],
    ],
  );
  s.ok(['send', s.id], 'history');
  await s.idle();
  assert.equal(firstText(s.messages().at(-1)), 'tool,steer,later,history');
});

test('steers remain durable after the final poll until user message_end', async (t) => {
  const s = session(t);
  s.hold('final');
  const first = s.send('first');
  await s.wait('final-ready');
  const steer = s.send('late');
  const later = s.send('later');
  await s.wait(`steer-${steer}`);
  await s.wait(`steer-${later}`);
  assert.deepEqual(s.pending(), [steer, later]);
  s.release('final');
  await s.idle();
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map((m) => m.requestId),
    [first, steer, later],
  );
  assert.deepEqual(
    s.messages().map((message) => message.role),
    ['user', 'assistant', 'user', 'user', 'assistant'],
  );
});

test('interrupt with no later work leaves no usable answer', async (t) => {
  const s = session(t);
  s.hold('tool');
  s.send('tool');
  await s.wait('tool-ready');
  s.ok(['interrupt', s.id]);
  await s.wait('aborted');
  s.release('tool');
  delete s.env.NODE_OPTIONS;
  rejects(s, /interrupted/);
});

test('abort clears only the current Pi run; queued and mid-abort requests survive', async (t) => {
  const s = session(t);
  s.hold('tool');
  const first = s.send('tool');
  await s.wait('tool-ready');
  const { runId } = running(s.status());
  const queued = s.send('queued');
  await s.wait(`steer-${queued}`);
  s.ok(['interrupt', s.id]);
  await s.wait('aborted');
  const during = s.send('during');
  assert.deepEqual(s.pending(), [queued, during]);
  s.release('tool');
  await s.idle();
  s.ok(['interrupt', s.id]);
  writeFileSync(s.path(`interrupt-${runId}`), 'true');
  const next = s.send('next');
  await s.idle();
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'assistant')
      .map((m) => m.stopReason),
    ['toolUse', 'aborted', 'stop', 'stop'],
  );
  const messages = s.messages();
  assert.deepEqual(
    messages.filter((message) => message.role === 'user').map((message) => message.requestId),
    [first, queued, during, next],
  );
  const queuedIndex = messages.findIndex(
    (message) => 'requestId' in message && message.requestId === queued,
  );
  assert.deepEqual(
    messages.slice(queuedIndex).map((message) => message.role),
    ['user', 'user', 'assistant', 'user', 'assistant'],
  );
  assert.deepEqual(
    s
      .events()
      .filter((e) => e.type === 'user')
      .map((e) => e.text),
    ['tool', 'queued', 'during', 'next'],
  );
  assert.equal(s.events().find((e) => e.type === 'tool_execution_end')?.error, 'cancelled');
});

test('later inbox unlink failures recover without repeating committed inputs', async (t) => {
  const s = session(t);
  const release = holdRunnerLock(t, s.path('lock'));
  const first = s.send('first');
  const second = s.send('second');
  s.hold(`eio-${second}`);
  release();
  const wake = s.send('wake');
  await until(() => {
    const state = s.status().state;
    return state === 'error' || (state === 'idle' && s.unlocked(s.id));
  });
  const failure = s.status();
  const next = s.send('next');
  await s.idle();
  const users = s.messages().filter((message) => message.role === 'user');
  assert.deepEqual(
    users.map((message) => message.requestId),
    [first, second, wake, next],
    'startup recovery drops the committed inbox file instead of prompting it again',
  );
  assert.equal(failure.state, 'error');
  assert.match(failure.message ?? '', /EIO|Input was not committed/);
});

test('interrupt at the start of a batch does not report uncommitted input', async (t) => {
  const s = session(t);
  const release = holdRunnerLock(t, s.path('lock'));
  const first = s.send('first');
  const second = s.send('second');
  release();
  s.hold('hold-text_start-0');
  const wake = s.send('wake');
  await s.wait('text_start-0-ready');
  const { runId } = running(s.status());
  writeFileSync(s.path(`interrupt-${runId}`), 'true');
  await until(() => s.events().some((event) => event.type === 'interrupt'));
  s.release('hold-text_start-0');
  await s.idle();
  assert.deepEqual(
    s
      .messages()
      .filter((message) => message.role === 'user')
      .map((message) => message.requestId),
    [first, second, wake],
  );
  assert.doesNotMatch(
    s
      .events()
      .flatMap((event) => (event.type === 'error' ? [event.message] : []))
      .join('\n'),
    /Input was not committed/,
  );
});

test('crash during tool: repair torn logs, skip committed IDs, preserve unconsumed requests, never resume effects', async (t) => {
  const s = session(t);
  s.hold('tool');
  const first = s.send('tool');
  await s.wait('tool-ready');
  const queued = s.send('pending');
  await s.wait(`steer-${queued}`);
  const waiter = assert.rejects(s.start('wait', s.id), {
    code: 1,
    stdout: '',
    stderr: /stopped unexpectedly/,
  });
  await s.wait('wait-busy');
  process.kill(running(s.status()).pid, 'SIGKILL');
  await waiter;
  await until(() => s.unlocked(s.id));
  s.release('tool');
  rejects(s, /stopped unexpectedly/, s.id, ['last']);
  assert.deepEqual(s.pending(), [queued]);
  // Also simulate a crash between the history append and inbox unlink.
  writeFileSync(s.path(`inbox/${first}`), JSON.stringify({ text: 'tool' }));
  for (const log of ['messages', 'events'])
    appendFileSync(s.path(`${log}.jsonl`), Buffer.from('{"torn":"😀').subarray(0, -1));
  const next = s.send('next');
  await s.idle();
  assert.equal(readFileSync(s.file('effects'), 'utf8').match(/called\n/g)?.length, 1);
  assert.deepEqual(
    s
      .messages()
      .filter((m) => m.role === 'user')
      .map((m) => m.requestId),
    [first, queued, next],
  );
  assert.match(s.events().find((e) => e.type === 'error')?.message ?? '', /uncertain/);
  assert.deepEqual(
    s.events().map((e) => e.seq),
    s.events().map((_, i) => i + 1),
  );
});

test('spawn, model and runner startup failures are visible and release ownership', async (t) => {
  const s = session(t);
  s.send('success');
  await s.idle();
  assert.equal(await s.start('last', s.id), 'success');
  s.fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: 'model failed' })]);
  s.send('fail');
  delete s.env.NODE_OPTIONS;
  rejects(s, /model failed/);
  assert.equal(s.events().find((e) => e.type === 'error')?.message, 'model failed');
  const cwd = s.file('work');
  mkdirSync(cwd);
  const gone = s.ok(['new', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
  rmSync(cwd, { recursive: true });
  const failed = s.cli(['send', gone, 'fail']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /spawn.*ENOENT/);
  rejects(s, /spawn.*ENOENT/, gone);
  s.fake();
  const bad = s.ok(['new', '--model', 'unknown/model']).trim();
  s.ok(['send', bad, 'fail']);
  delete s.env.NODE_OPTIONS;
  rejects(s, /Unknown model/, bad);
  assert.ok(s.unlocked(bad));
  assert.match(s.cli(['clear', bad]).stderr, /busy/);
  assert.deepEqual(s.events(bad), [
    { seq: 1, type: 'error', message: 'Unknown model: unknown/model' },
  ]);
  assert.equal(s.pending(bad).length, 1);
  assert.match(s.ok(['ls']), new RegExp(`^${bad}\\tdefault\\terror\\t`, 'm'));
});

test('background retry diagnostics sanitize non-TTY runner.log output', async (t) => {
  const s = session(t);
  s.settings({ retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 } });
  s.fake([
    fauxAssistantMessage([], {
      stopReason: 'error',
      errorMessage: 'bad\x1b[31m\x07\u202e\nforged',
    }),
    fauxAssistantMessage('recovered'),
  ]);
  s.send('goal');
  await s.idle();
  const log = readFileSync(s.path('runner.log'), 'utf8');
  assert.match(log, /slopq: retry attempt 1\/1 in 0ms: bad forged/);
  for (const control of ['\x1b', '\x07', '\u202e']) assert.ok(!log.includes(control));
  assert.doesNotMatch(log, /\nforged/);
  assert.equal(
    s.events().some((event) => JSON.stringify(event).includes('slopq: retry')),
    false,
  );
  assert.equal(await s.start('last', s.id), 'recovered');
});

test('ls reports waiting, then pending and running after a worker report arrives', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  async function stateOf(id: string) {
    return (await listSessions()).find((row) => row.id === id)?.state;
  }
  writeFileSync(join(sessionDir(worker.id), 'inbox', 'queued'), JSON.stringify({ text: 'queued' }));
  const release = holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  assert.equal(await stateOf(worker.id), 'pending');
  assert.equal(await stateOf(parent.id), 'waiting');
  rmSync(join(sessionDir(worker.id), 'inbox', 'queued'));
  assert.equal(await stateOf(parent.id), 'idle');
  release();

  s.hold('tool');
  await send(worker.id, 'tool', parent.id);
  await s.wait('tool-ready');
  assert.equal(await stateOf(worker.id), 'running');
  assert.equal(await stateOf(parent.id), 'waiting');
  const workerPid = running(s.json(worker.id, 'status')).pid;

  s.hold('publish');
  s.hold('launch');
  s.release('tool');
  await s.wait('publish-ready');
  s.release('publish');
  await s.wait('launch-ready');
  assert.equal(await stateOf(worker.id), 'running');
  assert.equal(await stateOf(parent.id), 'pending');

  s.hold('final');
  s.release('launch');
  await s.wait('final-ready');
  assert.equal(await stateOf(parent.id), 'running');
  const parentPid = running(s.json(parent.id, 'status')).pid;

  s.release('final');
  await until(
    () =>
      s.json(parent.id, 'status').state === 'idle' &&
      !s.pending(parent.id).length &&
      s.unlocked(parent.id),
  );
  await until(() => !existsSync(`/proc/${parentPid}`));
  assert.equal(await stateOf(parent.id), 'idle');
  await until(
    () =>
      s.json(worker.id, 'status').state === 'idle' &&
      !s.pending(worker.id).length &&
      s.unlocked(worker.id),
  );
  await until(() => !existsSync(`/proc/${workerPid}`));
  assert.equal(await stateOf(worker.id), 'idle');
});

for (const [path, after] of [
  ['the lock-free path', 1],
  ['the directory gate', 3],
] as const) {
  test(`ls never shows idle when the owner starts a run between two reads on ${path}`, async (t) => {
    const h = localHome(t);
    const { id } = createSession({ model: 'faux/faux-1' });
    const queued = h.path(id, 'inbox/queued');
    writeFileSync(queued, JSON.stringify({ text: 'queued' }));
    holdRunnerLock(t, h.path(id, 'lock'));
    const { readdir, readFile } = fsp;
    let reads = 0;
    let gated: boolean | undefined;
    function step() {
      if (++reads !== after) return;
      gated = cp.spawnSync('flock', ['-n', h.path(id), 'true']).status === 1;
      // The order drain uses: status first, then consume the request.
      writeFileSync(
        h.path(id, 'status.json'),
        JSON.stringify({ state: 'running', runId: 'live', pid: process.pid }),
      );
      rmSync(queued);
    }
    t.mock.method(fsp, 'readdir', (async (dir: string) => {
      const names = await readdir(dir);
      if (dir === h.path(id, 'inbox')) step();
      return names;
    }) as typeof fsp.readdir);
    t.mock.method(fsp, 'readFile', (async (file: string, options: 'utf8') => {
      const data = await readFile(file, options);
      if (file === h.path(id, 'status.json')) step();
      return data;
    }) as typeof fsp.readFile);
    syncBuiltinESMExports();
    try {
      const [row] = await listSessions();
      assert.equal(gated, after === 3);
      assert.equal(row.state, 'running');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test('ls keeps a live runner running, shows a SIGKILLed runner as error, and stops waiting', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const worker = createSession({}, loadSession(parent.id));
  async function stateOf(id: string) {
    return (await listSessions()).find((row) => row.id === id)?.state;
  }
  s.hold('tool');
  await send(worker.id, 'tool', parent.id);
  await s.wait('tool-ready');
  assert.equal(await stateOf(worker.id), 'running');
  assert.equal(await stateOf(parent.id), 'waiting');
  const pid = running(s.json(worker.id, 'status')).pid;
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(worker.id));
  assert.equal(s.json(worker.id, 'status').state, 'running');
  assert.equal(await stateOf(worker.id), 'error');
  assert.equal(await stateOf(parent.id), 'idle');

  const missing = createSession({ model: 'faux/faux-1' });
  writeFileSync(
    join(sessionDir(missing.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  assert.equal(await stateOf(missing.id), 'error');
  assert.ok(!existsSync(join(sessionDir(missing.id), 'lock')));
});

test('rm refuses while any session in the tree is busy and deletes nothing', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const worker = createSession({}, loadSession(s.id)).id;
  const grandchild = createSession({}, loadSession(worker)).id;
  const tree = [s.id, worker, grandchild];
  s.hold('tool');
  await send(s.id, 'tool');
  await s.wait('tool-ready');
  const parentBusy = s.cli(['rm', s.id]);
  assert.equal(parentBusy.status, 1);
  assert.equal(parentBusy.stdout, '');
  assert.match(parentBusy.stderr, new RegExp(`Session is busy: ${s.id}`));
  for (const id of tree) assert.ok(existsSync(sessionDir(id)));
  s.release('tool');
  await s.idle();

  rmSync(s.file('tool-ready'), { force: true });
  s.hold('tool');
  await send(worker, 'tool');
  await s.wait('tool-ready');
  const workerBusy = s.cli(['rm', s.id]);
  assert.equal(workerBusy.status, 1);
  assert.match(workerBusy.stderr, new RegExp(`Session is busy: ${worker}`));
  for (const id of tree) assert.ok(existsSync(sessionDir(id)));
  s.release('tool');
  await until(
    () =>
      !s.pending(worker).length && s.json(worker, 'status').state === 'idle' && s.unlocked(worker),
  );
});

test('rm takes one ID and rejects several without deleting anything', (t) => {
  const s = session(t);
  function pathOf(id: string) {
    return join(s.env.XDG_STATE_HOME, 'slopq', 'sessions', id);
  }
  const first = s.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = s.ok(['new', '--model', 'faux/faux-1']).trim();
  const several = s.cli(['rm', first, second]);
  assert.equal(several.status, 1);
  assert.equal(several.stdout, '');
  assert.match(several.stderr, /too many arguments/);
  assert.ok(existsSync(pathOf(first)) && existsSync(pathOf(second)));

  const unknown = '00000000-0000-0000-0000-000000000000';
  const missing = s.cli(['rm', unknown]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, new RegExp(`Unknown session: ${unknown}`));
  const usage = s.cli(['rm']);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /^error: missing required argument 'id'/);

  assert.equal(s.ok(['rm', first]), '');
  assert.ok(!existsSync(pathOf(first)) && existsSync(pathOf(second)));
});

test('rm finishes tree deletion and cache cleanup when cancelled after deletion starts', async (t) => {
  const h = localHome(t);
  const parent = createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const child = createSession({ cwd: h.env.HOME, model: 'faux/faux-1' }, parent);
  providerData('test', child.id, () => 'cached');
  const controller = new AbortController();
  const rename = fsp.rename;
  t.mock.method(fsp, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    const result = await rename(from, to);
    if (from === sessionDir(child.id)) controller.abort();
    return result;
  });
  syncBuiltinESMExports();
  try {
    await createSlopq().rm(parent.id, { signal: controller.signal });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(!existsSync(sessionDir(child.id)));
  assert.ok(!existsSync(join(sessionsDir(), `.${child.id}`)));
  assert.equal(
    providerData('test', child.id, () => 'fresh'),
    'fresh',
  );
  assert.ok(!existsSync(sessionDir(parent.id)));
});

test('a send racing with rm fails without restoring the deleted session', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  s.hold('rm-rename');
  let removing: Promise<string> | undefined;
  let sending: Promise<string> | undefined;
  try {
    removing = s.start('rm', s.id);
    await s.wait('rm-rename-ready');
    s.hold('contend');
    sending = s.start('send', s.id, 'race');
    await s.wait('send-blocked');
  } finally {
    rmSync(s.file('rm-rename'), { force: true });
  }
  assert.ok(removing);
  assert.ok(sending);
  await assert.rejects(sending, { code: 1, stdout: '', stderr: /ENOENT|Unknown session/ });
  assert.equal(await removing, '');
  assert.ok(!existsSync(sessionDir(s.id)));
  assert.ok(
    !fs
      .readdirSync(join(s.env.XDG_STATE_HOME, 'slopq', 'sessions'))
      .some((name) => name.endsWith(s.id)),
  );
});

test('ls skips a session that disappears while it is being read', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const alive = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const victim = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const victimStatus = join(sessionDir(victim.id), 'status.json');
  const readFile = fsp.readFile;
  t.mock.method(fsp, 'readFile', ((file: unknown, options?: unknown) => {
    if (file === victimStatus) {
      rmSync(sessionDir(victim.id), { recursive: true, force: true });
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return (readFile as (...args: unknown[]) => unknown)(file, options);
  }) as typeof fsp.readFile);
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await listSessions()).map((row) => row.id).sort(), [alive.id, s.id].sort());
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('wait reports Unknown session when its session disappears', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  s.ok(['clear', s.id]);
  s.hold('observe');
  const waiter = s.start('wait', s.id);
  await s.wait('observe-ready');
  rmSync(sessionDir(s.id), { recursive: true, force: true });
  s.release('observe');
  await assert.rejects(waiter, {
    code: 1,
    stdout: '',
    stderr: new RegExp(`Unknown session: ${s.id}`),
  });
});

test('rm closes the lock before the gate when rename fails', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const victim = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const dir = sessionDir(victim.id);
  const lockPath = join(dir, 'lock');
  const order: string[] = [];
  let failing = false;
  const { open, rename } = fsp;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    const close = file.close.bind(file);
    file.close = async () => {
      await close();
      if (failing) order.push(args[0] === lockPath ? 'lock' : args[0] === dir ? 'gate' : 'other');
    };
    return file;
  });
  t.mock.method(fsp, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    if (from === dir) {
      failing = true;
      throw Object.assign(new Error('rename failed'), { code: 'EACCES' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(rm(victim.id), /rename failed/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(order, ['lock', 'gate']);
  assert.ok(existsSync(dir));
});

test('wait and rm keep flock helper errors instead of treating sessions as gone', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const victim = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  s.env.PATH = '';
  function check(error: unknown) {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^flock -x: spawn flock ENOENT$/);
    assert.ok(
      error.cause instanceof Error && 'code' in error.cause && error.cause.code === 'ENOENT',
    );
    return true;
  }
  await assert.rejects(wait(victim.id), check);
  await assert.rejects(rm(victim.id), check);
  assert.ok(existsSync(sessionDir(victim.id)));
});

test('a delegated spawn fails directly even when the parent is gone', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  const cwd = s.file('removed');
  mkdirSync(cwd);
  const worker = createSession({ cwd, model: 'faux/faux-1' }, loadSession(parent.id));
  rmSync(cwd, { recursive: true });
  rmSync(sessionDir(parent.id), { recursive: true });

  await assert.rejects(send(worker.id, 'delegated', parent.id), /spawn.*ENOENT/);
  assert.equal(s.pending(worker.id).length, 1);
  assert.equal(s.unlocked(worker.id), true);
});

test('a failed direct wake reports a concurrent delegated request once', async (t) => {
  const h = home(t);
  h.fake();
  withEnv(t, h.env);
  const parent = createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const cwd = join(h.env.HOME, 'removed');
  mkdirSync(cwd);
  const worker = createSession({ cwd }, parent);
  rmSync(cwd, { recursive: true });

  // Make the first open slower so a racing helper could otherwise take the delegated wake.
  const { open } = fsp;
  let first = true;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (first && args[0] === h.path(worker.id)) {
      first = false;
      await sleep(50);
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  let delegated: string | undefined;
  try {
    [, delegated] = await Promise.all([
      assert.rejects(send(worker.id, 'direct'), /spawn.*ENOENT/),
      send(worker.id, 'delegated', parent.id),
    ]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(delegated && h.pending(worker.id).includes(delegated));
  assert.equal(h.pending(worker.id).length, 2);
  assert.equal(h.events(worker.id).filter((event) => event.type === 'error').length, 1);
  await h.idle(parent.id);
  const reports = h.messages(parent.id).filter((message) => message.role === 'user');
  assert.equal(reports.length, 1);
  assert.match(
    firstText(reports[0]),
    new RegExp(`^\\[worker ${worker.id} error\\].*spawn.*ENOENT`),
  );
});

test('a detached startup report stays queued once when the parent cannot start', async (t) => {
  const h = home(t);
  h.fake();
  withEnv(t, h.env);
  const cwd = join(h.env.HOME, 'removed');
  mkdirSync(cwd);
  const parent = createSession({ cwd, model: 'faux/faux-1' });
  const worker = createSession({ cwd: h.env.HOME, model: 'faux/missing' }, parent);
  rmSync(cwd, { recursive: true });
  writeFileSync(h.path(worker.id, 'inbox/00-direct'), JSON.stringify({ text: 'older direct' }));

  const request = await send(worker.id, 'delegated', parent.id);
  assert.ok(request);
  await until(() => h.json(worker.id, 'status').state === 'error' && h.unlocked(worker.id));
  assert.deepEqual(h.pending(worker.id), ['00-direct', request].sort());
  const parentPending = h.pending(parent.id);
  assert.equal(parentPending.length, 1);
  const report = JSON.parse(readFileSync(h.path(parent.id, `inbox/${parentPending[0]}`), 'utf8'));
  assert.match(report.text, new RegExp(`^\\[worker ${worker.id} error\\].*Unknown model`));
  assert.equal(h.unlocked(worker.id), true);
  assert.equal(h.unlocked(parent.id), true);
});

test('invalid retry settings fail before input is committed', async (t) => {
  const s = session(t);
  s.settings({ retry: { maxRetries: -1 } });
  const first = s.send('original');
  await until(() => s.status().state === 'error' && s.unlocked(s.id));
  assert.deepEqual(s.status(), {
    state: 'error',
    message: 'Invalid settings: retry.maxRetries must be a non-negative integer',
  });
  assert.deepEqual(s.pending(), [first]);
  assert.deepEqual(s.messages(), []);

  s.settings({ retry: { maxRetries: 0 } });
  const next = s.send('wake');
  await s.idle();
  assert.deepEqual(s.pending(), []);
  assert.deepEqual(
    s
      .messages()
      .filter((message) => message.role === 'user')
      .map((message) => message.requestId),
    [first, next],
  );
  assert.deepEqual(
    s.messages().map((message) => message.role),
    ['user', 'user', 'assistant'],
  );
  assert.deepEqual(s.messages().map(firstText), ['original', 'wake', 'wake']);
});

test('malformed settings leave non-combo input pending until the next send', async (t) => {
  const s = session(t);
  const path = join(s.env.XDG_CONFIG_HOME, 'slopq', 'settings.json');
  writeFileSync(path, '{"secret":"private"');
  const first = s.send('original');
  await until(() => s.unlocked(s.id));
  assert.deepEqual(s.status(), { state: 'error', message: `Invalid JSON in settings ${path}` });
  assert.deepEqual(s.pending(), [first]);
  assert.deepEqual(s.messages(), []);

  writeFileSync(path, '{"combos":{"unused":false}}');
  const next = s.send('wake');
  await s.idle();
  const messages = s.messages();
  assert.deepEqual(
    messages.filter((m) => m.role === 'user').map((m) => m.requestId),
    [first, next],
  );
  assert.deepEqual(
    messages.map((message) => message.role),
    ['user', 'user', 'assistant'],
  );
  assert.deepEqual(messages.map(firstText), ['original', 'wake', 'wake']);
});
