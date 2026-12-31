import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';

import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
} from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { createSlopq } from '../packages/cli/src/api.ts';
import {
  createSession,
  loadSession,
  sessionData,
  sessionsDir,
} from '../packages/cli/src/session.ts';
import { createTranscript } from '../packages/cli/src/transcript.ts';
import { freshAgent } from './support/agent.ts';
import { attached } from './support/attach-helpers.ts';
import {
  holdRunnerLock,
  localHome,
  until,
  withEnv,
  writeAgent,
  writeAgents,
} from './support/home.ts';
import { session as runnerSession } from './support/runner-helpers.ts';
import { script, streamHome } from './support/stream-fixture.ts';
import { assistantUsage, lines } from './support/transcript-fixture.ts';

async function checkForkShows(
  t: TestContext,
  env: ReturnType<typeof localHome>['env'],
  ok: (args: readonly string[]) => string,
  fork: string,
  prompt: string,
) {
  const row = ok(['ls'])
    .split('\n')
    .find((line) => line.startsWith(`${fork}\t`));
  assert.match(row ?? '', /\tidle\t/);
  const details = JSON.parse(ok(['get', fork, '--json'])) as {
    state: string;
    parentId?: string;
    error?: string;
    prompt: string;
  };
  assert.equal(details.state, 'idle');
  assert.equal(details.parentId, undefined);
  assert.equal(details.error, undefined);
  assert.equal(details.prompt, prompt);
  assert.match(ok(['logs', fork]), new RegExp(prompt));
  const transcript = createTranscript();
  for await (const update of slopq.logs(fork)) transcript.apply(update);
  assert.equal(transcript.state, 'idle');
  assert.equal(
    transcript.items.some((item) => item.kind === 'row' && item.status === 'running'),
    false,
  );
  assert.ok(transcript.items.some((item) => item.kind === 'user' && item.text === prompt));
  const screen = await attached(t, env, fork);
  await until(() => screen.text().includes(prompt));
  screen.type('\x03');
  await screen.done();
}

test('fork copies history, config and data, and both sessions stay independent', async (t) => {
  const faux = fauxProvider({
    provider: 'faux',
    models: [{ id: 'faux-1' }, { id: 'faux-2' }],
  });
  const h = streamHome(t, [faux.provider]);
  writeAgent(
    h.env.HOME,
    'one',
    '---\nmodel: faux/faux-1:high\ntools: [bash]\ncacheRetention: long\n---\nOne prompt',
  );
  const calls = script(faux, (call) =>
    fauxAssistantMessage(`answer:${contentText(call.context.messages.at(-1)?.content ?? '')}`),
  );
  const source = await slopq.new({ agent: 'one', cwd: h.env.HOME, title: 'Original' });
  await (await freshAgent(loadSession(source))).prompt('first question');
  const sourceMeta = loadSession(source);
  sessionData(source).set('compaction', { summary: 'kept' });
  // Rebuilding the prompt now would differ from the saved one.
  writeAgent(h.env.HOME, 'one', '---\nmodel: faux/faux-2\ntools: []\n---\nChanged');
  writeAgents(h.env.HOME, 'Changed instructions');
  function contents(id: string) {
    return {
      meta: readFileSync(h.path(id, 'meta.json'), 'utf8'),
      messages: readFileSync(h.path(id, 'messages.jsonl'), 'utf8'),
      events: readFileSync(h.path(id, 'events.jsonl'), 'utf8'),
      status: readFileSync(h.path(id, 'status.json'), 'utf8'),
    };
  }
  const before = contents(source);

  const forked = await slopq.fork(source);
  assert.notEqual(forked, source);
  assert.match(forked, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(h.json(forked, 'meta'), h.json(source, 'meta'));
  const forkMeta = loadSession(forked);
  assert.equal(forkMeta.systemPrompt, sourceMeta.systemPrompt);
  assert.equal(forkMeta.cacheRetention, 'long');
  assert.equal(forkMeta.title, 'Original');
  assert.equal(forkMeta.parentId, undefined);
  assert.deepEqual(h.json(forked, 'status'), { state: 'idle' });
  assert.deepEqual(readdirSync(h.path(forked, 'inbox')), []);
  assert.equal(existsSync(h.path(forked, 'workers')), false);
  assert.deepEqual(
    readdirSync(h.path(forked))
      .filter((name) => name.startsWith('cancel-') || name === 'live.json')
      .sort(),
    [],
  );
  assert.equal(readFileSync(h.path(forked, 'messages.jsonl'), 'utf8'), before.messages);
  assert.equal(readFileSync(h.path(forked, 'events.jsonl'), 'utf8'), before.events);
  assert.deepEqual(sessionData(forked).get('compaction'), { summary: 'kept' });
  assert.deepEqual(contents(source), before);

  await (await freshAgent(loadSession(forked))).prompt('fork follow-up');
  assert.equal(calls.length, 2);
  assert.equal(getCurrentSystemPrompt(calls[1]!.context.messages), sourceMeta.systemPrompt);
  assert.ok(
    calls[1]!.context.messages.some(
      (message) =>
        message.role === 'assistant' && contentText(message.content) === 'answer:first question',
    ),
  );
  assert.equal(contentText(calls[1]!.context.messages.at(-1)?.content ?? ''), 'fork follow-up');
  assert.deepEqual(contents(source), before);
  const forkMessages = readFileSync(h.path(forked, 'messages.jsonl'), 'utf8');

  await (await freshAgent(loadSession(source))).prompt('source follow-up');
  assert.equal(calls.length, 3);
  assert.equal(readFileSync(h.path(forked, 'messages.jsonl'), 'utf8'), forkMessages);
  const sourceUsers = h
    .messages(source)
    .filter((message) => message.role === 'user')
    .map((message) => contentText(message.content));
  assert.deepEqual(sourceUsers, ['first question', 'source follow-up']);
  const forkUsers = h
    .messages(forked)
    .filter((message) => message.role === 'user')
    .map((message) => contentText(message.content));
  assert.deepEqual(forkUsers, ['first question', 'fork follow-up']);
});

test('fork drops source workers, queue state and live files; a forked worker is top-level', async (t) => {
  const h = localHome(t);
  h.fake();
  const source = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.ok(['send', source, 'first']);
  await h.idle(source);
  const worker = h.ok(['new', '--parent', source, '--model', 'faux/faux-1']).trim();
  h.markUsed(worker);
  writeFileSync(h.path(source, 'status.json'), JSON.stringify({ state: 'idle', owesReport: true }));
  writeFileSync(h.path(source, 'live.json'), JSON.stringify({ runId: 'old', blocks: [] }));
  writeFileSync(h.path(source, 'cancel-old'), '');

  writeFileSync(h.path(source, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  await assert.rejects(slopq.fork(source), /Session is busy/);
  rmSync(h.path(source, 'inbox/queued'));

  const forked = await slopq.fork(source);
  assert.equal(loadSession(forked).parentId, undefined);
  assert.deepEqual(h.json(forked, 'status'), { state: 'idle' });
  assert.deepEqual(readdirSync(h.path(forked)).sort(), [
    'events.jsonl',
    'extension-data',
    'inbox',
    'messages.jsonl',
    'meta.json',
    'status.json',
  ]);
  assert.deepEqual(readdirSync(h.path(forked, 'inbox')), []);
  assert.equal(loadSession(worker).parentId, source);
  assert.equal(existsSync(h.path(source, `workers/${worker}`)), true);
  const scoped = createSlopq(loadSession(forked));
  assert.deepEqual(await Array.fromAsync(scoped.ls()), []);
  await assert.rejects(scoped.send(worker, 'nope'), /Not a worker of this session/);
  await assert.rejects(scoped.send(source, 'nope'), /Not a worker of this session/);

  const workerFork = await slopq.fork(worker);
  assert.equal(loadSession(workerFork).parentId, undefined);
  assert.equal(loadSession(worker).parentId, source);
  assert.equal(existsSync(h.path(source, `workers/${workerFork}`)), false);
  const workerScoped = createSlopq(loadSession(workerFork));
  assert.deepEqual(await Array.fromAsync(workerScoped.ls()), []);
});

test('fork rejects busy, killed and torn sources without changing them', async (t) => {
  const h = localHome(t);
  const source = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const initial = readdirSync(sessionsDir()).sort();
  const release = holdRunnerLock(t, h.path(source.id, 'lock'));
  await assert.rejects(slopq.fork(source.id), /Session is busy/);
  release();

  writeFileSync(h.path(source.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  await assert.rejects(slopq.fork(source.id), /Session is busy/);
  rmSync(h.path(source.id, 'inbox/queued'));

  const status = h.path(source.id, 'status.json');
  const messages = h.path(source.id, 'messages.jsonl');
  const events = h.path(source.id, 'events.jsonl');
  writeFileSync(status, JSON.stringify({ state: 'running', runId: 'dead', pid: 999999 }));
  await assert.rejects(slopq.fork(source.id), /previous run was killed/);
  writeFileSync(status, JSON.stringify({ state: 'idle' }));

  const complete = lines(fauxAssistantMessage('answer'));
  writeFileSync(messages, `${complete}{"partial":`);
  const torn = readFileSync(messages);
  await assert.rejects(slopq.fork(source.id), /log is incomplete/);
  assert.deepEqual(readFileSync(messages), torn);

  writeFileSync(messages, complete);
  writeFileSync(events, `${JSON.stringify({ seq: 1, type: 'clear' })}\n{"partial":`);
  await assert.rejects(slopq.fork(source.id), /log is incomplete/);
  writeFileSync(events, '');

  const unchanged = {
    messages: readFileSync(messages, 'utf8'),
    events: readFileSync(events, 'utf8'),
    status: readFileSync(status, 'utf8'),
  };
  await assert.rejects(slopq.fork('00000000-0000-0000-0000-000000000000'), /Unknown session/);
  assert.deepEqual(readdirSync(sessionsDir()).sort(), initial);
  assert.equal(readFileSync(messages, 'utf8'), unchanged.messages);
  assert.equal(readFileSync(events, 'utf8'), unchanged.events);
  assert.equal(readFileSync(status, 'utf8'), unchanged.status);
});

test('a session cancelled during a tool call can be forked and its fork gets an answer', async (t) => {
  const s = runnerSession(t);
  withEnv(t, s.env);
  s.hold('tool');
  s.send('tool');
  await s.wait('tool-ready');
  s.ok(['cancel', s.id]);
  await s.wait('aborted');
  s.release('tool');
  await s.idle();
  assert.ok(s.events().some((event) => event.type === 'cancel'));

  const fork = s.ok(['fork', s.id]).trim();
  assert.notEqual(fork, s.id);
  assert.deepEqual(s.json(fork, 'status'), { state: 'idle' });
  await checkForkShows(t, s.env, s.ok, fork, 'tool');

  s.ok(['send', fork, 'after cancel']);
  assert.equal(await s.start('wait', fork), '');
  assert.equal(await s.start('result', fork), 'after cancel');
});

test('a failed model call can be forked and its fork gets an answer', async (t) => {
  const s = runnerSession(t);
  withEnv(t, s.env);
  s.fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: 'model failed' })]);
  s.send('fail');
  await s.idle();
  assert.deepEqual(s.status(), { state: 'idle' });

  const fork = s.ok(['fork', s.id]).trim();
  assert.notEqual(fork, s.id);
  assert.deepEqual(s.json(fork, 'status'), { state: 'idle' });
  await checkForkShows(t, s.env, s.ok, fork, 'fail');

  s.fake([fauxAssistantMessage('recovered')]);
  s.ok(['send', fork, 'try again']);
  assert.equal(await s.start('wait', fork), '');
  assert.equal(await s.start('result', fork), 'recovered');
});

test('a source in status error forks to an idle session', async (t) => {
  const s = runnerSession(t);
  withEnv(t, s.env);
  s.send('first');
  await s.idle();
  writeFileSync(s.path('status.json'), JSON.stringify({ state: 'error', message: 'failed' }));

  const fork = s.ok(['fork', s.id]).trim();
  assert.deepEqual(s.json(fork, 'status'), { state: 'idle' });
  await checkForkShows(t, s.env, s.ok, fork, 'first');
});

test('fork CLI prints only the new session id', async (t) => {
  const h = localHome(t);
  h.fake();
  const source = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const output = h.ok(['fork', source]);
  const forked = output.trim();
  assert.notEqual(forked, source);
  assert.equal(output, `${forked}\n`);
  assert.ok(existsSync(h.path(forked, 'meta.json')));
});

test('usage counts copied replies once', async (t) => {
  const h = localHome(t);
  const source = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  h.markUsed(source.id);
  const copied = {
    ...assistantUsage(1000, { model: 'anthropic/a', cost: 1, input: 10 }),
    id: 'a1',
  };
  const legacy = assistantUsage(2000, { model: 'anthropic/a', cost: 2, input: 20 });
  const legacyOther = assistantUsage(3000, { model: 'anthropic/a', cost: 3, input: 30 });
  writeFileSync(h.path(source.id, 'messages.jsonl'), lines(copied, legacy, legacyOther));
  assert.ok(await slopq.fork(source.id));
  assert.equal(
    h.ok(['usage', '--after', new Date(0).toISOString()]),
    'anthropic/a\t6\t60\t0\t0\t0\n',
  );
});
