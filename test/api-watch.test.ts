import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createSlopq, type Slopq } from '../packages/cli/src/api.ts';
import type { TranscriptUpdate } from '../packages/cli/src/session.ts';
import { createSession, loadSession, type SessionMessage } from '../packages/cli/src/session.ts';
import { holdDirLock, holdRunnerLock, localHome, until, wrapFlock } from './support/home.ts';
import {
  assistant,
  assistantUsage,
  call,
  end,
  lines,
  result,
  start,
} from './support/transcript-fixture.ts';

function watcher(t: TestContext, scope: Slopq, id: string, signal?: AbortSignal) {
  const updates: TranscriptUpdate[] = [];
  const controller = new AbortController();
  const iterator = scope.transcript(id, {
    watch: true,
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
  });
  let failure: unknown;
  let done = false;
  const finished = (async () => {
    try {
      for await (const update of iterator) updates.push(update);
    } catch (error) {
      failure = error;
    } finally {
      done = true;
    }
  })();
  t.after(async () => {
    controller.abort();
    await finished;
  });
  return {
    updates,
    settled: () => done,
    events: () => updates.flatMap((update) => (update.type === 'event' ? [update.event] : [])),
    messages: () =>
      updates.flatMap((update) => (update.type === 'message' ? [update.message] : [])),
    states: () => updates.flatMap((update) => (update.type === 'state' ? [update.state] : [])),
    queued: () => updates.flatMap((update) => (update.type === 'queued' ? [update.prompts] : [])),
    live: () => updates.flatMap((update) => (update.type === 'live' ? [update.blocks] : [])),
    async stop() {
      controller.abort();
      await finished;
      if (failure) throw failure;
      return updates;
    },
  };
}

function openWatch(t: TestContext, scope: Slopq, id: string, controller = new AbortController()) {
  const iterator = scope.transcript(id, { watch: true, signal: controller.signal });
  t.after(async () => {
    controller.abort();
    await bounded(iterator.return(), 'close watch').catch(() => {});
  });
  return iterator;
}

function mockWatch(t: TestContext, impl: () => unknown) {
  const real = fs.watch;
  fs.watch = impl as unknown as typeof fs.watch;
  syncBuiltinESMExports();
  t.after(() => {
    fs.watch = real;
    syncBuiltinESMExports();
  });
}

function countStatSync(t: TestContext, target: string) {
  const real = fs.statSync;
  const call = real.bind(fs) as (path: unknown, ...args: unknown[]) => unknown;
  const counter = { count: 0 };
  fs.statSync = ((path: unknown, ...args: unknown[]) => {
    if (path === target) counter.count++;
    return call(path, ...args);
  }) as unknown as typeof fs.statSync;
  syncBuiltinESMExports();
  t.after(() => {
    fs.statSync = real;
    syncBuiltinESMExports();
  });
  return counter;
}

function messagesOf(updates: TranscriptUpdate[]): SessionMessage[] {
  return updates.flatMap((update) => (update.type === 'message' ? [update.message] : []));
}

function textOf(message: SessionMessage) {
  const [block] = message.content;
  return block && typeof block !== 'string' && block.type === 'text' ? block.text : undefined;
}

function bounded<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
    function settle(action: () => void) {
      clearTimeout(timer);
      action();
    }
    promise.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    );
  });
}

function boundedReal<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> {
  const controller = new AbortController();
  return Promise.race([
    promise,
    sleep(ms, undefined, { signal: controller.signal }).then(() => {
      throw new Error(`Timed out: ${label}`);
    }),
  ]).finally(() => controller.abort());
}

async function realUntil(check: () => boolean, timeout = 5000) {
  const deadline = performance.now() + timeout;
  while (!check()) {
    if (performance.now() >= deadline) assert.fail(`Timed out: ${check}`);
    await sleep(15);
  }
}

function openFdsUnder(dir: string) {
  const root = realpathSync(dir);
  return readdirSync('/proc/self/fd').flatMap((fd) => {
    try {
      const target = readlinkSync(join('/proc/self/fd', fd));
      return target === root || target.startsWith(`${root}/`) ? [target] : [];
    } catch {
      return [];
    }
  });
}

function holdStateRead(
  h: ReturnType<typeof localHome>,
  basePath: string | undefined,
  dir: string,
  name: string,
) {
  const release = join(h.env.HOME, `${name}-release`);
  const done = join(h.env.HOME, `${name}-done`);
  const pidFile = join(h.env.HOME, `${name}-pid`);
  const wrapper = join(h.env.HOME, `${name}-flock`);
  const real = execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim();
  mkdirSync(wrapper);
  writeFileSync(
    join(wrapper, 'flock'),
    `#!/bin/sh
if test "$1" = "-n" && test "$(readlink /proc/self/fd/3)" = ${JSON.stringify(dir)}; then
  echo $$ > ${JSON.stringify(pidFile)}
  while ! test -e ${JSON.stringify(release)}; do sleep 0.01; done
  ${JSON.stringify(real)} "$@"
  status=$?
  : > ${JSON.stringify(done)}
  exit $status
fi
exec ${JSON.stringify(real)} "$@"
`,
    { mode: 0o755 },
  );
  h.env.PATH = `${wrapper}:${basePath}`;
  return async () => {
    writeFileSync(release, '');
    await until(() => existsSync(done), 2000);
    await until(() => !existsSync(`/proc/${readFileSync(pidFile, 'utf8').trim()}`), 2000);
    await sleep(0);
  };
}

function probeLockReads(h: ReturnType<typeof localHome>, lockPath: string, name: string) {
  const real = execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim();
  const bin = join(h.env.HOME, `${name}-bin`);
  mkdirSync(bin);
  const started = join(h.env.HOME, `${name}-started`);
  const nextStarted = join(h.env.HOME, `${name}-next-started`);
  const release = join(h.env.HOME, `${name}-release`);
  const checked = join(h.env.HOME, `${name}-checked`);
  const resume = join(h.env.HOME, `${name}-resume`);
  const done = join(h.env.HOME, `${name}-done`);
  writeFileSync(
    join(bin, 'flock'),
    `#!/bin/sh
if test "$1" = "-n" && test "$(readlink /proc/self/fd/3)" = ${JSON.stringify(lockPath)}; then
  if test -e ${JSON.stringify(started)}; then
    : > ${JSON.stringify(nextStarted)}
  else
    : > ${JSON.stringify(started)}
  fi
  while ! test -e ${JSON.stringify(release)}; do sleep 0.01; done
  ${JSON.stringify(real)} "$@"
  status=$?
  if test "$status" = 0; then ${JSON.stringify(real)} -u 3; fi
  : > ${JSON.stringify(checked)}
  while ! test -e ${JSON.stringify(resume)}; do sleep 0.01; done
  : > ${JSON.stringify(done)}
  exit $status
fi
exec ${JSON.stringify(real)} "$@"
`,
    { mode: 0o755 },
  );
  h.env.PATH = `${bin}:${h.env.PATH}`;
  return { started, nextStarted, release, checked, resume, done };
}

test('transcript without watch yields one complete idle pass then state and ends', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  const history = h.path(session.id, 'messages.jsonl');
  const user = {
    role: 'user' as const,
    requestId: 'req-1',
    content: [{ type: 'text' as const, text: 'hello' }],
    timestamp: 1,
  };
  const answer = assistantUsage(2, { output: 3 });
  writeFileSync(
    events,
    lines({ type: 'user', requestId: 'req-1', text: 'hello' }, { type: 'text_delta', delta: 'hi' }),
  );
  writeFileSync(history, lines(user, answer));
  const updates = await Array.fromAsync(createSlopq().transcript(session.id));
  assert.deepEqual(
    updates.map((update) => update.type),
    ['event', 'event', 'message', 'message', 'state'],
  );
  assert.deepEqual(messagesOf(updates), [user, answer]);
  assert.deepEqual(
    updates.flatMap((update) => (update.type === 'event' ? [update.event.type] : [])),
    ['user', 'text_delta'],
  );
  assert.deepEqual(
    updates.filter((update) => update.type === 'state'),
    [{ type: 'state', state: 'idle' }],
  );
});

test('transcript without watch waits for a held session lock before yielding state', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const release = holdDirLock(t, h.path(session.id));
  writeFileSync(
    h.path(session.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const updatesPromise = Array.fromAsync(createSlopq().transcript(session.id));
  let settled = false;
  void updatesPromise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await sleep(150);
  assert.equal(settled, false);
  release();
  const updates = await Promise.race([
    updatesPromise,
    sleep(1000).then(() => assert.fail('transcript did not finish after lock release')),
  ]);
  assert.deepEqual(updates, [{ type: 'state', state: 'killed' }]);
});

test('transcript without watch yields queued prompts and live text before one state', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const dir = h.path(session.id);
  holdRunnerLock(t, join(dir, 'lock'));
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  writeFileSync(
    join(dir, 'live.json'),
    JSON.stringify({ runId: 'held', blocks: [{ id: 'm1:0', text: 'answer so far' }] }),
  );
  writeFileSync(join(dir, 'inbox/1-queued'), JSON.stringify({ text: 'queued prompt' }));
  writeFileSync(join(dir, 'events.jsonl'), lines({ type: 'text_delta', delta: 'hi' }));
  const updates = await Array.fromAsync(createSlopq().transcript(session.id));
  assert.deepEqual(
    updates.map((update) => update.type),
    ['event', 'queued', 'live', 'state'],
  );
  assert.deepEqual(updates[1], {
    type: 'queued',
    prompts: [{ id: '1-queued', text: 'queued prompt' }],
  });
  assert.deepEqual(updates[2], {
    type: 'live',
    blocks: [{ id: 'm1:0', text: 'answer so far' }],
  });
  assert.deepEqual(updates[3], { type: 'state', state: 'running' });
});

test('transcript without watch restarts a pass interrupted by clear and yields one state', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  const history = h.path(session.id, 'messages.jsonl');
  const old = {
    role: 'user' as const,
    content: [{ type: 'text' as const, text: 'old' }],
    timestamp: 1,
  };
  const fresh = {
    role: 'user' as const,
    requestId: 'req-new',
    content: [{ type: 'text' as const, text: 'new' }],
    timestamp: 2,
  };
  writeFileSync(events, lines({ type: 'user', requestId: 'old', text: 'old' }));
  writeFileSync(history, lines(old));
  const iterator = createSlopq().transcript(session.id);
  const first = await iterator.next();
  assert.ok(!first.done);
  assert.equal(first.value.type, 'event');
  await createSlopq().clear(session.id);
  writeFileSync(history, lines(fresh));
  const updates: TranscriptUpdate[] = [first.value];
  for await (const update of iterator) updates.push(update);
  const clearIndex = updates.findIndex(
    (update) => update.type === 'event' && update.event.type === 'clear',
  );
  assert.ok(clearIndex > 0);
  assert.deepEqual(messagesOf(updates.slice(clearIndex + 1)).map(textOf), ['new']);
  assert.deepEqual(
    updates.filter((update) => update.type === 'state'),
    [{ type: 'state', state: 'idle' }],
  );
  assert.equal(updates.at(-1)?.type, 'state');
});

test('watch replays events and messages then follows live, yielding state only on change', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  const history = h.path(session.id, 'messages.jsonl');
  const user = {
    role: 'user' as const,
    requestId: 'req-1',
    content: [{ type: 'text' as const, text: 'hello' }],
    timestamp: 1,
  };
  const answer = assistantUsage(2, { output: 3 });
  writeFileSync(
    events,
    lines(
      { type: 'user', requestId: 'req-1', text: 'hello' },
      { type: 'text_delta', delta: 'hi' },
      { type: 'assistant_end', stopReason: 'stop' },
    ),
  );
  writeFileSync(history, lines(user, answer));
  const w = watcher(t, createSlopq(), session.id);
  await until(
    () => w.events().length === 3 && w.messages().length === 2 && w.states().length === 1,
  );
  assert.deepEqual(w.states(), ['idle']);
  assert.deepEqual(w.messages(), [user, answer]);
  assert.deepEqual(
    w.events().map((event) => event.type),
    ['user', 'text_delta', 'assistant_end'],
  );

  appendFileSync(events, lines({ type: 'text_delta', delta: ' more' }));
  appendFileSync(history, lines(assistantUsage(3)));
  await until(() => w.events().length === 4 && w.messages().length === 3);

  writeFileSync(
    h.path(session.id, 'status.json'),
    JSON.stringify({ state: 'error', message: 'boom' }),
  );
  await until(() => w.states().length === 2);
  writeFileSync(
    h.path(session.id, 'status.json'),
    JSON.stringify({ state: 'error', message: 'still boom' }),
  );
  await sleep(150);
  assert.deepEqual(w.states(), ['idle', 'error']);
  await w.stop();
});

test('watch retries a partly written last record instead of skipping it', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  const record = `${JSON.stringify({ type: 'text_delta', delta: 'later' })}\n`;
  writeFileSync(events, record.slice(0, 12));
  const w = watcher(t, createSlopq(), session.id);
  await until(() => w.states().length === 1);
  await sleep(120);
  assert.deepEqual(w.events(), []);
  appendFileSync(events, record.slice(12));
  await until(() => w.events().length === 1);
  assert.equal(w.events()[0]?.type, 'text_delta');
  assert.equal((w.events()[0] as { delta?: string }).delta, 'later');
  await w.stop();
});

test('watch inlines images like messages and keeps going when an image file is missing', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';
  const imageName = `${createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex')}.png`;
  const imageDir = join(h.env.XDG_STATE_HOME, 'slopq/images');
  mkdirSync(imageDir, { recursive: true });
  writeFileSync(join(imageDir, imageName), Buffer.from(png, 'base64'));
  const missing = `${'b'.repeat(64)}.png`;
  const stored = [
    {
      role: 'user',
      requestId: 'req-1',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', data: null, mimeType: 'image/png', file: imageName },
      ],
      timestamp: 1,
    },
    {
      role: 'user',
      requestId: 'req-2',
      content: [{ type: 'image', data: null, mimeType: 'image/png', file: missing }],
      timestamp: 2,
    },
  ];
  writeFileSync(
    h.path(session.id, 'messages.jsonl'),
    stored.map((message) => `${JSON.stringify(message)}\n`).join(''),
  );
  const scope = createSlopq();
  const w = watcher(t, scope, session.id);
  await until(() => w.messages().length === 2);
  assert.deepEqual(w.messages(), await Array.fromAsync(scope.messages(session.id)));
  const [first, second] = w.messages();
  assert.ok(first?.role === 'user');
  assert.deepEqual(first.content, [
    { type: 'text', text: 'look' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
  assert.ok(second?.role === 'user');
  assert.deepEqual(second.content, [{ type: 'text', text: '[image no longer available]' }]);

  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'text_delta', delta: 'live' }));
  await until(() => w.events().length === 1);
  assert.equal(w.events()[0]?.type, 'text_delta');
  await w.stop();
});

test('watch yields a tool end event before its committed result and keeps parallel tools in log order', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  const history = h.path(session.id, 'messages.jsonl');
  const callA = call('a', { value: 1 });
  const callB = call('b', { value: 2 });
  writeFileSync(events, lines(start('a'), start('b'), end('b'), end('a')));
  writeFileSync(
    history,
    lines(assistant(callA, callB), result('b', 'second', 10), result('a', 'first', 20)),
  );
  const w = watcher(t, createSlopq(), session.id);
  await until(() => w.events().length === 4 && w.messages().length === 3);
  assert.deepEqual(
    w
      .events()
      .map((event) => ('toolCallId' in event ? `${event.type}:${event.toolCallId}` : event.type)),
    [
      'tool_execution_start:a',
      'tool_execution_start:b',
      'tool_execution_end:b',
      'tool_execution_end:a',
    ],
  );
  assert.deepEqual(
    w
      .messages()
      .map((message) => (message.role === 'toolResult' ? message.toolCallId : message.role)),
    ['assistant', 'b', 'a'],
  );

  appendFileSync(events, lines(end('c')));
  appendFileSync(history, lines(result('c', 'third')));
  await until(() => w.events().length === 5 && w.messages().length === 4);
  const endIndex = w.updates.findIndex(
    (update) =>
      update.type === 'event' &&
      update.event.type === 'tool_execution_end' &&
      update.event.toolCallId === 'c',
  );
  const resultIndex = w.updates.findIndex(
    (update) =>
      update.type === 'message' &&
      update.message.role === 'toolResult' &&
      update.message.toolCallId === 'c',
  );
  assert.ok(endIndex >= 0 && resultIndex >= 0 && endIndex < resultIndex);
  await w.stop();
});

test('watch drops pre-clear messages and restarts after a clear during a read', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  const history = h.path(session.id, 'messages.jsonl');
  const old = Array.from({ length: 3000 }, (_, index) => ({
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text: `old-${index}-${'x'.repeat(80)}` }],
    timestamp: index,
  }));
  writeFileSync(history, lines(...old));
  writeFileSync(events, lines({ type: 'user', requestId: 'old', text: 'old' }));

  const iterator = openWatch(t, createSlopq(), session.id);
  const collected: TranscriptUpdate[] = [];
  while (!collected.some((update) => update.type === 'message')) {
    const next = await bounded(iterator.next(), 'replay first message');
    assert.ok(!next.done);
    collected.push(next.value);
  }
  // Clear while the message read is paused at its first record.
  const fresh = {
    role: 'user' as const,
    requestId: 'new',
    content: [{ type: 'text' as const, text: 'new' }],
    timestamp: 99,
  };
  const after = {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text: 'after-clear' }],
    timestamp: 100,
  };
  writeFileSync(history, lines(fresh));
  appendFileSync(events, lines({ type: 'clear' }, { type: 'user', requestId: 'new', text: 'new' }));
  appendFileSync(history, lines(after));

  const deadline = Date.now() + 5000;
  while (
    !messagesOf(collected).some((message) => textOf(message) === 'after-clear') ||
    !collected.some((update) => update.type === 'state')
  ) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for messages after clear');
    const next = await bounded(iterator.next(), 'state after clear');
    assert.ok(!next.done);
    collected.push(next.value);
  }
  await iterator.return();

  const clearIndex = collected.findIndex(
    (update) => update.type === 'event' && update.event.type === 'clear',
  );
  assert.ok(clearIndex >= 0);
  const before = messagesOf(collected.slice(0, clearIndex)).map(textOf);
  assert.ok(before.length > 0);
  assert.ok(before.every((text) => text?.startsWith('old-')));
  const afterClear = collected.slice(clearIndex + 1);
  assert.deepEqual(
    messagesOf(afterClear).map((message) => textOf(message)),
    ['new', 'after-clear'],
  );
  const stateIndex = afterClear.findIndex((update) => update.type === 'state');
  const lastMessageIndex = afterClear.findLastIndex((update) => update.type === 'message');
  assert.ok(stateIndex > lastMessageIndex, 'first state arrived before messages after clear');

  // A clear after the first pass's event but before its empty message log is read.
  const empty = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const emptyEvents = h.path(empty.id, 'events.jsonl');
  const emptyHistory = h.path(empty.id, 'messages.jsonl');
  writeFileSync(emptyHistory, lines(...old));
  writeFileSync(emptyEvents, lines({ type: 'user', requestId: 'old', text: 'old' }));
  const firstPass = openWatch(t, createSlopq(), empty.id);
  const firstUpdate = await bounded(firstPass.next(), 'clear after first update');
  assert.ok(!firstUpdate.done);
  assert.equal(firstUpdate.value.type, 'event');
  writeFileSync(emptyHistory, '');
  appendFileSync(emptyEvents, lines({ type: 'clear' }));
  const afterFirst: TranscriptUpdate[] = [firstUpdate.value];
  while (
    !afterFirst.some((update) => update.type === 'state') ||
    !afterFirst.some((update) => update.type === 'event' && update.event.type === 'clear')
  ) {
    const next = await bounded(firstPass.next(), 'clear after first pass');
    assert.ok(!next.done);
    afterFirst.push(next.value);
  }
  await firstPass.return();
  const clearAt = afterFirst.findIndex(
    (update) => update.type === 'event' && update.event.type === 'clear',
  );
  const stateAt = afterFirst.findIndex((update) => update.type === 'state');
  assert.ok(clearAt >= 0 && stateAt > clearAt, 'state arrived before clear after the first pass');
});

test('watch forgets a state read started before a run_start', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const dir = h.path(session.id);
  const events = join(dir, 'events.jsonl');
  const lockPath = join(dir, 'lock');
  writeFileSync(lockPath, '');
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'old-run', pid: process.pid }),
  );
  const probe = probeLockReads(h, lockPath, 'run-start');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const iterator = openWatch(t, createSlopq(), session.id);
  const pending = boundedReal(iterator.next(), 'updates after run_start');
  await realUntil(() => existsSync(probe.started), 5000);
  const runId = 'new-run';
  appendFileSync(events, lines({ type: 'run_start', runId }, { type: 'text_start', id: 'new:0' }));
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({ state: 'running', runId, pid: process.pid }),
  );
  writeFileSync(
    join(dir, 'live.json'),
    JSON.stringify({ runId, blocks: [{ id: 'new:0', text: 'new live' }] }),
  );
  t.mock.timers.tick(50);
  const first = await pending;
  assert.ok(!first.done);
  assert.equal(first.value.type, 'event');
  assert.equal(first.value.event.type, 'run_start');
  writeFileSync(probe.release, '');
  await realUntil(() => existsSync(probe.checked), 5000);
  holdRunnerLock(t, lockPath);
  writeFileSync(probe.resume, '');
  await realUntil(() => existsSync(probe.done), 5000);
  await sleep(10);
  const collected: TranscriptUpdate[] = [first.value];
  while (
    !collected.some((update) => update.type === 'state') ||
    !collected.some((update) => update.type === 'live' && update.blocks.length > 0)
  ) {
    const next = await boundedReal(iterator.next(), 'updates after run_start');
    assert.ok(!next.done);
    collected.push(next.value);
  }
  await boundedReal(iterator.return(), 'close watch after run_start');
  const runStartIndex = collected.findIndex(
    (update) => update.type === 'event' && update.event.type === 'run_start',
  );
  assert.ok(runStartIndex >= 0);
  assert.deepEqual(
    collected.slice(runStartIndex + 1).filter((update) => update.type === 'state'),
    [{ type: 'state', state: 'running' }],
  );
  assert.ok(existsSync(probe.nextStarted), 'new state read did not start immediately');
});

test('watch forgets a state read started before a clear', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const dir = h.path(session.id);
  const events = join(dir, 'events.jsonl');
  const lockPath = join(dir, 'lock');
  writeFileSync(lockPath, '');
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'error', message: 'old' }));
  writeFileSync(events, lines({ type: 'user', requestId: 'old', text: 'old' }));
  const probe = probeLockReads(h, lockPath, 'clear');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const iterator = openWatch(t, createSlopq(), session.id);
  const first = await boundedReal(iterator.next(), 'first pre-clear event');
  assert.ok(!first.done);
  assert.equal(first.value.type, 'event');
  const beforeClear = await boundedReal(iterator.next(), 'first pre-clear state');
  assert.ok(!beforeClear.done);
  assert.deepEqual(beforeClear.value, { type: 'state', state: 'error' });

  // Start a state read of the old running session and hold it at its runner lock probe.
  const clearPending = boundedReal(iterator.next(), 'updates after clear');
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'old-run', pid: process.pid }),
  );
  t.mock.timers.tick(500);
  await realUntil(() => existsSync(probe.started), 5000);

  const runId = 'new-run';
  appendFileSync(events, lines({ type: 'clear' }));
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({ state: 'running', runId, pid: process.pid }),
  );
  writeFileSync(
    join(dir, 'live.json'),
    JSON.stringify({ runId, blocks: [{ id: 'new:0', text: 'new live' }] }),
  );
  t.mock.timers.tick(50);
  const clearUpdate = await clearPending;
  assert.ok(!clearUpdate.done);
  assert.equal(clearUpdate.value.type, 'event');
  assert.equal(clearUpdate.value.event.type, 'clear');

  writeFileSync(probe.release, '');
  await realUntil(() => existsSync(probe.checked), 5000);
  holdRunnerLock(t, lockPath);
  writeFileSync(probe.resume, '');
  await realUntil(() => existsSync(probe.done), 5000);
  await sleep(10);

  const collected: TranscriptUpdate[] = [first.value, beforeClear.value, clearUpdate.value];
  const clearIndex = 2;
  while (
    !collected.slice(clearIndex + 1).some((update) => update.type === 'state') ||
    !collected.some((update) => update.type === 'live' && update.blocks.length > 0)
  ) {
    const next = await boundedReal(iterator.next(), 'updates after clear');
    assert.ok(!next.done);
    collected.push(next.value);
  }
  await boundedReal(iterator.return(), 'close watch after clear');
  const afterClear = collected.slice(clearIndex + 1);
  assert.deepEqual(
    afterClear.filter((update) => update.type === 'state'),
    [{ type: 'state', state: 'running' }],
  );
  assert.ok(existsSync(probe.nextStarted), 'new state read did not start immediately');
});

test('watch yields queued prompts only when the uncommitted list changes', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  const history = h.path(session.id, 'messages.jsonl');
  function request(name: string, text: string) {
    writeFileSync(h.path(session.id, `inbox/${name}`), JSON.stringify({ text }));
  }
  function commit(requestId: string, text: string) {
    appendFileSync(
      history,
      lines({
        role: 'user',
        requestId,
        content: [{ type: 'text', text }],
        timestamp: 1,
      }),
    );
  }
  const w = watcher(t, createSlopq(), session.id);
  await until(() => w.states().length === 1);
  request('1-first', 'first prompt');
  request('2-second', 'second prompt');
  const first = { id: '1-first', text: 'first prompt' };
  const second = { id: '2-second', text: 'second prompt' };
  const third = { id: '3-third', text: 'third' };
  await until(() => w.queued().length === 1);
  assert.deepEqual(w.queued(), [[first, second]]);

  // A committed message hides its inbox entry even before the runner unlinks it.
  commit(first.id, first.text);
  await until(() => w.queued().length === 2);
  assert.deepEqual(w.queued()[1], [second]);
  rmSync(h.path(session.id, 'inbox/1-first'));
  await sleep(120);
  assert.deepEqual(w.queued(), [[first, second], [second]]);

  request(third.id, third.text);
  await until(() => w.queued().length === 3);
  assert.deepEqual(w.queued()[2], [second, third]);
  commit(third.id, third.text);
  await until(() => w.queued().length === 4);
  assert.deepEqual(w.queued()[3], [second]);

  writeFileSync(history, '');
  appendFileSync(events, lines({ type: 'clear' }));
  await until(() => w.queued().length === 5);
  assert.deepEqual(w.queued()[4], [second, third]);
  rmSync(h.path(session.id, 'inbox/2-second'));
  rmSync(h.path(session.id, 'inbox/3-third'));
  await until(() => w.queued().length === 6);
  assert.deepEqual(w.queued()[5], []);
  await w.stop();
});

test('watch yields live blocks when they change and empties them when the run ends', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  holdRunnerLock(t, h.path(session.id, 'lock'));
  const status = { state: 'running', runId: 'held', pid: process.pid };
  writeFileSync(h.path(session.id, 'status.json'), JSON.stringify(status));
  function live(blocks: { id: string; text: string }[]) {
    return JSON.stringify({ runId: 'held', blocks });
  }
  writeFileSync(h.path(session.id, 'live.json'), live([{ id: 'm1:0', text: 'thinking about it' }]));
  const w = watcher(t, createSlopq(), session.id);
  await until(() => w.live().length === 1);
  assert.deepEqual(w.live(), [[{ id: 'm1:0', text: 'thinking about it' }]]);
  writeFileSync(
    h.path(session.id, 'live.json'),
    live([
      { id: 'm1:0', text: 'thinking about it' },
      { id: 'm1:1', text: 'answer so far' },
    ]),
  );
  await until(() => w.live().length === 2);
  assert.deepEqual(w.live()[1], [
    { id: 'm1:0', text: 'thinking about it' },
    { id: 'm1:1', text: 'answer so far' },
  ]);
  rmSync(h.path(session.id, 'live.json'));
  await until(() => w.live().length === 3);
  assert.deepEqual(w.live()[2], []);
  writeFileSync(h.path(session.id, 'status.json'), JSON.stringify({ state: 'idle' }));
  await sleep(120);
  assert.deepEqual(
    w.live().map((blocks) => blocks.length),
    [1, 2, 0],
  );
  await w.stop();
});

test('watch ends normally on abort and on session deletion, like events({ watch: true })', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  writeFileSync(events, lines({ type: 'text_delta', delta: 'first' }));
  const scope = createSlopq();
  const controller = new AbortController();
  const aborted = watcher(t, scope, session.id, controller.signal);
  await until(() => aborted.events().length === 1);
  controller.abort();
  await until(() => aborted.settled());
  await aborted.stop();

  assert.deepEqual(
    await scope.transcript(session.id, { watch: true, signal: AbortSignal.abort() }).next(),
    {
      done: true,
      value: undefined,
    },
  );

  // Aborting while a batch is paused stops before the next update.
  writeFileSync(
    events,
    lines({ type: 'text_delta', delta: 'first' }, { type: 'text_delta', delta: 'second' }),
  );
  const manual = new AbortController();
  const iterator = openWatch(t, scope, session.id, manual);
  for (;;) {
    const next = await bounded(iterator.next(), 'abort-paused update');
    assert.ok(!next.done);
    if (next.value.type === 'event') break;
  }
  manual.abort();
  assert.deepEqual(await bounded(iterator.next(), 'abort-paused done'), {
    done: true,
    value: undefined,
  });

  writeFileSync(events, lines({ type: 'text_delta', delta: 'first' }));
  const deleted = watcher(t, scope, session.id);
  await until(() => deleted.events().length === 1);
  appendFileSync(events, lines({ type: 'text_delta', delta: 'second' }));
  await until(() => deleted.events().length === 2);
  rmSync(h.path(session.id), { recursive: true, force: true });
  await until(() => deleted.settled());
  await deleted.stop();
  assert.deepEqual(
    deleted.events().map((event) => (event.type === 'text_delta' ? event.delta : event.type)),
    ['first', 'second'],
  );
  assert.ok(!existsSync(h.path(session.id)));
});

test('watch ends normally when a watched file is missing while the directory remains', async (t) => {
  const h = localHome(t);
  const scope = createSlopq();
  for (const name of ['events.jsonl', 'messages.jsonl', 'status.json', 'inbox']) {
    const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
    const w = watcher(t, scope, session.id);
    await until(() => w.states().length === 1);
    rmSync(h.path(session.id, name), { recursive: true, force: true });
    await until(() => w.settled(), 3000);
    assert.ok(existsSync(h.path(session.id)), name);
    await w.stop();
  }
});

test('breaking out of watch early closes its readers', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  writeFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'text_delta', delta: 'x' }));
  writeFileSync(h.path(session.id, 'messages.jsonl'), lines(assistantUsage(1), assistantUsage(2)));
  const iterator = openWatch(t, createSlopq(), session.id);
  for (;;) {
    const next = await bounded(iterator.next(), 'early break message');
    assert.ok(!next.done);
    if (next.value.type === 'message') break;
  }
  await bounded(iterator.return(), 'early break return');
  assert.deepEqual(openFdsUnder(h.path(session.id)), []);
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
});

test('aborting while paused at a message ignores unreadable later images', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const imageName = `${'c'.repeat(64)}.png`;
  mkdirSync(join(h.env.XDG_STATE_HOME, 'slopq/images', imageName), { recursive: true });
  writeFileSync(
    h.path(session.id, 'messages.jsonl'),
    [
      {
        role: 'user',
        requestId: 'req-1',
        content: [{ type: 'text', text: 'first' }],
        timestamp: 1,
      },
      {
        role: 'user',
        requestId: 'req-2',
        content: [{ type: 'image', data: null, mimeType: 'image/png', file: imageName }],
        timestamp: 2,
      },
    ]
      .map((message) => `${JSON.stringify(message)}\n`)
      .join(''),
  );
  const controller = new AbortController();
  const iterator = openWatch(t, createSlopq(), session.id, controller);
  for (;;) {
    const next = await bounded(iterator.next(), 'first message');
    assert.ok(!next.done);
    if (next.value.type === 'message') break;
  }
  controller.abort();
  assert.deepEqual(await bounded(iterator.next(), 'done after abort'), {
    done: true,
    value: undefined,
  });
});

test('watch follows a direct worker and rejects other sessions', async (t) => {
  const h = localHome(t);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const child = await createSession({}, loadSession(parent.id));
  const bound = createSlopq(loadSession(parent.id));
  const allowed = openWatch(t, bound, child.id);
  const first = await bounded(allowed.next(), 'scoped child update');
  assert.ok(!first.done);
  await bounded(allowed.return(), 'scoped child return');

  await assert.rejects(
    bounded(bound.transcript(parent.id, { watch: true }).next(), 'parent scope'),
    /Not a worker of this session/,
  );
});

test('a slow nonblocking state read does not delay events or spin polling', async (t) => {
  const h = localHome(t);
  const unhandled: unknown[] = [];
  function onUnhandled(reason: unknown) {
    unhandled.push(reason);
  }
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const events = h.path(session.id, 'events.jsonl');
  writeFileSync(
    h.path(session.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const started = join(h.env.HOME, 'slow-state-started');
  wrapFlock(
    h,
    'slow-state',
    `if test "$1" = "-n" && test "$(readlink /proc/self/fd/3)" = ${JSON.stringify(h.path(session.id))}; then : > ${JSON.stringify(started)}; exec sleep 5; fi`,
  );
  const stats = countStatSync(t, events);
  const w = watcher(t, createSlopq(), session.id);
  await until(() => existsSync(started));
  appendFileSync(events, lines({ type: 'text_delta', delta: 'prompt' }));
  await until(() => w.events().length === 1, 2000);
  assert.equal(w.events()[0]?.type, 'text_delta');
  const passes = stats.count;
  await sleep(1100);
  assert.ok(stats.count - passes <= 1, `watch ran ${stats.count - passes} extra passes`);
  const stopStarted = Date.now();
  await w.stop();
  assert.ok(Date.now() - stopStarted < 1000, 'watch stop waited for the slow state child');
  await sleep(10);
  assert.deepEqual(unhandled, []);
  assert.deepEqual(openFdsUnder(h.path(session.id)), []);
});

test('watch falls back to polling when watchers cannot be created', async (t) => {
  const h = localHome(t);
  let attempts = 0;
  mockWatch(t, () => {
    attempts++;
    throw Object.assign(new Error('inotify limit'), { code: 'ENOSPC' });
  });
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const w = watcher(t, createSlopq(), session.id);
  await until(() => w.states().length === 1);
  assert.equal(attempts, 1);
  appendFileSync(
    h.path(session.id, 'events.jsonl'),
    lines({ type: 'text_delta', delta: 'polled' }),
  );
  await until(() => w.events().length === 1, 2000);
  assert.equal((w.events()[0] as { delta?: string }).delta, 'polled');
  await w.stop();
});

test('watch falls back to polling after a watcher errors', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const failures: (() => void)[] = [];
  let closed = 0;
  mockWatch(t, () => {
    const fake = {
      on: (event: string, callback: () => void) => {
        if (event === 'error') failures.push(callback);
        return fake;
      },
      close: () => {
        closed++;
      },
    };
    return fake;
  });
  const w = watcher(t, createSlopq(), session.id);
  await until(() => w.states().length === 1);
  assert.equal(failures.length, 2);
  failures[0]!();
  assert.equal(closed, 2);
  appendFileSync(
    h.path(session.id, 'events.jsonl'),
    lines({ type: 'text_delta', delta: 'after error' }),
  );
  await until(() => w.events().length === 1, 2000);
  assert.equal((w.events()[0] as { delta?: string }).delta, 'after error');
  await w.stop();
});

test('watch wakes on its timer and aborting while paused at a yield closes file watchers', async (t) => {
  const h = localHome(t);
  let created = 0;
  let closed = 0;
  mockWatch(t, () => {
    created++;
    const fake = {
      on: () => fake,
      close: () => {
        closed++;
      },
    };
    return fake;
  });
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const controller = new AbortController();
  const iterator = openWatch(t, createSlopq(), session.id, controller);
  const first = await bounded(iterator.next(), 'first update');
  assert.ok(!first.done);
  assert.equal(created, 2);
  assert.equal(closed, 0);
  const pending = bounded(iterator.next(), 'timer update');
  appendFileSync(h.path(session.id, 'events.jsonl'), lines({ type: 'text_delta', delta: 'timer' }));
  const next = await pending;
  assert.ok(!next.done);
  assert.equal(next.value.type, 'event');
  assert.equal(next.value.event.type, 'text_delta');
  assert.equal((next.value.event as { delta?: string }).delta, 'timer');
  assert.equal(closed, 0);
  controller.abort();
  assert.equal(closed, 2);
  await bounded(iterator.return(), 'close aborted watch');
});

test('watch yields the first state only after replaying a long log', async (t) => {
  const h = localHome(t);
  const basePath = h.env.PATH;
  async function replay(kind: 'events' | 'messages') {
    const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
    const dir = h.path(session.id);
    writeFileSync(
      join(dir, 'status.json'),
      JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
    );
    if (kind === 'events') {
      const events = Array.from({ length: 80 }, (_, i) => ({
        type: 'text_delta',
        delta: `${i === 79 ? 'last ' : `event ${i} `}${'e'.repeat(1000)}`,
      }));
      writeFileSync(
        join(dir, 'events.jsonl'),
        events.map((event) => `${JSON.stringify(event)}\n`).join(''),
      );
    } else {
      const messages = Array.from({ length: 80 }, (_, i) => ({
        role: 'user' as const,
        requestId: `r${i}`,
        content: [
          {
            type: 'text' as const,
            text: `${i === 79 ? 'last ' : `message ${i} `}${'m'.repeat(1000)}`,
          },
        ],
        timestamp: i,
      }));
      writeFileSync(join(dir, 'messages.jsonl'), lines(...messages));
    }
    const release = holdStateRead(h, basePath, dir, kind);
    const iterator = openWatch(t, createSlopq(), session.id);
    let seen = 0;
    while (seen < 80) {
      const next = await bounded(iterator.next(), `replay ${kind}`);
      assert.ok(!next.done);
      const update = next.value;
      assert.notEqual(update.type, 'state', `first state arrived before all ${kind} records`);
      if (update.type === (kind === 'events' ? 'event' : 'message')) seen++;
    }
    const pending = bounded(iterator.next(), `state after ${kind}`);
    await until(() => existsSync(join(h.env.HOME, `${kind}-pid`)), 2000);
    await release();
    const stateUpdate = await pending;
    assert.ok(!stateUpdate.done);
    assert.equal(stateUpdate.value.type, 'state');
    await bounded(iterator.return(), `close ${kind}`);
  }
  await replay('messages');
  await replay('events');
});

test('watch yields the first state only after a queued prompt', async (t) => {
  const h = localHome(t);
  const basePath = h.env.PATH;
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const dir = h.path(session.id);
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const events = Array.from({ length: 80 }, (_, i) => ({
    type: 'text_delta' as const,
    delta: `${i === 79 ? 'last ' : `event ${i} `}${'e'.repeat(1000)}`,
  }));
  writeFileSync(join(dir, 'events.jsonl'), lines(...events));
  writeFileSync(join(dir, 'inbox/1-queued'), JSON.stringify({ text: 'queued prompt' }));
  const release = holdStateRead(h, basePath, dir, 'queued');
  const iterator = openWatch(t, createSlopq(), session.id);
  let seen = 0;
  let queued = false;
  while (seen < 80 || !queued) {
    const next = await bounded(iterator.next(), 'queued replay');
    assert.ok(!next.done);
    const update = next.value;
    assert.notEqual(update.type, 'state', 'state arrived before the queued replay finished');
    if (update.type === 'event') seen++;
    if (update.type === 'queued') {
      assert.deepEqual(update.prompts, [{ id: '1-queued', text: 'queued prompt' }]);
      queued = true;
    }
  }
  const pending = bounded(iterator.next(), 'state after queued replay');
  await until(() => existsSync(join(h.env.HOME, 'queued-pid')), 2000);
  await release();
  const stateUpdate = await pending;
  assert.ok(!stateUpdate.done);
  assert.equal(stateUpdate.value.type, 'state');
  await bounded(iterator.return(), 'close queued replay');
});

test('watch yields the first state on an idle session without waiting for the fallback', async (t) => {
  const h = localHome(t);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = watcher(t, createSlopq(), session.id);
  await until(() => w.states().length === 1, 2000);
  assert.deepEqual(w.states(), ['idle']);
  await w.stop();
});

test('watch notices a worker state change without a file event in the session directory', async (t) => {
  const h = localHome(t);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  const w = watcher(t, createSlopq(), parent.id);
  await until(() => w.states().length === 1);
  assert.deepEqual(w.states(), ['idle']);
  holdRunnerLock(t, h.path(worker.id, 'lock'));
  writeFileSync(
    h.path(worker.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  await until(() => w.states().at(-1) === 'waiting', 3000);
  assert.deepEqual(w.states(), ['idle', 'waiting']);
  await w.stop();
});

test('watch falls back to session status when a worker metadata is unreadable', async (t) => {
  const h = localHome(t);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  writeFileSync(h.path(worker.id, 'meta.json'), '{');
  const w = watcher(t, createSlopq(), parent.id);
  await until(() => w.states().length === 1, 2000);
  assert.deepEqual(w.states(), ['idle']);
  await w.stop();
});

test('watch keeps a known state when a later state read fails', async (t) => {
  const h = localHome(t);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  holdRunnerLock(t, h.path(worker.id, 'lock'));
  writeFileSync(
    h.path(worker.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  const w = watcher(t, createSlopq(), parent.id);
  await until(() => w.states().length === 1, 3000);
  assert.deepEqual(w.states(), ['waiting']);
  writeFileSync(h.path(worker.id, 'meta.json'), '{');
  await sleep(700);
  assert.deepEqual(w.states(), ['waiting']);
  await w.stop();
});
