import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import { firstText, holdRunnerLock, until } from './support/home.ts';
import { session, running, rejects } from './support/runner-helpers.ts';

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
  rejects(s, /busy/, s.id, ['result']);
  assert.match(s.cli(['clear', s.id]).stderr, /busy/);
  const steer = s.send('steer');
  const later = s.send('later');
  await s.wait(`steer-${steer}`);
  await s.wait(`steer-${later}`);
  assert.deepEqual(s.pending(), [steer, later]);
  assert.equal(s.ok(['ls']).split('\t')[2], 'running');
  s.release('tool');
  assert.equal(await waiter, '');
  assert.equal(await s.start('result', s.id), 'later');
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
      ['toolcall_start', 'gate', undefined],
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

test('a new run removes stale cancel files from earlier runs', async (t) => {
  const s = session(t);
  writeFileSync(s.path('cancel-stale'), 'true');
  s.send('next');
  await s.idle();
  assert.equal(existsSync(s.path('cancel-stale')), false);
  assert.deepEqual(
    s.messages().map((message) => message.role),
    ['user', 'assistant'],
  );
});

test('a new run keeps a cancel written for its own run during startup', async (t) => {
  const s = session(t);
  s.preload(`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
const renameSync = fs.renameSync;
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (typeof to !== 'string' || !to.endsWith('/status.json')) return;
  const status = JSON.parse(fs.readFileSync(to, 'utf8'));
  if (status.state === 'running')
    fs.writeFileSync(join(dirname(to), 'cancel-' + status.runId), 'true');
};
syncBuiltinESMExports();`);
  s.hold('tool');
  s.send('tool');
  await until(() => s.events().some((event) => event.type === 'cancel'));
  s.release('tool');
  await s.idle();
});

test('cancel with no later work leaves no usable answer', async (t) => {
  const s = session(t);
  s.hold('tool');
  s.send('tool');
  await s.wait('tool-ready');
  s.ok(['cancel', s.id]);
  await s.wait('aborted');
  s.release('tool');
  delete s.env.NODE_OPTIONS;
  rejects(s, /cancelled/);
});

test('abort clears only the current Pi run; queued and mid-abort requests survive', async (t) => {
  const s = session(t);
  s.hold('tool');
  const first = s.send('tool');
  await s.wait('tool-ready');
  const { runId } = running(s.status());
  const queued = s.send('queued');
  await s.wait(`steer-${queued}`);
  s.ok(['cancel', s.id]);
  await s.wait('aborted');
  const during = s.send('during');
  assert.deepEqual(s.pending(), [queued, during]);
  s.release('tool');
  await s.idle();
  s.ok(['cancel', s.id]);
  writeFileSync(s.path(`cancel-${runId}`), 'true');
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
      .map((e) => e.requestId),
    [first, queued, during, next],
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

test('cancel at the start of a batch does not report uncommitted input', async (t) => {
  const s = session(t);
  const release = holdRunnerLock(t, s.path('lock'));
  const first = s.send('first');
  const second = s.send('second');
  release();
  s.hold('hold-text_start-0');
  const wake = s.send('wake');
  await s.wait('text_start-0-ready');
  const { runId } = running(s.status());
  writeFileSync(s.path(`cancel-${runId}`), 'true');
  await until(() => s.events().some((event) => event.type === 'cancel'));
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
