import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';

import {
  type AssistantMessage,
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
} from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { freshAgent } from '../../../../test/support/agent.ts';
import { captureWarnings, script, streamHome } from '../../../../test/support/stream-fixture.ts';
import { run } from '../../../cli/src/agent.ts';
import { createRuntime } from '../../../cli/src/extensions.ts';
import {
  createSession,
  loadSession,
  type Notice,
  sessionConfig,
} from '../../../cli/src/session.ts';

function provider() {
  return fauxProvider({
    models: [
      { id: 'faux-1', contextWindow: 128000, maxTokens: 16384, reasoning: true },
      { id: 'faux-2', contextWindow: 128000, maxTokens: 16384, reasoning: true },
    ],
  });
}

test('titles a top-level session after its first answer with a capped input and short options', async (t) => {
  const faux = provider();
  const h = streamHome(t, [faux.provider]);
  const session = await createSession({
    cwd: h.env.HOME,
    model: 'faux/faux-1:high',
  });
  const firstPrompt = `${'U'.repeat(2100)}ENDUSER`;
  const longAnswer = `${'A'.repeat(1100)}ENDANSWER`;
  let titleCall:
    | {
        model: string;
        context: string;
        cacheRetention: string | undefined;
        reasoning: string | undefined;
        toolChoice: string | undefined;
        disableContinuation: boolean | undefined;
        sessionId: string | undefined;
        signal: AbortSignal | undefined;
      }
    | undefined;
  faux.setResponses([
    () => fauxAssistantMessage(longAnswer, { timestamp: 1 }),
    (context, options, _state, model) => {
      titleCall = {
        model: model.id,
        context: contentText(context.messages.at(-1)?.content ?? ''),
        cacheRetention: options?.cacheRetention,
        reasoning: options?.reasoning,
        toolChoice: options?.toolChoice,
        disableContinuation: options?.disableContinuation,
        sessionId: options?.sessionId,
        signal: options?.signal,
      };
      return fauxAssistantMessage('  **"Fix failing tests"**  ');
    },
  ]);

  const agent = await freshAgent(loadSession(session.id));
  await agent.prompt(firstPrompt);
  assert.equal(contentText(agent.state.messages.at(-1)?.content ?? ''), longAnswer);
  assert.equal(loadSession(session.id).title, 'Fix failing tests');
  assert.equal(
    (await Array.fromAsync(slopq.ls())).find((row) => row.id === session.id)?.title,
    'Fix failing tests',
  );

  assert.ok(titleCall);
  assert.equal(titleCall.model, 'faux-1');
  assert.equal(titleCall.cacheRetention, 'none');
  assert.equal(titleCall.reasoning, undefined);
  assert.equal(titleCall.toolChoice, 'none');
  assert.equal(titleCall.disableContinuation, true);
  assert.equal(titleCall.sessionId, session.id);
  assert.ok(titleCall.signal instanceof AbortSignal);
  assert.match(titleCall.context, /at most six words/);
  assert.match(titleCall.context, new RegExp('U{2000}'));
  assert.doesNotMatch(titleCall.context, /U{2001}/);
  assert.doesNotMatch(titleCall.context, /ENDUSER/);
  assert.match(titleCall.context, new RegExp('A{1000}'));
  assert.doesNotMatch(titleCall.context, /A{1001}/);
  assert.doesNotMatch(titleCall.context, /ENDANSWER/);
});

test('uses title.model with its thinking level and defaults to the session model', async (t) => {
  const faux = provider();
  const h = streamHome(t, [faux.provider], { title: { model: 'faux/faux-2:high' } });
  const calls = script(faux, (call) =>
    call.context.messages.length === 1 &&
    contentText(call.context.messages[0]?.content).startsWith('Write a short title')
      ? fauxAssistantMessage(call.model === 'faux-2' ? 'Configured title' : 'Fallback title')
      : fauxAssistantMessage([fauxThinking('private'), fauxText('answer')]),
  );
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1:high' });
  await (await freshAgent(loadSession(session.id))).prompt('question');
  assert.equal(loadSession(session.id).title, 'Configured title');
  assert.deepEqual(
    calls.map((call) => [call.model, call.reasoning]),
    [
      ['faux-1', 'high'],
      ['faux-2', 'high'],
    ],
  );
  assert.equal(calls[1].cacheRetention, 'none');

  h.settings({});
  const fallbackSession = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1:high' });
  await (await freshAgent(loadSession(fallbackSession.id))).prompt('question');
  assert.equal(loadSession(fallbackSession.id).title, 'Fallback title');
  assert.deepEqual(calls.at(-1)?.reasoning, undefined);
});

test('a wrong title setting shows a notice and leaves the run successful', async (t) => {
  const faux = provider();
  const settings = [
    [{ title: 'bad' }, 'Invalid settings: title must be an object'],
    [{ title: { model: 1 } }, 'Invalid settings: title.model must be a string'],
    [{ title: { model: 'faux/missing' } }, 'Unknown title model: faux/missing'],
  ] as const;
  for (const [value, expected] of settings) {
    const h = streamHome(t, [faux.provider], value);
    const warnings = captureWarnings(t);
    const notices: Notice[] = [];
    const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
    faux.setResponses([fauxAssistantMessage('answer')]);
    const agent = await freshAgent(loadSession(session.id), undefined, (notice) =>
      notices.push(notice),
    );
    await agent.prompt('question');
    assert.equal(contentText(agent.state.messages.at(-1)?.content ?? ''), 'answer');
    assert.equal(loadSession(session.id).title, undefined);
    assert.deepEqual(
      notices.map((notice) => [notice.title, notice.state, notice.text]),
      [['Title', 'failed', expected]],
    );
    assert.match(
      warnings.at(-1) ?? '',
      new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
  }
});

test('cleans a title to one line, strips wrappers and caps it at 80 characters', async (t) => {
  const faux = provider();
  const h = streamHome(t, [faux.provider]);
  const replies = [
    ['First\nsecond', 'First second'],
    ['# **Title**', 'Title'],
    ['`Quoted title`', 'Quoted title'],
    ['Learn C++', 'Learn C++'],
    ['Port to C#', 'Port to C#'],
    ['Fix tests.', 'Fix tests'],
    ['**"Fix tests"**', 'Fix tests'],
    ['## Fix tests', 'Fix tests'],
    [`${'x'.repeat(120)}`, `${'x'.repeat(79)}…`],
  ] as const;
  for (const [reply, expected] of replies) {
    const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
    faux.setResponses([fauxAssistantMessage('answer'), fauxAssistantMessage(reply)]);
    await (await freshAgent(loadSession(session.id))).prompt('question');
    assert.equal(loadSession(session.id).title, expected);
  }
});

test('never replaces a title that already exists', async (t) => {
  const faux = provider();
  const h = streamHome(t, [faux.provider]);
  const session = await createSession({
    cwd: h.env.HOME,
    model: 'faux/faux-1',
    title: 'Person title',
  });
  faux.setResponses([fauxAssistantMessage('answer')]);
  await (await freshAgent(loadSession(session.id))).prompt('question');
  assert.equal(faux.state.callCount, 1);
  assert.equal(loadSession(session.id).title, 'Person title');
});

test('a title set during the call wins over the generated title', async (t) => {
  const faux = provider();
  const h = streamHome(t, [faux.provider]);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  let titleAsked = false;
  faux.setResponses([
    fauxAssistantMessage('answer'),
    async () => {
      titleAsked = true;
      await slopq.edit(session.id, { title: 'Person title' });
      return fauxAssistantMessage('Model title');
    },
  ]);
  await (await freshAgent(loadSession(session.id))).prompt('question');
  assert.equal(titleAsked, true);
  assert.equal(loadSession(session.id).title, 'Person title');
});

test('a failed title call keeps the run successful and is not retried until clear', async (t) => {
  const faux = provider();
  const h = streamHome(t, [faux.provider]);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  faux.setResponses([
    fauxAssistantMessage('first answer'),
    fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'title failed' }),
    fauxAssistantMessage('second answer'),
    fauxAssistantMessage('third answer'),
    fauxAssistantMessage('Fresh title'),
  ]);
  const agent = await freshAgent(loadSession(session.id));
  await agent.prompt('first');
  assert.equal(contentText(agent.state.messages.at(-1)?.content ?? ''), 'first answer');
  assert.equal(loadSession(session.id).title, undefined);
  assert.equal(faux.state.callCount, 2);

  await agent.prompt('second');
  assert.equal(contentText(agent.state.messages.at(-1)?.content ?? ''), 'second answer');
  assert.equal(loadSession(session.id).title, undefined);
  assert.equal(faux.state.callCount, 3);

  await slopq.clear(session.id);
  await (await freshAgent(loadSession(session.id))).prompt('third');
  assert.equal(loadSession(session.id).title, 'Fresh title');
  assert.equal(faux.state.callCount, 5);
});

test('a slow title call times out and leaves the run successful and untitled', async (t) => {
  const faux = provider();
  const h = streamHome(t, [faux.provider]);
  const session = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  let timeoutMs: number | undefined;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeoutMs = ms;
    return AbortSignal.abort(new Error('title timeout'));
  });
  faux.setResponses([
    fauxAssistantMessage('answer'),
    (_context, options) =>
      new Promise<AssistantMessage>((_, reject) => {
        function abort() {
          reject(new Error('aborted'));
        }
        if (options?.signal?.aborted) abort();
        else options?.signal?.addEventListener('abort', abort, { once: true });
      }),
  ]);
  const agent = await freshAgent(loadSession(session.id));
  await agent.prompt('question');
  assert.equal(timeoutMs, 10000);
  assert.equal(contentText(agent.state.messages.at(-1)?.content ?? ''), 'answer');
  assert.equal(loadSession(session.id).title, undefined);
});

test('workers and one-off runs are skipped', async (t) => {
  const faux = provider();
  const h = streamHome(t, [faux.provider]);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, parent);
  faux.setResponses([fauxAssistantMessage('worker answer')]);
  await (await freshAgent(loadSession(worker.id))).prompt('work');
  assert.equal(loadSession(worker.id).title, undefined);
  assert.equal(loadSession(parent.id).title, undefined);
  assert.equal(faux.state.callCount, 1);

  const before = readdirSync(h.path('')).sort();
  faux.setResponses([fauxAssistantMessage('one-off answer')]);
  const output = await run(
    await sessionConfig({ model: 'faux/faux-1', cwd: h.env.HOME }),
    'question',
    await createRuntime(),
  );
  assert.equal(output, 'one-off answer');
  assert.equal(faux.state.callCount, 2);
  assert.deepEqual(readdirSync(h.path('')).sort(), before);
});
