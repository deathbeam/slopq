import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createSlopq } from '../packages/cli/src/api.ts';
import { send } from '../packages/cli/src/runner.ts';
import type { TranscriptUpdate } from '../packages/cli/src/session.ts';
import { createSession, loadSession } from '../packages/cli/src/session.ts';
import { firstText, localHome, until } from './support/home.ts';
import { readEvents, readMessages } from './support/logs.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

function captureModels(h: ReturnType<typeof localHome>) {
  const log = join(h.env.HOME, 'models.jsonl');
  h.env.MODEL_LOG = log;
  h.extension(
    'zcapture.mjs',
    `import { appendFileSync } from 'node:fs';
     import { contentText } from '${pi}';
     export default api => api.on('beforeModelCall', ({ context }, ctx) => {
       const users = context.messages
         .filter((message) => message.role === 'user')
         .map((message) => contentText(message.content));
       appendFileSync(process.env.MODEL_LOG, JSON.stringify({ id: ctx.session.id, users }) + '\\n');
     });`,
  );
  return () => {
    if (!readFileSync(log, 'utf8').trim()) return [];
    return readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { id: string; users: string[] });
  };
}

test('worker reports store sender and text separately while the model sees the prefix', async (t) => {
  const h = localHome(t);
  h.fake();
  const models = captureModels(h);
  const parent = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: h.env.HOME,
  });
  const worker = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd: h.env.HOME },
    loadSession(parent.id),
  );

  await send(worker.id, 'task', { id: parent.id });
  await h.idle(worker.id);
  await h.idle(parent.id);
  h.ok(['wait', parent.id]);

  const workerUser = h.messages(worker.id).find((message) => message.role === 'user');
  assert.equal(firstText(workerUser), 'task');
  assert.deepEqual(workerUser?.role === 'user' && workerUser.sender, { id: parent.id });
  const workerEvent = h.events(worker.id).find((event) => event.type === 'user');
  assert.ok(workerEvent?.type === 'user');
  assert.equal(workerEvent.requestId, workerUser?.role === 'user' ? workerUser.requestId : '');
  assert.equal('text' in workerEvent, false);
  assert.equal('sender' in workerEvent, false);

  const parentUser = h.messages(parent.id).find((message) => message.role === 'user');
  assert.equal(firstText(parentUser), 'task');
  assert.deepEqual(parentUser?.role === 'user' && parentUser.sender, {
    id: worker.id,
    reason: 'stop',
  });
  const parentEvent = h.events(parent.id).find((event) => event.type === 'user');
  assert.ok(parentEvent?.type === 'user');
  assert.equal(parentEvent.requestId, parentUser?.role === 'user' ? parentUser.requestId : '');
  assert.equal('text' in parentEvent, false);
  assert.equal('sender' in parentEvent, false);

  const logged = models();
  assert.deepEqual(
    logged.find((entry) => entry.id === worker.id)?.users,
    ['task'],
    'the parent sender adds no prefix',
  );
  assert.deepEqual(
    logged.find((entry) => entry.id === parent.id)?.users,
    [`[worker ${worker.id} stop] task`],
    'the model and beforeModelCall hooks see the report prefix',
  );
  assert.match(
    h.ok(['logs', parent.id, '--type', 'message']),
    new RegExp(`"sender":\\{"id":"${worker.id}","reason":"stop"\\}`),
  );
  assert.doesNotMatch(h.ok(['logs', parent.id, '--type', 'event']), /"sender":|"text":/);
  assert.match(
    h.ok(['logs', worker.id, '--type', 'message']),
    new RegExp(`"sender":\\{"id":"${parent.id}"\\}`),
  );
  assert.doesNotMatch(h.ok(['logs', worker.id, '--type', 'event']), /"sender":|"text":/);
  assert.equal(h.ok(['result', worker.id]), 'task\n');
  assert.equal(h.ok(['result', parent.id]), `[worker ${worker.id} stop] task\n`);
});

test('queued prompts carry the sender and callers cannot set or fake it', async (t) => {
  const h = localHome(t);
  h.fake();
  const parent = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const worker = await createSession({}, loadSession(parent.id));
  const controller = new AbortController();
  const updates: TranscriptUpdate[] = [];
  const running = (async () => {
    for await (const update of createSlopq().logs(worker.id, {
      watch: true,
      signal: controller.signal,
    })) {
      updates.push(update);
    }
  })();
  t.after(async () => {
    controller.abort();
    await running;
  });
  await until(() => updates.some((update) => update.type === 'state'));

  const scoped = createSlopq(parent);
  const requestId = await scoped.send(worker.id, 'from parent');
  assert.ok(requestId);
  await until(() =>
    updates.some(
      (update) =>
        update.type === 'queued' &&
        update.prompts.length === 1 &&
        update.prompts[0]?.id === requestId,
    ),
  );
  const queued = updates.find(
    (update) => update.type === 'queued' && update.prompts[0]?.id === requestId,
  );
  assert.ok(queued?.type === 'queued');
  assert.deepEqual(queued.prompts, [
    { id: requestId, text: 'from parent', sender: { id: parent.id } },
  ]);
  const inbox = JSON.parse(readFileSync(h.path(worker.id, `inbox/${requestId}`), 'utf8')) as Record<
    string,
    unknown
  >;
  assert.deepEqual(inbox, { text: 'from parent', sender: { id: parent.id } });

  const ordinary = await createSlopq().send(worker.id, 'ordinary', {
    // @ts-expect-error Sender is not a public send option.
    sender: { id: parent.id, reason: 'stop' },
  });
  assert.ok(ordinary);
  await until(() =>
    updates.some(
      (update) =>
        update.type === 'queued' && update.prompts.some((prompt) => prompt.id === ordinary),
    ),
  );
  const ordinaryInbox = JSON.parse(
    readFileSync(h.path(worker.id, `inbox/${ordinary}`), 'utf8'),
  ) as Record<string, unknown>;
  assert.deepEqual(ordinaryInbox, { text: 'ordinary' });
  controller.abort();
  await running;
});

test('a long report keeps the 50 KiB model cap with the prefix', async (t) => {
  const h = localHome(t);
  h.fake();
  const spill = join(h.env.HOME, 'tmp');
  mkdirSync(spill);
  h.env.TMPDIR = spill;
  const parent = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const worker = await createSession({}, loadSession(parent.id));
  const task = `long ${'x'.repeat(60 * 1024)}`;
  await send(worker.id, task, { id: parent.id });
  await h.idle(worker.id);
  await h.idle(parent.id);

  const report = h
    .messages(parent.id)
    .find((message) => message.role === 'user' && message.sender?.id === worker.id);
  assert.ok(report && report.role === 'user');
  const text = firstText(report);
  assert.ok(!text.startsWith(`[worker ${worker.id}`));
  assert.ok(Buffer.byteLength(text) <= 50 * 1024 + 2048);
  const files = readdirSync(spill);
  assert.equal(files.length, 1);
  const path = join(spill, files[0]);
  assert.ok(text.endsWith(`\n[output truncated; full output: ${path}]`));
  assert.equal(readFileSync(path, 'utf8'), task.trimEnd());
});
test('old messages and events without sender open unchanged and keep one prefix', async (t) => {
  const h = localHome(t);
  h.fake();
  const models = captureModels(h);
  const session = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const oldUser = {
    role: 'user' as const,
    requestId: 'old',
    content: [{ type: 'text' as const, text: '[worker old-1 stop] old report' }],
    timestamp: 1,
  };
  const oldEvent = { type: 'user', requestId: 'old', text: '[worker old-1 stop] old report' };
  writeFileSync(h.path(session.id, 'messages.jsonl'), `${JSON.stringify(oldUser)}\n`);
  writeFileSync(h.path(session.id, 'events.jsonl'), `${JSON.stringify(oldEvent)}\n`);

  assert.deepEqual(await readMessages(createSlopq(), session.id), [oldUser]);
  assert.deepEqual(await readEvents(createSlopq(), session.id), [oldEvent]);

  await send(session.id, 'new goal');
  await h.idle(session.id);
  assert.deepEqual(models().find((entry) => entry.id === session.id)?.users, [
    '[worker old-1 stop] old report',
    'new goal',
  ]);
});
