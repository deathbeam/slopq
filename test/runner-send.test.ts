import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { once } from 'node:events';
import fs, {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { fauxAssistantMessage, fauxText, fauxThinking } from '@earendil-works/pi-ai';

import { clear, createSlopq } from '../packages/cli/src/api.ts';
import { listSessions, readSessionState, result, send } from '../packages/cli/src/runner.ts';
import type { TranscriptUpdate } from '../packages/cli/src/session.ts';
import { createSession, loadSession, sessionDir } from '../packages/cli/src/session.ts';
import { createTranscript } from '../packages/cli/src/transcript.ts';
import { firstText, holdRunnerLock, home, localHome, until, withEnv } from './support/home.ts';
import { liveBlocks, liveText, running, session, rejects } from './support/runner-helpers.ts';

test('a held gate lets timers run and cancellation reaps each blocked flock', async (t) => {
  const h = localHome(t);
  const session = await createSession({ model: 'faux/faux-1' });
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
      result(id, undefined, signal),
      listSessions(undefined, { signal }),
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

test('send rejects unknown options before enqueue and accepts literal text after --', async (t) => {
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
  await assert.rejects(send(s.id, 'hello'), /Session has no model/);
  const rejected = s.cli(['send', s.id, 'hello']);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /Session has no model/);
  assert.deepEqual(s.pending(), []);
  assert.ok(!existsSync(s.path('lock')));
  assert.ok(!existsSync(s.path('runner.log')));
});

test('send → wait → last works in pipes without a provider; clear removes the answer', async (t) => {
  const s = session(t);
  delete s.env.NODE_OPTIONS;
  assert.equal(s.ok(['wait', s.id]), '');
  rejects(s, /No final answer/, s.id, ['result']);
  assert.ok(!existsSync(s.path('lock')));
  s.fake([
    fauxAssistantMessage([fauxThinking('private'), fauxText('one'), fauxText('two 👋')], {
      stopReason: 'length',
    }),
  ]);
  const request = s.ok(['send', s.id], 'question\n').trim();
  delete s.env.NODE_OPTIONS;
  assert.equal(s.ok(['wait', s.id]), '');
  assert.equal(s.ok(['result', s.id]), 'one\ntwo 👋\n');
  const [first] = s.messages();
  assert.equal(first.role, 'user');
  assert.equal(first.requestId, request);
  s.ok(['clear', s.id]);
  assert.equal(s.ok(['wait', s.id]), '');
  rejects(s, /No final answer/, s.id, ['result']);
});

test('a newer incomplete, thinking-only or torn record hides a previous answer without repair', async (t) => {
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
    rejects(s, /Last run did not finish|Last answer is incomplete|No final answer/, s.id, [
      'result',
    ]);
  }
  append(fauxAssistantMessage('old'));
  appendFileSync(history, '{"newer":');
  const before = readFileSync(history);
  rejects(s, /Last run did not finish/);
  assert.deepEqual(readFileSync(history), before);
});

test('observers never wake abandoned requests, even when an old answer exists', async (t) => {
  const s = session(t);
  delete s.env.NODE_OPTIONS;
  writeFileSync(s.path('messages.jsonl'), `${JSON.stringify(fauxAssistantMessage('old'))}\n`);
  writeFileSync(s.path('inbox/left'), JSON.stringify({ text: 'not consumed' }));
  rejects(s, /Queued messages are not being processed/);
  assert.deepEqual(s.pending(), ['left']);
  assert.deepEqual(s.events(), []);
  assert.ok(!existsSync(s.path('lock')) && !existsSync(s.path('runner.log')));
});

test('invalid inbox text fails before committing or removing requests', async (t) => {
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
  s.env.NODE_OPTIONS += ` --import=${new URL('./support/gate-fixture.ts', import.meta.url)}`;
  assert.equal(s.ok(['send', s.id], ' \n'), '');
  assert.deepEqual(s.pending(), []);
  const text = 'same long text for more than one chunk 👋';
  // Hold the launch until all three sends have published, so the runner takes them as one batch.
  async function batch() {
    s.hold('launch');
    const sends = Array.from({ length: 3 }, () => s.start('send', s.id, text));
    await until(() => s.pending().length === 3);
    s.release('launch');
    return Promise.all(sends);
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
  assert.equal(events.filter((e) => e.type === 'text_start').length, 2);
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
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const worker = await createSession({}, loadSession(parent.id));
  const release = holdRunnerLock(t, join(sessionDir(worker.id), 'lock'));
  const first = await send(worker.id, 'same', { id: parent.id });
  const second = await send(worker.id, 'same');
  const third = await send(worker.id, 'scoped', { id: parent.id });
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
    users.map((message) => message.sender),
    [{ id: parent.id }, undefined, { id: parent.id }, undefined],
  );
  assert.equal(h.events(worker.id).filter((event) => event.type === 'run_start').length, 1);
  function reports() {
    return h
      .messages(parent.id)
      .filter((message) => message.role === 'user')
      .filter((message) => message.sender?.id === worker.id);
  }
  assert.deepEqual(
    reports().map((message) => [firstText(message), message.sender?.reason]),
    [['same', 'stop']],
  );

  const fifth = await send(worker.id, 'ordinary');
  await h.idle(worker.id);
  await h.idle(parent.id);
  assert.deepEqual(
    reports().map((message) => [firstText(message), message.sender?.reason]),
    [['same', 'stop']],
  );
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

test('live blocks wait for a block start event when the partial is ahead', async (t) => {
  const s = session(t);
  s.extension(
    'ahead.mjs',
    `import {
      createAssistantMessageEventStream,
      fauxAssistantMessage,
      fauxText,
      fauxThinking,
    } from ${JSON.stringify(import.meta.resolve('@earendil-works/pi-ai'))};
    const model = {
      id: 'one',
      name: 'one',
      api: 'faux',
      provider: 'ahead',
      baseUrl: 'http://localhost:0',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 1000,
      maxTokens: 100,
    };
    function stream() {
      const stream = createAssistantMessageEventStream();
      const final = fauxAssistantMessage([fauxThinking('thought'), fauxText('answer')], {
        stopReason: 'stop',
        timestamp: Date.now(),
      });
      const partial = { ...final, stopReason: 'pending' };
      queueMicrotask(() => {
        stream.push({ type: 'start', partial });
        stream.push({ type: 'thinking_start', contentIndex: 0, partial });
        stream.push({ type: 'thinking_delta', contentIndex: 0, delta: 'thought', partial });
        stream.push({ type: 'thinking_end', contentIndex: 0, content: 'thought', partial });
        stream.push({ type: 'text_start', contentIndex: 1, partial });
        stream.push({ type: 'text_delta', contentIndex: 1, delta: 'answer', partial });
        stream.push({ type: 'text_end', contentIndex: 1, content: 'answer', partial });
        stream.push({ type: 'done', reason: 'stop', message: final });
        stream.end(final);
      });
      return stream;
    }
    export default (api) => api.registerProvider({
      id: 'ahead',
      name: 'ahead',
      baseUrl: 'http://localhost:0',
      auth: { apiKey: { name: 'ahead', resolve: async () => ({ auth: { apiKey: 'x' } }) } },
      models: [model],
      getModels: () => [model],
      stream,
      streamSimple: stream,
    });`,
  );
  const id = s.ok(['new', '--model', 'ahead/one']).trim();
  s.hold('hold-thinking_end-0');
  s.hold('hold-text_delta-1');
  withEnv(t, s.env);
  const transcript = createTranscript();
  const updates: TranscriptUpdate[] = [];
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().logs(id, {
      watch: true,
      signal: controller.signal,
    })) {
      updates.push(update);
      transcript.apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  try {
    s.ok(['send', id, 'go']);
    await s.wait('thinking_end-0-ready');
    await until(() => updates.some((update) => update.type === 'live' && update.blocks.length));
    s.release('hold-thinking_end-0');
    await s.wait('text_delta-1-ready');
    await until(
      () => transcript.items.some((item) => item.kind === 'answer' && item.text === 'answer'),
      5000,
    );
  } finally {
    rmSync(s.file('hold-thinking_end-0'), { force: true });
    rmSync(s.file('hold-text_delta-1'), { force: true });
  }
  await until(
    () => !s.pending(id).length && s.json(id, 'status').state === 'idle' && s.unlocked(id),
  );
});

test('assistant_end omits non-finite combo context windows', async (t) => {
  const h = home(t);
  h.env.NODE_OPTIONS = `--import=${new URL('./support/runner-fixture.ts', import.meta.url).href}`;
  h.settings({ combo: { models: { empty: ['missing/a'] } } });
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

test('live partial tool calls reach logs --watch before execution and hand over to two rows', async (t) => {
  const s = session(t);
  const firstNote = `first-call-${'a'.repeat(80)}`;
  const secondNote = `second-call-${'b'.repeat(80)}`;
  s.env.FAUX_TOKENS_PER_SECOND = '200';
  s.hold('hold-toolcall_delta-0');
  s.hold('hold-toolcall_delta-1');
  s.hold('tool');
  withEnv(t, s.env);
  const state = createTranscript();
  const updates: TranscriptUpdate[] = [];
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().logs(s.id, {
      watch: true,
      signal: controller.signal,
    })) {
      updates.push(update);
      state.apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  function toolRows() {
    return state.items.filter(
      (item): item is Extract<(typeof state.items)[number], { kind: 'row' }> =>
        item.kind === 'row' && item.type === 'tool',
    );
  }
  try {
    s.send('live-tool-partial');
    await s.wait('toolcall_delta-0-ready');
    function liveTools() {
      return updates.flatMap((update) =>
        update.type === 'live'
          ? update.blocks.filter(
              (block) =>
                !('text' in block) &&
                block.name === 'gate' &&
                typeof block.arguments.note === 'string' &&
                block.arguments.note.length > 0,
            )
          : [],
      );
    }
    await until(() => liveTools().length > 0);
    const live = liveTools()[0]!;
    assert.ok('name' in live);
    assert.equal(live.name, 'gate');
    assert.ok(live.id);
    const partial = (live.arguments as { note?: string }).note ?? '';
    assert.ok(partial.length > 0 && partial.length < firstNote.length, `partial: ${partial}`);
    assert.equal(existsSync(s.file('tool-ready')), false);
    assert.deepEqual(
      s
        .events()
        .filter((event) => event.type === 'toolcall_start')
        .map((event) => event.toolName),
      ['gate'],
    );
    assert.equal(
      s.events().some((event) => event.type === 'tool_execution_start'),
      false,
    );
    assert.doesNotMatch(readFileSync(s.path('events.jsonl'), 'utf8'), /first-call-|second-call-/);

    s.release('hold-toolcall_delta-0');
    await s.wait('toolcall_delta-1-ready');
    await until(() => {
      const rows = toolRows();
      return rows.length === 2 && rows.every((row) => row.preview.length > 0);
    });
    assert.equal(
      s.events().some((event) => event.type === 'tool_execution_start'),
      false,
    );
    assert.equal(existsSync(s.file('tool-ready')), false);
    const before = toolRows();
    assert.deepEqual(
      before.map((row) => row.name),
      ['gate', 'gate'],
    );
    assert.deepEqual(
      before.map((row) => row.status),
      ['running', 'running'],
    );
    assert.equal(before[0]!.preview, firstNote);
    assert.ok(before[1]!.preview.length < secondNote.length, before[1]!.preview);
    const rowIds = before.map((row) => row.id);
    assert.equal(s.events().filter((event) => event.type === 'toolcall_start').length, 2);

    s.release('hold-toolcall_delta-1');
    await s.wait('tool-ready');
    await until(
      () =>
        s.events().filter((event) => event.type === 'tool_execution_start').length === 2 &&
        toolRows().every((row) => row.preview.length > 0),
    );
    await until(() =>
      toolRows().every((row, index) =>
        index === 0 ? row.preview === firstNote : row.preview === secondNote,
      ),
    );
    const running = toolRows();
    assert.deepEqual(
      running.map((row) => row.id),
      rowIds,
    );
    assert.deepEqual(
      running.map((row) => row.status),
      ['running', 'running'],
    );

    s.release('tool');
    await s.idle();
    await until(() => toolRows().length === 2 && toolRows().every((row) => row.status === 'done'));
    const done = toolRows();
    assert.deepEqual(
      done.map((row) => row.id),
      rowIds,
    );
    assert.deepEqual(
      done.map((row) => row.preview),
      [firstNote, secondNote],
    );
  } finally {
    rmSync(s.file('hold-toolcall_delta-0'), { force: true });
    rmSync(s.file('hold-toolcall_delta-1'), { force: true });
    rmSync(s.file('tool'), { force: true });
  }
});

test('live blocks hold thinking and text, stay temporary and leave facts in events', async (t) => {
  const s = session(t);
  for (const name of ['hold-thinking_delta-0', 'hold-thinking_delta-1', 'hold-text_delta-2'])
    s.hold(name);
  s.send('live-replace');
  await s.wait('thinking_delta-0-ready');
  await until(() => liveBlocks(s).length === 1);
  const { runId } = running(s.status());
  const first = JSON.parse(readFileSync(s.path('live.json'), 'utf8')) as {
    runId: string;
    blocks: { id: string; text: string }[];
  };
  assert.equal(first.runId, runId);
  assert.deepEqual(
    first.blocks.map((block) => block.text),
    ['first'],
  );
  assert.equal(typeof first.blocks[0]?.id, 'string');
  assert.equal(fs.statSync(s.path('live.json')).mode & 0o777, 0o600);

  s.release('hold-thinking_delta-0');
  await s.wait('thinking_delta-1-ready');
  await until(() => liveBlocks(s).length === 2);
  assert.deepEqual(
    liveBlocks(s).map((block) => block.text),
    ['first', 'second'],
  );
  s.release('hold-thinking_delta-1');
  await s.wait('text_delta-2-ready');
  await until(() => liveBlocks(s).length === 3);
  assert.deepEqual(
    liveBlocks(s).map((block) => block.text),
    ['first', 'second', 'answer'],
  );
  s.release('hold-text_delta-2');
  await s.idle();
  assert.equal(liveText(s), '');
  assert.equal(existsSync(s.path('live.json')), false);
  const message = s.messages().at(-1);
  assert.ok(message?.role === 'assistant');
  assert.deepEqual(first.blocks[0]?.id, `${message.id}:0`);
  assert.deepEqual(
    s
      .events()
      .filter((event) => event.type === 'text_start')
      .map((event) => event.id),
    [`${message.id}:2`],
  );
  const raw = readFileSync(s.path('events.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /first|second|answer/);
  const thinkingEvents = s.events().filter((event) => event.type.startsWith('thinking_'));
  assert.deepEqual(
    thinkingEvents.map((event) => [event.type, 'id' in event ? event.id : undefined]),
    [
      ['thinking_start', `${message.id}:0`],
      ['thinking_end', `${message.id}:0`],
      ['thinking_start', `${message.id}:1`],
      ['thinking_end', `${message.id}:1`],
    ],
  );
});

test('live thinking is kept whole and disappears on error', async (t) => {
  const s = session(t);
  s.hold('hold-thinking_end-0');
  s.send('live-long');
  await s.wait('thinking_end-0-ready');
  const expected = `${'a'.repeat(100)}😀${'b'.repeat(4090)}👋`;
  await until(() => liveText(s) === expected);
  assert.equal(fs.statSync(s.path('live.json')).mode & 0o777, 0o600);
  s.release('hold-thinking_end-0');
  await s.idle();
  const last = s.messages().at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'error');
  assert.equal(liveText(s), '');
  assert.doesNotMatch(readFileSync(s.path('events.jsonl'), 'utf8'), /😀|👋|a{100}/);
});

test('live blocks are cleared when a message is saved, on clear and at runner start', async (t) => {
  const s = session(t);
  s.hold('tool');
  s.send('live-tool');
  await s.wait('tool-ready');
  await until(() => liveText(s) === '');
  assert.equal(existsSync(s.path('live.json')), false);
  s.ok(['cancel', s.id]);
  await s.wait('aborted');
  s.release('tool');
  await s.idle();

  const stale = JSON.stringify({ runId: 'stale', blocks: [{ id: 'm1:0', text: 'stale thought' }] });
  writeFileSync(s.path('live.json'), stale);
  s.ok(['clear', s.id]);
  assert.equal(liveText(s), '');
  writeFileSync(s.path('live.json'), stale);
  s.hold('hold-message_start');
  s.send('live-replace');
  await s.wait('message_start-ready');
  assert.equal(liveText(s), '');
  s.release('hold-message_start');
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
  // Published any earlier, the third request would join the second one's batch.
  s.hold('prepublish');
  s.release('unlock');
  await s.wait('tool-ready');
  s.release('prepublish');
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

test('reopening after clear hides thinking rows whose text was cleared', async (t) => {
  const s = session(t);
  s.send('live-replace');
  await s.idle();
  assert.ok(s.messages().some((message) => message.role === 'assistant'));
  s.ok(['clear', s.id]);
  assert.equal(s.messages().length, 0);
  const state = createTranscript();
  for (const event of s.events()) state.apply({ type: 'event', event });
  for (const message of s.messages()) state.apply({ type: 'message', message });
  assert.equal(
    state.items.filter((item) => item.kind === 'row' && item.type === 'thinking').length,
    0,
  );
});

test('last excludes clear; clear hands late work to a runner before wait can see the empty history', async (t) => {
  const s = session(t);
  s.send('old');
  await s.idle();
  const meta = readFileSync(s.path('meta.json'));
  const before = s.events();
  for (const name of ['observe', 'settled', 'unlock']) s.hold(name);
  const reader = s.start('result', s.id);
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
