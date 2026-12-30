import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AgentEvent } from '@earendil-works/pi-agent-core';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';

import { freshAgent } from '../../../../test/support/agent.ts';
import { freshRuntime, holdRunnerLock, until } from '../../../../test/support/home.ts';
import {
  type Call,
  captureWarnings,
  earlyError,
  generatedStream,
  mockBackoff,
  script,
  streamHome,
} from '../../../../test/support/stream-fixture.ts';
import { run } from '../../../cli/src/agent.ts';
import { clear, withSession as ownSession } from '../../../cli/src/api.ts';
import { createRuntime, type Runtime } from '../../../cli/src/extensions.ts';
import { send } from '../../../cli/src/runner.ts';
import {
  createSession,
  loadSession,
  type Notice,
  type SessionConfig,
  type SessionMessage,
  sessionDir,
} from '../../../cli/src/session.ts';
import { compact } from '../extensions/compaction.ts';

async function compactSession(
  id: string,
  parentId?: string,
  signal?: AbortSignal,
  runtime?: Runtime,
) {
  return ownSession(
    id,
    parentId,
    (ctx, nextRequest) => compact(ctx, nextRequest, signal),
    signal,
    runtime,
  );
}

function user(text: string, timestamp = 1): SessionMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp,
  };
}

function result(id: string, text: string, timestamp: number): SessionMessage {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName: 'echo',
    content: [{ type: 'text', text }],
    details: {},
    isError: false,
    timestamp,
  };
}

function toolExchange(id: string, timestamp: number) {
  return fauxAssistantMessage([fauxToolCall('echo', {}, { id })], {
    stopReason: 'toolUse',
    timestamp,
  });
}

function overflow() {
  return earlyError('prompt is too long: 999 tokens > 100 maximum');
}

function isSummaryContext(context: TranscriptContext) {
  return (
    context.messages.length === 1 &&
    context.messages[0].role === 'user' &&
    /^(Summarize these|Update the existing)/.test(contentText(context.messages[0].content))
  );
}

function isSummary(call: Call) {
  return isSummaryContext(call.context);
}

function mainCalls(calls: Call[]) {
  return calls.filter((call) => !isSummary(call));
}

function summaryCalls(calls: Call[]) {
  return calls.filter(isSummary);
}

function requestText(call: Call) {
  return call.context.messages.map((message) => contentText(message.content)).join('\n');
}

function environment(
  t: TestContext,
  window = 300,
  settings?: unknown,
  additionalProviders: Provider[] = [],
  useDefaultThreshold = false,
) {
  const faux = fauxProvider({
    provider: 'faux',
    models: [
      { id: 'main', contextWindow: window, maxTokens: 2000 },
      { id: 'summary', contextWindow: 4000, maxTokens: 2000 },
      { id: 'faux-1', contextWindow: window, maxTokens: 2000 },
    ],
  });
  const base = isRecord(settings) ? settings : {};
  const compaction = isRecord(base.compaction) ? base.compaction : {};
  const configured = useDefaultThreshold
    ? settings
    : { ...base, compaction: { threshold: 0.75, ...compaction } };
  const h = streamHome(t, [faux.provider, ...additionalProviders], configured);
  const project = join(h.env.HOME, 'project');
  mkdirSync(project, { recursive: true });
  const config: SessionConfig = {
    agent: 'default',
    model: 'faux/main',
    tools: [],
    systemPrompt: 'system',
    cwd: project,
  };
  return { h, faux, config, project };
}

async function save(config: SessionConfig, messages: SessionMessage[]) {
  const { id } = await createSession(
    { model: config.model, cwd: config.cwd },
    undefined,
    await freshRuntime(),
  );
  writeFileSync(
    join(sessionDir(id), 'meta.json'),
    JSON.stringify({ ...config, title: 'Compaction' }),
  );
  writeFileSync(
    join(sessionDir(id), 'messages.jsonl'),
    messages.map((message) => `${JSON.stringify(message)}\n`).join(''),
  );
  return loadSession(id);
}

function echoTool(marker: string) {
  return `import { appendFileSync } from 'node:fs';
export default api => api.registerTool({
  name: 'echo', label: 'Echo', description: 'Echo', parameters: { type: 'object', properties: {} },
  execute: async () => {
    appendFileSync(${JSON.stringify(marker)}, 'x');
    return { content: [{ type: 'text', text: 'result' }], details: {} };
  },
});`;
}

function mapEvents(
  model: Model<Api>,
  source: AssistantMessageEventStream,
  options: SimpleStreamOptions | undefined,
  map: (event: AssistantMessageEvent) => AssistantMessageEvent,
) {
  return generatedStream(model, options, async function* () {
    for await (const event of source) yield map(event);
  });
}

function largeHistory(): SessionMessage[] {
  return [
    user(`old goal ${'u'.repeat(400)}`),
    fauxAssistantMessage(`old answer ${'a'.repeat(400)}`, { timestamp: 2 }),
  ];
}

function manualHistory(): SessionMessage[] {
  return [
    user('old goal'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
    user('latest question', 3),
    fauxAssistantMessage('latest answer', { timestamp: 4 }),
  ];
}

test('compacts content, preserves raw logs, and reuses then extends the private cache after restart', async (t) => {
  const { h, faux, config } = environment(t);
  config.cacheRetention = 'long';
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage(`summary ${summaryCalls(calls).length}`);
    return fauxAssistantMessage(mainCalls(calls).length === 2 ? 'y'.repeat(760) : 'answer');
  });
  const history = largeHistory();
  const oldAssistant = history[1];
  assert.ok(oldAssistant.role === 'assistant');
  oldAssistant.usage = {
    ...oldAssistant.usage,
    input: 1_000_000,
    totalTokens: 1_000_000,
  };
  const session = await save(config, history);
  const messagesPath = join(sessionDir(session.id), 'messages.jsonl');
  const eventsPath = join(sessionDir(session.id), 'events.jsonl');
  const originalMessages = readFileSync(messagesPath);
  const originalEvents = Buffer.from(
    `${JSON.stringify({ seq: 1, type: 'run_start', runId: 'old' })}\n`,
  );
  writeFileSync(eventsPath, originalEvents);

  await (await freshAgent(session)).prompt('first');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 1);
  assert.equal(summaryCalls(calls)[0].model, 'main');
  assert.equal(summaryCalls(calls)[0].reasoning, undefined);
  assert.equal(summaryCalls(calls)[0].sessionId, session.id);
  assert.equal(mainCalls(calls)[0].sessionId, session.id);
  assert.equal(summaryCalls(calls)[0].disableContinuation, true);
  assert.equal(summaryCalls(calls)[0].cacheRetention, 'none');
  assert.equal(mainCalls(calls)[0].cacheRetention, 'long');
  assert.deepEqual(
    summaryCalls(calls)[0].context.messages.map((message) => message.role),
    ['user'],
  );
  assert.ok(
    readFileSync(messagesPath).subarray(0, originalMessages.length).equals(originalMessages),
  );
  assert.ok(readFileSync(eventsPath).equals(originalEvents));
  assert.doesNotMatch(readFileSync(messagesPath, 'utf8'), /Summary of earlier conversation/);

  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  assert.equal(statSync(cachePath).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(sessionDir(session.id), { recursive: true })
      .map(String)
      .filter((name) => name.endsWith('.tmp')),
    [],
  );
  const firstCache = JSON.parse(readFileSync(cachePath, 'utf8'));

  await (await freshAgent(loadSession(session.id))).prompt('second');
  assert.equal(summaryCalls(calls).length, 1, 'large old usage must not cause another summary');
  assert.equal(mainCalls(calls).length, 2);
  assert.equal(mainCalls(calls)[1].sessionId, session.id);
  assert.equal(mainCalls(calls)[1].cacheRetention, 'long');
  const restarted = mainCalls(calls)[1].context;
  const estimate = estimateContextTokens(restarted);
  const retained = restarted.messages.find(
    (message) => message.role === 'assistant' && contentText(message.content) === 'answer',
  );
  assert.ok(retained && retained.role === 'assistant');
  assert.ok(estimate.tokens + 22 <= 225, 'a 22-token output request must retain its room');
  const rawRetained = h
    .messages(session.id)
    .find((message) => message.role === 'assistant' && contentText(message.content) === 'answer');
  assert.ok(rawRetained && rawRetained.role === 'assistant');
  assert.ok(rawRetained.usage.totalTokens > 0, 'raw history keeps its original usage');
  assert.equal(estimate.usageTokens, rawRetained.usage.totalTokens);

  await (await freshAgent(loadSession(session.id))).prompt('third');
  assert.equal(summaryCalls(calls).length, 2);
  assert.match(requestText(summaryCalls(calls)[1]), /Existing summary:\nsummary 1/);
  const extendedCache = JSON.parse(readFileSync(cachePath, 'utf8'));
  assert.ok(extendedCache.indices.length > firstCache.indices.length);
  assert.notEqual(extendedCache.hash, firstCache.hash);

  await (await freshAgent(loadSession(session.id))).prompt('fourth');
  assert.equal(summaryCalls(calls).length, 2, 'a short request reuses the extended cache');
  assert.equal(mainCalls(calls).length, 4);
  assert.ok(
    readFileSync(messagesPath).subarray(0, originalMessages.length).equals(originalMessages),
  );
  assert.ok(readFileSync(eventsPath).equals(originalEvents));
  assert.equal(h.messages(session.id).filter((message) => message.role === 'user').length, 5);
});

test('worker report senders stay in model and summary text while stored text stays plain', async (t) => {
  const { h, faux, config } = environment(t, 300, {
    retry: { maxRetries: 0 },
    compaction: { threshold: 0.75 },
  });
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'summary' : 'answer'),
  );
  const history: SessionMessage[] = [
    {
      role: 'user',
      content: [{ type: 'text', text: `done ${'u'.repeat(400)}` }],
      timestamp: 1,
      sender: { id: 'worker-1', reason: 'stop' },
    },
    fauxAssistantMessage(`old answer ${'a'.repeat(400)}`, { timestamp: 2 }),
  ];
  const session = await save(config, history);
  await (await freshAgent(session)).prompt('new goal');
  assert.equal(summaryCalls(calls).length, 1);
  assert.match(requestText(summaryCalls(calls)[0]), /\[worker worker-1 stop\] done /);
  assert.doesNotMatch(JSON.stringify(h.messages(session.id)[0]), /\[worker/);

  const manual = await save(config, [
    {
      role: 'user',
      content: [{ type: 'text', text: `done ${'u'.repeat(400)}` }],
      timestamp: 1,
      sender: { id: 'worker-1', reason: 'stop' },
    },
    fauxAssistantMessage(`old answer ${'a'.repeat(400)}`, { timestamp: 2 }),
    {
      role: 'user',
      content: [{ type: 'text', text: 'latest question' }],
      timestamp: 3,
    },
    fauxAssistantMessage('latest answer', { timestamp: 4 }),
  ]);
  assert.ok(await compactSession(manual.id, undefined, undefined, await createRuntime()));
  assert.equal(summaryCalls(calls).length, 2);
  assert.match(requestText(summaryCalls(calls)[1]), /\[worker worker-1 stop\] done /);
  assert.doesNotMatch(JSON.stringify(h.messages(manual.id)[0]), /\[worker/);
});

test('a legacy sidecar is ignored and the next summary uses extension data', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'new summary' : 'answer'),
  );
  const history = largeHistory();
  const session = await save(config, history);
  const indices = [0, 1];
  const hash = createHash('sha256')
    .update(JSON.stringify(indices.map((index) => [index, history[index]])))
    .digest('hex');
  const legacy = join(sessionDir(session.id), 'compaction.json');
  writeFileSync(
    legacy,
    JSON.stringify({ version: 1, indices, hash, summary: 'old sidecar', time: Date.now() }),
  );

  await (await freshAgent(session)).prompt('goal');

  assert.equal(summaryCalls(calls).length, 1);
  assert.match(requestText(mainCalls(calls)[0]), /new summary/);
  assert.doesNotMatch(requestText(mainCalls(calls)[0]), /old sidecar/);
  assert.equal(JSON.parse(readFileSync(legacy, 'utf8')).summary, 'old sidecar');
  const current = join(sessionDir(session.id), 'extension-data/compaction.json');
  assert.equal(JSON.parse(readFileSync(current, 'utf8')).summary, 'new summary');
});

for (const kind of ['system prompt', 'tools', 'transformed messages'] as const) {
  test(`preflight estimates the ${kind}`, async (t) => {
    const { h, faux, config } = environment(t, 500);
    if (kind === 'system prompt') config.systemPrompt = 's'.repeat(1200);
    if (kind === 'tools') {
      config.tools = ['big'];
      h.extension(
        'zz-compaction-test.mjs',
        `export default api => api.registerTool({
        name: 'big', label: 'Big', description: ${JSON.stringify('t'.repeat(1000))},
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [], details: {} }),
      });`,
      );
    }
    if (kind === 'transformed messages') {
      h.extension(
        'zz-compaction-test.mjs',
        `export default api => api.on('transformContext', messages => [
        ...messages.slice(0, -1),
        { role: 'user', content: [{ type: 'text', text: ${JSON.stringify('x'.repeat(1000))} }], timestamp: 999 },
        messages.at(-1),
      ]);`,
      );
    }
    const calls = script(faux, (call) => fauxAssistantMessage(isSummary(call) ? 's' : 'answer'));
    const session = await save(config, [
      user('old '.repeat(40)),
      fauxAssistantMessage('answer '.repeat(40), { timestamp: 2 }),
    ]);
    await (await freshAgent(session)).prompt('new goal');
    assert.equal(summaryCalls(calls).length, 1);
    assert.equal(mainCalls(calls).length, 1);
    assert.equal(
      summaryCalls(calls)[0].context.messages.some((message) => message.role === 'system'),
      false,
    );
    assert.match(requestText(mainCalls(calls)[0]), /Summary of earlier conversation/);
  });
}

for (const [window, threshold, budget] of [
  [32000, undefined, 24000],
  [128000, undefined, 111616],
  [200000, undefined, 180000],
  [1000000, undefined, 900000],
  [200000, 0.5, 100000],
  [200000, 1, 183616],
  [1000000, 400000, 400000],
  [200000, 400000, 183616],
] as const) {
  const description =
    threshold === undefined
      ? 'the default'
      : threshold <= 1
        ? `a ${threshold * 100}%`
        : `a ${threshold}-token`;
  test(`a ${window} window with ${description} threshold compacts above ${budget} tokens`, async (t) => {
    const { faux, config } = environment(
      t,
      window,
      threshold === undefined ? undefined : { compaction: { threshold } },
      [],
      true,
    );
    const calls = script(faux, (call) =>
      fauxAssistantMessage(isSummary(call) ? 'summary' : 'answer'),
    );
    async function send(size: number) {
      calls.length = 0;
      await (await freshAgent(await save(config, [user('x'.repeat(size * 3.5))]))).prompt('goal');
      return estimateContextTokens(mainCalls(calls)[0].context).tokens;
    }
    const overhead = (await send(1)) - 1;
    assert.equal(await send(budget - overhead), budget);
    assert.equal(summaryCalls(calls).length, 0);
    await send(budget - overhead + 1);
    assert.equal(summaryCalls(calls).length, 1);
  });
}

test('preflight uses the latest provider usage', async (t) => {
  const { faux, config } = environment(t, 1000, undefined, [], true);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'summary' : 'answer'),
  );
  const previous = fauxAssistantMessage('old answer', { timestamp: 2 });
  assert.ok(previous.role === 'assistant');
  previous.usage = {
    ...previous.usage,
    input: 900,
    cacheRead: 50,
    totalTokens: 950,
  };
  const session = await save(config, [user(`old ${'u'.repeat(2200)}`), previous]);
  await (await freshAgent(session)).prompt('goal');
  await (await freshAgent(loadSession(session.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 2);
  assert.match(requestText(mainCalls(calls)[1]), /Summary of earlier conversation/);
});

function setUsage(messages: readonly { role: string }[], totalTokens: number) {
  const last = messages.at(-1) as AssistantMessage;
  assert.equal(last.role, 'assistant');
  last.usage = { ...last.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens };
}

function readMessages(id: string): SessionMessage[] {
  return readFileSync(join(sessionDir(id), 'messages.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function writeMessages(id: string, messages: SessionMessage[]) {
  writeFileSync(
    join(sessionDir(id), 'messages.jsonl'),
    messages.map((message) => `${JSON.stringify(message)}\n`).join(''),
  );
}

for (const restart of [false, true]) {
  test(`usage reported after a compaction triggers the next summary${restart ? ' after a restart' : ''}`, async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, (call) =>
      fauxAssistantMessage(isSummary(call) ? 'summary' : 'a'.repeat(500)),
    );
    const session = await save(config, largeHistory());
    let agent = await freshAgent(session);
    await agent.prompt('first');
    assert.equal(summaryCalls(calls).length, 1);
    if (restart) {
      const messages = readMessages(session.id);
      setUsage(messages, 290);
      writeMessages(session.id, messages);
      agent = await freshAgent(loadSession(session.id));
    } else setUsage(agent.state.messages, 290);
    await agent.prompt('second');
    assert.equal(summaryCalls(calls).length, 2);
    assert.match(requestText(summaryCalls(calls)[1]), /first\n\nassistant:\na{500}/);
    assert.equal(mainCalls(calls).length, 2);
  });
}

test('each new summary ignores usage reported before it', async (t) => {
  const { faux, config } = environment(t);
  let now = 1000;
  t.mock.method(Date, 'now', () => ++now);
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    return fauxAssistantMessage(mainCalls(calls).length === 2 ? 'short' : 'a'.repeat(500));
  });
  const agent = await freshAgent(await save(config, largeHistory()));
  await agent.prompt('first');
  await agent.prompt('second');
  assert.equal(summaryCalls(calls).length, 1);
  setUsage(agent.state.messages, 290);
  await agent.prompt('third');
  assert.equal(summaryCalls(calls).length, 2);
  assert.match(requestText(mainCalls(calls)[2]), /second\nshort\nthird/);
  // Without usage on this answer, only the one from before the summary could count.
  setUsage(agent.state.messages, 0);
  await agent.prompt('fourth');
  assert.equal(summaryCalls(calls).length, 2);
  assert.equal(mainCalls(calls).length, 4);
});

test('a malformed cache does not block a request that fits', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, () => fauxAssistantMessage('answer'));
  const session = await save(config, [user('small history')]);
  mkdirSync(join(sessionDir(session.id), 'extension-data'), { recursive: true });
  writeFileSync(
    join(sessionDir(session.id), 'extension-data/compaction.json'),
    '{"version":1,"indices":null,"hash":"bad","summary":"bad"}',
  );
  const agent = await freshAgent(session);
  await agent.prompt('goal');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.errorMessage, undefined);
  assert.equal(summaryCalls(calls).length, 0);
  assert.match(requestText(mainCalls(calls)[0]), /small history\ngoal/);
});

for (const [name, patch] of [
  ['no indices', { indices: [], hash: createHash('sha256').update('[]').digest('hex') }],
  ['a non-integer index', { indices: ['1'] }],
  ['a non-string hash', { hash: 1 }],
  ['a non-string summary', { summary: 1 }],
  ['a non-number time', { time: 'now' }],
  ['a missing time', { time: undefined }],
] as const) {
  test(`a cache with ${name} is treated as absent`, async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, (call) =>
      fauxAssistantMessage(isSummary(call) ? 'summary' : 'answer'),
    );
    const session = await save(config, largeHistory());
    await (await freshAgent(session)).prompt('first');
    const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
    const cache = JSON.parse(readFileSync(cachePath, 'utf8'));
    writeFileSync(cachePath, JSON.stringify({ ...cache, ...patch }));
    await (await freshAgent(loadSession(session.id))).prompt('second');
    assert.equal(summaryCalls(calls).length, 2);
    assert.match(requestText(summaryCalls(calls)[1]), /^Summarize these/);
    assert.equal(mainCalls(calls).length, 2);
  });
}

test('usage still counts after an edit removes messages that the summary does not cover', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'summary' : 'a'.repeat(500)),
  );
  const recent = [1, 2, 3].flatMap(() => [
    user('q', 3),
    fauxAssistantMessage('r', { timestamp: 4 }),
  ]);
  const session = await save(config, [...largeHistory(), ...recent]);
  await (await freshAgent(session)).prompt('removed');
  assert.equal(summaryCalls(calls).length, 1);
  writeMessages(session.id, readMessages(session.id).slice(0, 2));
  const agent = await freshAgent(loadSession(session.id));
  await agent.prompt('first');
  assert.equal(summaryCalls(calls).length, 1);
  setUsage(agent.state.messages, 290);
  await agent.prompt('second');
  assert.equal(summaryCalls(calls).length, 2);
});

test('high usage with nothing new to cover does not repeat the summary', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'summary' : 'answer'),
  );
  const session = await save(config, largeHistory());
  const agent = await freshAgent(session);
  await agent.prompt('first');
  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  const before = readFileSync(cachePath);
  for (const text of ['second', 'third', 'fourth']) {
    setUsage(agent.state.messages, 290);
    await agent.prompt(text);
  }
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 4);
  assert.match(requestText(mainCalls(calls)[3]), /summary\nfirst\nanswer\nsecond/);
  assert.ok(readFileSync(cachePath).equals(before));
});

test('a long turn keeps its goal and cuts only complete tool exchanges', async (t) => {
  const { faux, config } = environment(t, 400);
  const calls = script(faux, (call) => fauxAssistantMessage(isSummary(call) ? 'summary' : 'done'));
  const session = await save(config, [
    user('KEEP_THIS_GOAL'),
    toolExchange('old', 2),
    result('old', 'x'.repeat(1100), 3),
    toolExchange('recent', 4),
    result('recent', 'small result', 5),
  ]);
  const path = join(sessionDir(session.id), 'messages.jsonl');
  const before = readFileSync(path);
  const agent = await freshAgent(session);
  await agent.continue();
  assert.equal(summaryCalls(calls).length, 1);
  const request = mainCalls(calls)[0].context.messages;
  assert.match(requestText(mainCalls(calls)[0]), /KEEP_THIS_GOAL/);
  const callsInRequest = request.flatMap((message) =>
    message.role === 'assistant'
      ? message.content.flatMap((block) => (block.type === 'toolCall' ? [block.id] : []))
      : [],
  );
  const resultsInRequest = request.flatMap((message) =>
    message.role === 'toolResult' ? [message.toolCallId] : [],
  );
  assert.deepEqual(callsInRequest, ['recent']);
  assert.deepEqual(resultsInRequest, ['recent']);
  assert.ok(readFileSync(path).subarray(0, before.length).equals(before));
});

test('covered-message edits invalidate the cache and clear removes it', async (t) => {
  const { h, faux, config } = environment(t);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? `summary ${summaryCalls(calls).length}` : 'answer'),
  );
  const session = await save(config, largeHistory());
  await (await freshAgent(session)).prompt('first');
  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  const first = JSON.parse(readFileSync(cachePath, 'utf8'));
  const messagesPath = join(sessionDir(session.id), 'messages.jsonl');
  const messages = readFileSync(messagesPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  messages[0].content[0].text += ' edited';
  writeFileSync(messagesPath, messages.map((message) => `${JSON.stringify(message)}\n`).join(''));

  await (await freshAgent(loadSession(session.id))).prompt('second');
  assert.equal(summaryCalls(calls).length, 2);
  const second = JSON.parse(readFileSync(cachePath, 'utf8'));
  assert.notEqual(second.hash, first.hash);
  await clear(session.id);
  assert.equal(existsSync(cachePath), false);
  assert.equal(readFileSync(messagesPath, 'utf8'), '');
  assert.ok(h.events(session.id).some((event) => event.type === 'clear'));
});

test('a saved assistant id does not invalidate the compaction cache', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? `summary ${summaryCalls(calls).length}` : 'answer'),
  );
  const session = await save(config, largeHistory());
  await (await freshAgent(session)).prompt('first');
  assert.equal(summaryCalls(calls).length, 1);
  const messages = readMessages(session.id);
  for (const [index, message] of messages.entries())
    if (message.role === 'assistant') message.id = `saved-${index}`;
  writeMessages(session.id, messages);
  await (await freshAgent(loadSession(session.id))).prompt('second');
  assert.equal(summaryCalls(calls).length, 1);
});

for (const [name, text, usage] of [
  ['a stale cache does not compact a raw history that fits', 'x'.repeat(250), undefined],
  ['a stale cache with outdated usage does not block a small raw history', 'tiny', 290],
] as const) {
  test(name, async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, (call) =>
      fauxAssistantMessage(isSummary(call) ? 'summary' : 'answer'),
    );
    const session = await save(config, largeHistory());
    await (await freshAgent(session)).prompt('first');
    assert.equal(summaryCalls(calls).length, 1);
    const messagesPath = join(sessionDir(session.id), 'messages.jsonl');
    const messages = readFileSync(messagesPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    for (const message of messages.slice(0, 2)) message.content[0].text = text;
    if (usage) messages.at(-1).usage.totalTokens = usage;
    writeFileSync(messagesPath, messages.map((message) => `${JSON.stringify(message)}\n`).join(''));

    const agent = await freshAgent(loadSession(session.id));
    await agent.prompt('second');
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.errorMessage, undefined);
    assert.equal(summaryCalls(calls).length, 1);
    assert.equal(mainCalls(calls).length, 2);
    assert.deepEqual(
      mainCalls(calls)[1]
        .context.messages.filter((message) => message.role !== 'system')
        .map((message) => contentText(message.content)),
      [text, text, 'first', 'answer', 'second'],
    );
  });
}

test('run compacts in memory only, without tools in the summary or repeated tool execution', async (t) => {
  const { h, faux, config, project } = environment(t, 400);
  const marker = join(project, 'tool-runs');
  config.tools = ['echo'];
  h.extension(
    'zz-compaction-test.mjs',
    `import { appendFileSync } from 'node:fs';
let runs = 0;
export default api => api.registerTool({
  name: 'echo', label: 'Echo', description: 'Echo', parameters: { type: 'object', properties: {} },
  execute: async () => {
    const run = ++runs;
    appendFileSync(${JSON.stringify(marker)}, 'x');
    return { content: [{ type: 'text', text: run === 1 ? 'o'.repeat(900) : 'r'.repeat(120) }], details: {} };
  },
});`,
  );
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    const attempt = mainCalls(calls).length;
    if (attempt === 1) return toolExchange('old', 2);
    if (attempt === 2) return toolExchange('recent', 4);
    return fauxAssistantMessage('done');
  });

  assert.equal(await run(config, 'goal', await createRuntime()), 'done');
  assert.equal(mainCalls(calls).length, 3);
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(summaryCalls(calls)[0].toolChoice, 'none');
  assert.equal(summaryCalls(calls)[0].disableContinuation, true);
  assert.equal(summaryCalls(calls)[0].cacheRetention, 'none');
  assert.ok(summaryCalls(calls)[0].sessionId);
  assert.equal(summaryCalls(calls)[0].sessionId, mainCalls(calls)[0].sessionId);
  assert.match(requestText(summaryCalls(calls)[0]), /o{900}/);
  assert.doesNotMatch(requestText(summaryCalls(calls)[0]), /r{120}/);
  assert.match(requestText(mainCalls(calls)[2]), /r{120}/);
  assert.equal(readFileSync(marker, 'utf8'), 'xx');
  const files = readdirSync(h.env.HOME, { recursive: true }).map(String);
  assert.equal(
    files.some((name) => name.includes('compaction.json') || name.endsWith('.tmp')),
    false,
  );
});

test('settings selects the summary model and thinking', async (t) => {
  const { faux, config } = environment(t, 300, {
    compaction: { model: 'faux/summary:high' },
  });
  const calls = script(faux, (call) =>
    fauxAssistantMessage(call.model === 'summary' ? 'configured summary' : 'answer'),
  );
  await (await freshAgent(await save(config, largeHistory()))).prompt('goal');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(summaryCalls(calls)[0].model, 'summary');
  assert.equal(summaryCalls(calls)[0].reasoning, 'high');
  assert.equal(summaryCalls(calls)[0].toolChoice, 'none');
  assert.ok((summaryCalls(calls)[0].maxTokens ?? 0) > 0);
  assert.deepEqual(
    summaryCalls(calls)[0].context.messages.map((message) => message.role),
    ['user'],
  );
  assert.equal(mainCalls(calls).length, 1);
  assert.match(requestText(mainCalls(calls)[0]), /configured summary/);
});

test('compaction threshold rejects invalid settings before dispatch', async (t) => {
  const { h, faux, config } = environment(t, 1000);
  script(faux, () => fauxAssistantMessage('must not run'));
  for (const threshold of [0, -1, 1.5, '50%', '0.5', 'abc', null]) {
    h.settings({ compaction: { threshold } });
    const agent = await freshAgent(await save(config, []));
    await agent.prompt('goal');
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.stopReason, 'error');
    assert.match(
      last.errorMessage ?? '',
      /Invalid settings: compaction\.threshold must be a fraction up to 1 or a whole token count/,
    );
  }
  assert.equal(faux.state.callCount, 0);
});

test('summary failure and oversized latest input fail clearly before a main request', async (t) => {
  await t.test('summary failure', async (t) => {
    const { faux, config } = environment(t, 300, {
      retry: { maxRetries: 0 },
      compaction: { model: 'faux/summary' },
    });
    const calls = script(faux, (call) =>
      isSummary(call) ? earlyError('summary broken') : fauxAssistantMessage('must not run'),
    );
    const agent = await freshAgent(await save(config, [...largeHistory(), ...largeHistory()]));
    await agent.prompt('goal');
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.stopReason, 'error');
    assert.match(last.errorMessage ?? '', /summary broken/);
    assert.equal(mainCalls(calls).length, 0);
  });

  await t.test('oversized latest input', async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, () => fauxAssistantMessage('must not run'));
    const agent = await freshAgent(await save(config, largeHistory()));
    await agent.prompt('x'.repeat(2000));
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.match(last.errorMessage ?? '', /Latest message and tool output too large/);
    assert.equal(calls.length, 0);
  });
});

test('a large window reuses one summary until the request is over budget', async (t) => {
  const { faux, config } = environment(t, 200000, undefined, [], true);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'summary' : 'a'.repeat(110000)),
  );
  const session = await save(config, [
    user('u'.repeat(500000)),
    user('u'.repeat(140000)),
    fauxAssistantMessage([], { timestamp: 3 }),
  ]);
  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  await (await freshAgent(session)).prompt('turn 1');
  assert.equal(summaryCalls(calls).length, 1);
  const first = readFileSync(cachePath);
  for (let turn = 2; turn <= 6; turn++) {
    await (await freshAgent(loadSession(session.id))).prompt(`turn ${turn}`);
    assert.equal(summaryCalls(calls).length, 1, `turn ${turn} fits`);
  }
  assert.ok(readFileSync(cachePath).equals(first));
  await (await freshAgent(loadSession(session.id))).prompt('turn 7');
  assert.equal(summaryCalls(calls).length, 2);
  assert.match(requestText(summaryCalls(calls)[1]), /Existing summary:\nsummary/);
  assert.equal(mainCalls(calls).length, 7);
});

test('a switch to a smaller window checks the saved summary against that window', async (t) => {
  const { faux, config } = environment(t, 200000, undefined, [], true);
  faux.models[1].contextWindow = 64000;
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'summary' : 'a'.repeat(100000)),
  );
  const session = await save(config, [
    user('u'.repeat(500000)),
    user('u'.repeat(140000)),
    fauxAssistantMessage([], { timestamp: 3 }),
  ]);
  await (await freshAgent(session)).prompt('first');
  await (await freshAgent(loadSession(session.id))).prompt('second');
  assert.equal(summaryCalls(calls).length, 1);
  await (await freshAgent({ ...loadSession(session.id), model: 'faux/summary' })).prompt('third');
  assert.equal(summaryCalls(calls).length, 2);
  assert.ok(estimateContextTokens(mainCalls(calls)[2].context).tokens <= 48000);
});

test('a forced overflow retry extends a valid cache that fits', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage(`summary ${summaryCalls(calls).length}`);
    return mainCalls(calls).length === 2 ? overflow() : fauxAssistantMessage('answer');
  });
  const session = await save(config, largeHistory());
  await (await freshAgent(session)).prompt('first');
  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  const first = JSON.parse(readFileSync(cachePath, 'utf8'));
  await (await freshAgent(loadSession(session.id))).prompt('second');
  assert.equal(summaryCalls(calls).length, 2);
  assert.equal(mainCalls(calls).length, 3);
  assert.match(requestText(mainCalls(calls)[1]), /summary 1/);
  assert.match(requestText(mainCalls(calls)[2]), /summary 2/);
  const second = JSON.parse(readFileSync(cachePath, 'utf8'));
  assert.equal(second.summary, 'summary 2');
  assert.ok(second.indices.length > first.indices.length);
});

test('a temporary summary error succeeds on retry', async (t) => {
  const { faux, config } = environment(t);
  const delays = mockBackoff(t);
  const calls = script(faux, (call) => {
    if (!isSummary(call)) return fauxAssistantMessage('answer');
    return summaryCalls(calls).length === 1
      ? earlyError('503 service unavailable')
      : fauxAssistantMessage('summary');
  });
  const session = await save(config, largeHistory());
  await (await freshAgent(session)).prompt('goal');
  assert.deepEqual(delays, [2000]);
  assert.equal(summaryCalls(calls).length, 2);
  assert.equal(mainCalls(calls).length, 1);
  assert.match(requestText(mainCalls(calls)[0]), /Summary of earlier conversation/);
  assert.ok(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')));
});

for (const [error, expected] of [
  ['503 service unavailable', [2000, 4000, 8000]],
  ['summary broken', [2000, 4000, 8000]],
] as const) {
  test(`raw history that still fits is sent after ${error}`, async (t) => {
    const { faux, config } = environment(t);
    const delays = mockBackoff(t);
    const warnings = captureWarnings(t);
    const calls = script(faux, (call) =>
      isSummary(call) ? earlyError(error) : fauxAssistantMessage('answer'),
    );
    const session = await save(config, largeHistory());
    const agent = await freshAgent(session);
    await agent.prompt('goal');
    assert.deepEqual(delays, expected);
    assert.equal(summaryCalls(calls).length, expected.length + 1);
    assert.equal(mainCalls(calls).length, 1);
    assert.match(requestText(mainCalls(calls)[0]), /u{400}\n.*a{400}\ngoal/s);
    const fallback = warnings.filter((line) => line.startsWith('slopq: compaction:'));
    assert.equal(fallback.length, 1);
    assert.match(fallback[0], new RegExp(`^slopq: compaction: .*${error}$`));
    assert.equal(
      warnings.filter((line) => line.startsWith('slopq: retry')).length,
      expected.length,
    );
    assert.equal(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')), false);

    await agent.prompt('next');
    assert.equal(summaryCalls(calls).length, 2 * (expected.length + 1), 'the summary is retried');
  });
}

for (const [size, fits] of [
  [760, true],
  [1200, false],
] as const) {
  test(`exhausted update retries ${fits ? 'send the saved summary' : 'fail when the request does not fit'}`, async (t) => {
    const { faux, config } = environment(t, 300, { compaction: { model: 'faux/summary' } });
    const delays = mockBackoff(t);
    const warnings = captureWarnings(t);
    const calls = script(faux, (call) => {
      if (!isSummary(call)) return fauxAssistantMessage('a'.repeat(size));
      return summaryCalls(calls).length === 1
        ? fauxAssistantMessage('saved summary')
        : earlyError('503 service unavailable');
    });
    const session = await save(config, largeHistory());
    await (await freshAgent(session)).prompt('first');
    const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
    const saved = readFileSync(cachePath);
    const agent = await freshAgent(loadSession(session.id));
    await agent.prompt('second');
    assert.deepEqual(delays, [2000, 4000, 8000]);
    assert.ok(readFileSync(cachePath).equals(saved));
    assert.equal(mainCalls(calls).length, fits ? 2 : 1);
    assert.equal(
      warnings.filter((line) => line.startsWith('slopq: compaction:')).length,
      fits ? 1 : 0,
    );
    assert.equal(warnings.filter((line) => line.startsWith('slopq: retry')).length, 3);
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    if (fits) {
      assert.match(requestText(mainCalls(calls)[1]), /saved summary\nfirst\na{760}\nsecond/);
    } else {
      assert.equal(last.stopReason, 'error');
      assert.match(last.errorMessage ?? '', /503 service unavailable/);
    }
  });
}

test('summary retries an unknown error with the configured backoff', async (t) => {
  const { faux, config } = environment(t, 300, {
    retry: { maxRetries: 2, baseDelayMs: 2000, maxDelayMs: 3000 },
    compaction: { model: 'faux/summary' },
  });
  const delays = mockBackoff(t);
  const warnings = captureWarnings(t);
  const calls = script(faux, (call) => {
    if (!isSummary(call)) return fauxAssistantMessage('answer');
    return summaryCalls(calls).length <= 2
      ? earlyError('odd summary gateway')
      : fauxAssistantMessage('summary');
  });
  const session = await save(config, largeHistory());
  const agent = await freshAgent(session);
  await agent.prompt('goal');
  assert.deepEqual(delays, [2000, 3000]);
  assert.equal(summaryCalls(calls).length, 3);
  assert.equal(mainCalls(calls).length, 1);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /attempt 1\/2 in 2000ms: odd summary gateway/);
  assert.match(warnings[1], /attempt 2\/2 in 3000ms: odd summary gateway/);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'stop');
  assert.ok(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')));
});

test('an empty summary for a request that still fits sends the raw history', async (t) => {
  const { faux, config } = environment(t);
  const warnings = captureWarnings(t);
  const notices: Notice[] = [];
  const calls = script(faux, (call) => fauxAssistantMessage(isSummary(call) ? ' ' : 'answer'));
  const session = await save(config, largeHistory());
  await (await freshAgent(session, undefined, (notice) => notices.push(notice))).prompt('goal');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 1);
  assert.match(requestText(mainCalls(calls)[0]), /old goal u{400}\nold answer a{400}\ngoal/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Model returned an empty compaction summary/);
  assert.deepEqual(
    notices.map((notice) => [notice.title, notice.state]),
    [
      ['Compaction', 'running'],
      ['Compaction', 'failed'],
    ],
  );
  assert.match(notices[1].text, /^Model returned an empty compaction summary$/);
  assert.equal(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')), false);
});

test('reusing a cached summary sends no compaction notice', async (t) => {
  const { faux, config } = environment(t);
  script(faux, (call) => fauxAssistantMessage(isSummary(call) ? 'summary' : 'answer'));
  const session = await save(config, largeHistory());
  const first: Notice[] = [];
  await (await freshAgent(session, undefined, (notice) => first.push(notice))).prompt('first');
  assert.deepEqual(
    first.map((notice) => notice.state),
    ['running', 'done'],
  );
  const reused: Notice[] = [];
  await (
    await freshAgent(loadSession(session.id), undefined, (notice) => reused.push(notice))
  ).prompt('second');
  assert.deepEqual(reused, []);
});

test('runner compaction writes the running notice before the summary resolves and done after', async (t) => {
  const { h, config } = environment(t);
  config.model = 'faux/faux-1';
  h.settings({ compaction: { threshold: 150 }, retry: { maxRetries: 0 } });
  const session = await save(config, largeHistory());
  const started = join(h.env.HOME, 'summary-started');
  const release = join(h.env.HOME, 'summary-release');
  h.preload(`import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { faux } from ${JSON.stringify(new URL('../../../../test/support/faux.ts', import.meta.url).href)};
    import { contentText, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve('@earendil-works/pi-ai'))};
    faux.setResponses([async (context) => {
      if (!contentText(context.messages[0].content).startsWith('Summarize these')) {
        return fauxAssistantMessage('answer');
      }
      writeFileSync(${JSON.stringify(started)}, '');
      while (!existsSync(${JSON.stringify(release)})) await sleep(10);
      return fauxAssistantMessage('runner summary');
    }]);`);
  const request = await send(session.id, 'goal');
  assert.ok(request);
  await until(() => existsSync(started));
  const running = h.events(session.id).filter((event) => event.type === 'notice');
  assert.equal(running.length, 1);
  assert.equal(running[0].title, 'Compaction');
  assert.equal(running[0].state, 'running');
  assert.match(running[0].text, /^~\d+ tokens$/);
  writeFileSync(release, '');
  await h.idle(session.id);
  const notices = h.events(session.id).filter((event) => event.type === 'notice');
  assert.deepEqual(
    notices.map((event) => [event.title, event.state]),
    [
      ['Compaction', 'running'],
      ['Compaction', 'done'],
    ],
  );
  assert.ok(notices[0].id);
  assert.equal(notices[1].id, notices[0].id);
  assert.match(notices[1].text, /^~\d+ to ~\d+ tokens$/);
});

test('a failed summary in a forced overflow retry ends with the summary error', async (t) => {
  const { faux, config } = environment(t, 300, { retry: { maxRetries: 0 } });
  const warnings = captureWarnings(t);
  const calls = script(faux, (call) =>
    isSummary(call) ? earlyError('summary broken') : overflow(),
  );
  const agent = await freshAgent(
    await save(config, [user('small history'), fauxAssistantMessage([], { timestamp: 2 })]),
  );
  await agent.prompt('goal');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /^summary broken$/);
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 1);
  assert.deepEqual(warnings, []);
});

test('a failed cache write ends the turn instead of falling back', async (t) => {
  if (process.getuid?.() === 0) return;
  const { faux, config } = environment(t);
  const warnings = captureWarnings(t);
  const notices: Notice[] = [];
  const calls = script(faux, () => fauxAssistantMessage('summary'));
  const session = await save(config, largeHistory());
  const agent = await freshAgent(session, undefined, (notice) => notices.push(notice));
  const dir = join(sessionDir(session.id), 'extension-data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'compaction.json'), '{broken');
  chmodSync(dir, 0o500);
  try {
    await agent.prompt('goal');
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.stopReason, 'error');
    assert.equal(summaryCalls(calls).length, 1);
    assert.equal(mainCalls(calls).length, 0);
    assert.deepEqual(
      notices.map((notice) => notice.state),
      ['running'],
    );
    assert.deepEqual(warnings, []);
  } finally {
    chmodSync(dir, 0o700);
  }
});

test('abort during the summary backoff ends the run as aborted', async (t) => {
  const { faux, config } = environment(t);
  const delays = mockBackoff(t, true);
  const warnings = captureWarnings(t);
  const calls = script(faux, (call) =>
    isSummary(call) ? earlyError('503 service unavailable') : fauxAssistantMessage('must not run'),
  );
  const agent = await freshAgent(await save(config, largeHistory()));
  t.after(() => agent.abort());
  const prompting = agent.prompt('goal');
  await until(() => delays.length === 1);
  agent.abort();
  await prompting;
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'aborted');
  assert.equal(calls.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^slopq: retry attempt 1\/3 in 2000ms: 503 service unavailable$/);
});

test('abort cancels the direct summary call', async (t) => {
  const { faux, config } = environment(t);
  let started = false;
  const calls = script(faux, (call) => {
    if (!isSummary(call)) return fauxAssistantMessage('must not run');
    return new Promise<AssistantMessage>((resolve) => {
      call.signal?.addEventListener(
        'abort',
        () => resolve(fauxAssistantMessage([], { stopReason: 'aborted' })),
        { once: true },
      );
      started = true;
    });
  });
  const agent = await freshAgent(await save(config, largeHistory()));
  t.after(() => agent.abort());
  const prompting = agent.prompt('goal');
  await until(() => started);
  agent.abort();
  await prompting;
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'aborted');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 0);
});

test('early overflow compacts and retries once without duplicating saved messages', async (t) => {
  const { h, faux, config } = environment(t);
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    return mainCalls(calls).length === 1 ? overflow() : fauxAssistantMessage('answer');
  });
  const session = await save(config, [
    user('old goal'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
  ]);
  const events: AgentEvent[] = [];
  await (
    await freshAgent(session, (event) => {
      events.push(event);
    })
  ).prompt('new goal');
  assert.equal(mainCalls(calls).length, 2);
  assert.equal(summaryCalls(calls).length, 1);
  const saved = h.messages(session.id);
  assert.equal(
    saved.filter(
      (message) => message.role === 'user' && contentText(message.content) === 'new goal',
    ).length,
    1,
  );
  assert.equal(
    saved.filter((message) => message.role === 'assistant' && message.stopReason === 'error')
      .length,
    0,
  );
  assert.equal(
    events.filter((event) => event.type === 'message_end' && event.message.role === 'assistant')
      .length,
    1,
  );
});

test('an unknown error followed by overflow still compacts and succeeds', async (t) => {
  const { h, faux, config } = environment(t, 300, {
    retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
  });
  captureWarnings(t);
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    const attempt = mainCalls(calls).length;
    if (attempt === 1) return earlyError('odd gateway blip');
    if (attempt === 2) return overflow();
    return fauxAssistantMessage('answer');
  });
  const session = await save(config, [
    user('old goal'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
  ]);
  const agent = await freshAgent(session);
  await agent.prompt('new goal');
  assert.equal(mainCalls(calls).length, 3);
  assert.equal(summaryCalls(calls).length, 1);
  assert.match(requestText(mainCalls(calls)[2]), /Summary of earlier conversation/);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(contentText(last.content), 'answer');
  assert.equal(
    h
      .messages(session.id)
      .filter((message) => message.role === 'assistant' && message.stopReason === 'error').length,
    0,
  );
});

test('repeated overflow stops after the single retry', async (t) => {
  const { h, faux, config } = environment(t);
  const calls = script(faux, (call) =>
    isSummary(call) ? fauxAssistantMessage('summary') : overflow(),
  );
  const session = await save(config, [
    user('old goal'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
  ]);
  const agent = await freshAgent(session);
  await agent.prompt('new goal');
  assert.equal(mainCalls(calls).length, 2);
  assert.equal(summaryCalls(calls).length, 1);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'error');
  assert.equal(
    h
      .messages(session.id)
      .filter((message) => message.role === 'assistant' && message.stopReason === 'error').length,
    1,
  );
});

for (const [name, content] of [
  ['text', [fauxText('partial')]],
  ['thinking', [fauxThinking('private')]],
  ['tool call', [fauxToolCall('echo', { text: 'partial' })]],
  ['signed text', [{ ...fauxText(''), textSignature: 'text-signature' }]],
  ['signed thinking', [{ ...fauxThinking(''), thinkingSignature: 'thinking-signature' }]],
  ['redacted-only thinking', [{ ...fauxThinking(''), redacted: true }]],
] as const) {
  test(`overflow after partial ${name} is not retried`, async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, (call) =>
      isSummary(call)
        ? fauxAssistantMessage('must not summarize')
        : fauxAssistantMessage([...content], {
            stopReason: 'error',
            errorMessage: 'prompt is too long: 999 tokens > 100 maximum',
          }),
    );
    const session = await save(config, [
      user('old goal'),
      fauxAssistantMessage('old answer', { timestamp: 2 }),
    ]);
    const events: AgentEvent[] = [];
    const agent = await freshAgent(session, (event) => {
      events.push(event);
    });
    await agent.prompt('new goal');
    assert.equal(mainCalls(calls).length, 1);
    assert.equal(summaryCalls(calls).length, 0);
    assert.ok(events.some((event) => event.type === 'message_update'));
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.stopReason, 'error');
  });
}

for (const [name, message] of [
  [
    'abort',
    fauxAssistantMessage([], { stopReason: 'aborted', errorMessage: 'prompt is too long' }),
  ],
  ['throttling', earlyError('rate limit: too many tokens')],
  ['other error', earlyError('server broken')],
  ['normal length', fauxAssistantMessage([], { stopReason: 'length' })],
] as const) {
  test(`${name} is not an early overflow retry`, async (t) => {
    const settings =
      name === 'throttling' || name === 'other error' ? { retry: { maxRetries: 0 } } : undefined;
    const { faux, config } = environment(t, 300, settings);
    const calls = script(faux, () => message);
    const session = await save(config, [
      user('old goal'),
      fauxAssistantMessage('old answer', { timestamp: 2 }),
    ]);
    const agent = await freshAgent(session);
    await agent.prompt('new goal');
    assert.equal(calls.length, 1);
    assert.equal(mainCalls(calls).length, 1);
  });
}

for (const [reason, expected] of [
  ['length', 2],
  ['stop', 1],
] as const) {
  test(`zero-output ${reason} ${reason === 'length' ? 'retries once' : 'is not retried'}`, async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, (call) =>
      isSummary(call)
        ? fauxAssistantMessage('summary')
        : fauxAssistantMessage([], { stopReason: reason }),
    );
    const original = faux.provider.streamSimple.bind(faux.provider);
    t.mock.method(
      faux.provider,
      'streamSimple',
      (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
        const stream = original(model, context, options);
        if (isSummaryContext(context)) return stream;
        return mapEvents(model, stream, options, (event) => {
          if (event.type !== 'done') return event;
          const message = {
            ...event.message,
            usage: { ...event.message.usage, input: model.contextWindow, output: 0 },
          };
          return { ...event, message };
        });
      },
    );
    const session = await save(config, [
      user('old goal'),
      fauxAssistantMessage('old answer', { timestamp: 2 }),
    ]);
    const agent = await freshAgent(session);
    await agent.prompt('new goal');
    assert.equal(mainCalls(calls).length, expected);
    assert.equal(summaryCalls(calls).length, expected - 1);
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.stopReason, reason);
  });
}

test('retry after a tool step does not repeat the user message or tool execution', async (t) => {
  const { h, faux, config, project } = environment(t);
  const marker = join(project, 'tool-runs');
  config.tools = ['echo'];
  h.extension('zz-compaction-test.mjs', echoTool(marker));
  const calls = script(faux, (current) => {
    if (isSummary(current)) return fauxAssistantMessage('summary');
    const attempt = mainCalls(calls).length;
    if (attempt === 1) return toolExchange('once', 2);
    if (attempt === 2) return overflow();
    const activeResult = current.context.messages.some(
      (message) => message.role === 'toolResult' && message.toolCallId === 'once',
    );
    return activeResult ? fauxAssistantMessage('done') : toolExchange('once', 4);
  });
  const session = await save(config, [
    user('old goal'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
  ]);
  const events: AgentEvent[] = [];
  await (
    await freshAgent(session, (event) => {
      events.push(event);
    })
  ).prompt('goal');
  assert.equal(mainCalls(calls).length, 3);
  assert.equal(summaryCalls(calls).length, 1);
  const retry = mainCalls(calls)[2].context.messages;
  assert.ok(
    retry.some(
      (message) =>
        message.role === 'assistant' &&
        message.content.some((block) => block.type === 'toolCall' && block.id === 'once'),
    ),
    'the retry keeps the matched tool call',
  );
  assert.ok(
    retry.some((message) => message.role === 'toolResult' && message.toolCallId === 'once'),
    'the retry keeps the matched tool result',
  );
  assert.equal(readFileSync(marker, 'utf8'), 'x');
  assert.deepEqual(
    h.messages(session.id).map((message) => message.role),
    ['user', 'assistant', 'user', 'assistant', 'toolResult', 'assistant'],
  );
  assert.equal(events.filter((event) => event.type === 'tool_execution_start').length, 1);
});

test('first tokens from the retry arrive live and the failed start is suppressed', async (t) => {
  const { faux, config } = environment(t);
  faux.setResponses([fauxAssistantMessage('summary')]);
  const original = faux.provider.streamSimple.bind(faux.provider);
  let main = 0;
  let openFirst!: () => void;
  let openSecond!: () => void;
  const first = new Promise<void>((resolve) => (openFirst = resolve));
  const second = new Promise<void>((resolve) => (openSecond = resolve));
  t.mock.method(
    faux.provider,
    'streamSimple',
    (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
      if (isSummaryContext(context)) return original(model, context, options);
      main++;
      if (main === 1) {
        return generatedStream(model, options, async function* () {
          const error = overflow();
          yield { type: 'start', partial: { ...error, content: [], stopReason: 'pending' } };
          yield { type: 'error', reason: 'error', error };
        });
      }
      return generatedStream(model, options, async function* () {
        const final = fauxAssistantMessage('live');
        const partial: AssistantMessage = { ...final, content: [], stopReason: 'pending' };
        yield { type: 'start', partial };
        partial.content = [{ type: 'text', text: '' }];
        yield { type: 'text_start', contentIndex: 0, partial };
        await first;
        partial.content = [{ type: 'text', text: 'live' }];
        yield { type: 'text_delta', contentIndex: 0, delta: 'live', partial };
        await second;
        yield { type: 'text_end', contentIndex: 0, content: 'live', partial };
        yield { type: 'done', reason: 'stop', message: final };
      });
    },
  );
  const session = await save(config, [
    user('old goal'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
  ]);
  const events: AgentEvent[] = [];
  const agent = await freshAgent(session, (event) => {
    events.push(event);
  });
  t.after(() => {
    openFirst();
    openSecond();
    agent.abort();
  });
  const prompting = agent.prompt('new goal');
  await until(() => main === 2);
  assert.equal(
    events.some((event) => event.type === 'message_start' && event.message.role === 'assistant'),
    false,
  );
  openFirst();
  await until(() =>
    events.some(
      (event) =>
        event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta',
    ),
  );
  assert.equal(
    events.some((event) => event.type === 'message_end' && event.message.role === 'assistant'),
    false,
  );
  openSecond();
  await prompting;
  assert.equal(main, 2);
  assert.equal(
    events.filter((event) => event.type === 'message_end' && event.message.role === 'assistant')
      .length,
    1,
  );
});

test('combo fallback after automatic compaction preserves raw history', async (t) => {
  const other = fauxProvider({ provider: 'other', models: [{ id: 'first', contextWindow: 300 }] });
  const { h, faux, config } = environment(
    t,
    300,
    {
      combo: { models: { cheap: ['other/first', 'faux/main'] } },
      compaction: { model: 'faux/summary' },
    },
    [other.provider],
  );
  config.model = 'combo/cheap';
  const first = script(other, () => earlyError('member unavailable'));
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'old context' : 'backup answer'),
  );
  const history = largeHistory();
  const session = await save(config, history);
  const path = join(sessionDir(session.id), 'messages.jsonl');
  const original = readFileSync(path);

  await (await freshAgent(session)).prompt('new goal');

  assert.equal(first.length, 1);
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(calls[0].model, 'summary');
  assert.equal(mainCalls(calls).length, 1);
  for (const call of [first[0], calls[1]]) {
    const text = requestText(call);
    assert.match(text, /old context/);
    assert.match(text, /new goal/);
    assert.doesNotMatch(text, /old goal|old answer/);
  }
  assert.deepEqual(readFileSync(path).subarray(0, original.length), original);
  const appended = h.messages(session.id).slice(history.length);
  assert.equal(appended.length, 2);
  const [goal, answer] = appended;
  assert.equal(goal.role, 'user');
  assert.equal(contentText(goal.content), 'new goal');
  assert.ok(answer.role === 'assistant');
  assert.equal(answer.provider, 'faux');
  assert.equal(answer.model, 'main');
  assert.equal(answer.stopReason, 'stop');
  assert.equal(contentText(answer.content), 'backup answer');
});

test('a combo uses the same overflow retry path without member fallback', async (t) => {
  const other = fauxProvider({ provider: 'other', models: [{ id: 'other', contextWindow: 300 }] });
  other.setResponses([fauxAssistantMessage('must not run')]);
  const { faux, config } = environment(
    t,
    300,
    { combo: { models: { cheap: ['faux/main', 'other/other'] } } },
    [other.provider],
  );
  config.model = 'combo/cheap';
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    return mainCalls(calls).length === 1 ? overflow() : fauxAssistantMessage('combo answer');
  });
  const agent = await freshAgent(
    await save(config, [user('old goal'), fauxAssistantMessage('old answer', { timestamp: 2 })]),
  );
  await agent.prompt('new goal');
  assert.equal(mainCalls(calls).length, 2);
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(other.state.callCount, 0);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(contentText(last.content), 'combo answer');
});

test('a combo with no members and an infinite window keeps its own error', async (t) => {
  const { faux, config } = environment(t, 300, {
    combo: { models: { cheap: ['missing/a', 'also-missing/b'] } },
  });
  config.model = 'combo/cheap';
  const calls = script(faux, () => fauxAssistantMessage('must not run'));
  const session = await save(config, []);
  const agent = await freshAgent(session);
  await agent.prompt('goal');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /Combo cheap has no available members/);
  assert.match(last.errorMessage ?? '', /missing\/a/);
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')), false);
});

function imageHistory(text = 'old goal'): SessionMessage[] {
  return [
    {
      role: 'user',
      content: [
        { type: 'text', text },
        { type: 'image', mimeType: 'image/png', data: 'a'.repeat(2000) },
      ],
      timestamp: 1,
    },
    fauxAssistantMessage('old answer', { timestamp: 2 }),
  ];
}

test('summary input omits bulky metadata and output fits the selected model', async (t) => {
  const { faux, config } = environment(t, 1000, {
    compaction: { model: 'faux/summary' },
  });
  const selected = faux.models.find((model) => model.id === 'summary');
  assert.ok(selected);
  selected.contextWindow = 8192;
  selected.maxTokens = 50;
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'short summary' : 'answer'),
  );
  await (await freshAgent(await save(config, imageHistory()))).prompt('goal');
  assert.equal(summaryCalls(calls).length, 1);
  const call = summaryCalls(calls)[0];
  const input = estimateContextTokens(call.context).tokens;
  assert.ok(input > 0 && input < 8192);
  assert.equal(call.maxTokens, 50);
  assert.ok(input + (call.maxTokens ?? 0) <= 8192);
  assert.match(requestText(call), /old goal/);
  assert.match(requestText(call), /old answer/);
  assert.doesNotMatch(requestText(call), /a{100}/);
});

test('a tiny summary window uses the real clamp and rejects a truncated response', async (t) => {
  const { faux, config } = environment(t, 1000, {
    compaction: { model: 'faux/summary' },
  });
  const selected = faux.models.find((model) => model.id === 'summary');
  assert.ok(selected);
  selected.contextWindow = 300;
  selected.maxTokens = 50;
  const calls = script(faux, (call) =>
    isSummary(call)
      ? fauxAssistantMessage('truncated', { stopReason: 'length' })
      : fauxAssistantMessage('must not run'),
  );
  const agent = await freshAgent(await save(config, imageHistory()));
  await agent.prompt('goal');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(summaryCalls(calls)[0].maxTokens, 1);
  assert.equal(mainCalls(calls).length, 0);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /stopped early: length/);
});

test('summary prompts skip aborted tool calls and errored assistant output', async (t) => {
  const { faux, config } = environment(t, 1000);
  const session = await save(config, [
    user('try a write'),
    fauxAssistantMessage(fauxToolCall('write', { path: 'unfinished' }), { stopReason: 'aborted' }),
    user('try again'),
    fauxAssistantMessage('partial reply', { stopReason: 'error' }),
    ...imageHistory(),
  ]);
  const calls = script(faux, () => fauxAssistantMessage('ok'));
  await (await freshAgent(session)).prompt('continue');
  const prompt = requestText(summaryCalls(calls)[0]);
  assert.match(prompt, /try a write.*try again.*old answer/s);
  assert.doesNotMatch(prompt, /Tool call|unfinished|partial reply/);
});

test('summary prompts omit private blocks on creation and update', async (t) => {
  const summaryProvider = fauxProvider({
    provider: 'private',
    models: [{ id: 'summary', contextWindow: 8192, maxTokens: 200 }],
  });
  const { faux, config } = environment(t, 300, { compaction: { model: 'private/summary' } }, [
    summaryProvider.provider,
  ]);
  let answers = 0;
  const mainLog = script(faux, () => {
    answers++;
    if (answers > 1) return fauxAssistantMessage('done');
    return fauxAssistantMessage(
      [
        {
          ...fauxText(`VISIBLE_UPDATE_${'a'.repeat(900)}`),
          textSignature: 'PRIVATE_UPDATE_TEXT_SIGNATURE',
        },
        {
          ...fauxThinking('PRIVATE_UPDATE_THINKING'),
          thinkingSignature: 'PRIVATE_UPDATE_THINKING_SIGNATURE',
        },
      ],
      { timestamp: 4 },
    );
  });
  const summaryLog = script(summaryProvider, () => fauxAssistantMessage('clean summary'));
  const toolCall = {
    ...fauxToolCall('echo', { query: 'VISIBLE_ARGS' }, { id: 'visible-call' }),
    thoughtSignature: 'PRIVATE_TOOL_SIGNATURE',
  };
  const session = await save(config, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'VISIBLE_GOAL' },
        { type: 'image', mimeType: 'image/png', data: 'PRIVATE_IMAGE' },
      ],
      timestamp: 1,
    },
    fauxAssistantMessage(
      [
        { ...fauxText('VISIBLE_ANSWER'), textSignature: 'PRIVATE_TEXT_SIGNATURE' },
        {
          ...fauxThinking('PRIVATE_THINKING'),
          thinkingSignature: 'PRIVATE_THINKING_SIGNATURE',
        },
        toolCall,
      ],
      { stopReason: 'toolUse', timestamp: 2 },
    ),
    {
      role: 'toolResult',
      toolCallId: 'visible-call',
      toolName: 'echo',
      content: [
        { type: 'text', text: 'VISIBLE_RESULT' },
        { type: 'image', mimeType: 'image/png', data: 'PRIVATE_RESULT_IMAGE' },
      ],
      details: {},
      isError: false,
      timestamp: 3,
    },
  ]);

  await (await freshAgent(session)).prompt('first');
  await (await freshAgent(loadSession(session.id))).prompt('second');
  assert.equal(summaryLog.length, 2);
  assert.equal(mainLog.length, 2);
  for (const call of summaryLog) {
    assert.doesNotMatch(JSON.stringify(call.context), /PRIVATE_|image\/png|Signature/);
  }
  const initial = requestText(summaryLog[0]);
  for (const visible of [
    'VISIBLE_GOAL',
    'VISIBLE_ANSWER',
    'VISIBLE_ARGS',
    'visible-call',
    'VISIBLE_RESULT',
  ]) {
    assert.match(initial, new RegExp(visible));
  }
  assert.match(requestText(summaryLog[1]), /Existing summary:\nclean summary/);
  assert.match(requestText(summaryLog[1]), /VISIBLE_UPDATE_/);
});

test('oversized summary prompt fails before dispatch', async (t) => {
  const { faux, config } = environment(t, 1000, {
    compaction: { model: 'faux/summary' },
  });
  const selected = faux.models.find((model) => model.id === 'summary');
  assert.ok(selected);
  selected.contextWindow = 80;
  selected.maxTokens = 50;
  const calls = script(faux, () => fauxAssistantMessage('must not run'));
  const agent = await freshAgent(await save(config, imageHistory('old goal '.repeat(40))));
  await agent.prompt('goal');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /History too long to summarize/);
  assert.equal(calls.length, 0);
});

for (const [kind, response, expected] of [
  ['overlong', fauxAssistantMessage('x'.repeat(2000)), /still too large after compaction/],
  [
    'truncated',
    fauxAssistantMessage('truncated summary', { stopReason: 'length' }),
    /stopped early: length/,
  ],
] as const) {
  test(`the ${kind} update preserves the valid sidecar and recovers after restart`, async (t) => {
    const { faux, config } = environment(t, 300, { compaction: { model: 'faux/summary' } });
    let summaries = 0;
    const calls = script(faux, (call) => {
      if (isSummary(call)) {
        summaries++;
        if (summaries === 2) return response;
        return fauxAssistantMessage(summaries === 1 ? 'first summary' : 'recovered summary');
      }
      return fauxAssistantMessage(mainCalls(calls).length === 1 ? 'a'.repeat(1200) : 'recovered');
    });
    const session = await save(config, largeHistory());
    await (await freshAgent(session)).prompt('first');
    const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
    const valid = readFileSync(cachePath);

    const second = await freshAgent(loadSession(session.id));
    await second.prompt('second');
    const failed = second.state.messages.at(-1);
    assert.ok(failed?.role === 'assistant');
    assert.match(failed.errorMessage ?? '', expected);
    assert.equal(summaries, 2);
    assert.equal(mainCalls(calls).length, 1);
    assert.ok(readFileSync(cachePath).equals(valid), 'a failed update replaces no valid cache');

    const third = await freshAgent(loadSession(session.id));
    await third.prompt('third');
    const recovered = third.state.messages.at(-1);
    assert.ok(recovered?.role === 'assistant');
    assert.equal(contentText(recovered.content), 'recovered');
    assert.equal(summaries, 3);
    assert.equal(mainCalls(calls).length, 2);
    assert.equal(JSON.parse(readFileSync(cachePath, 'utf8')).summary, 'recovered summary');
  });
}

for (const coverage of ['unchanged', 'extended']) {
  test(`a smaller window regenerates an oversized summary with ${coverage} coverage`, async (t) => {
    const { faux, config } = environment(t, 32768, { retry: { maxRetries: 0 } });
    faux.models[0].maxTokens = 8192;
    faux.models[1].contextWindow = 8192;
    const session = await save(config, [
      user('old goal'),
      fauxAssistantMessage([fauxThinking('x'.repeat(90000)), fauxText('answer')]),
    ]);
    const answer = coverage === 'extended' ? 'a'.repeat(11000) : 'answer';
    const calls = script(faux, (call) => {
      if (!isSummary(call)) return fauxAssistantMessage(call.model === 'main' ? answer : 'done');
      if (call.model === 'main') return fauxAssistantMessage('x'.repeat(30000));
      return summaryCalls(calls).length === 2
        ? earlyError('failed resize')
        : fauxAssistantMessage('short');
    });
    await (await freshAgent(session)).prompt('first');
    const path = join(sessionDir(session.id), 'extension-data/compaction.json');
    const original = readFileSync(path, 'utf8');
    const smaller = { ...session, model: 'faux/summary' };
    await (await freshAgent(smaller)).prompt('second');
    assert.equal(summaryCalls(calls).length, 2);
    assert.equal(readFileSync(path, 'utf8'), original);

    await (await freshAgent(smaller)).prompt('retry');
    assert.equal(summaryCalls(calls).length, 3);
    const prompt = requestText(summaryCalls(calls)[2]);
    assert.match(prompt, /old goal/);
    assert.doesNotMatch(prompt, /Existing summary:/);
    assert.match(requestText(mainCalls(calls)[1]), /short/);
    const updated = JSON.parse(readFileSync(path, 'utf8'));
    const previous = JSON.parse(original).indices;
    if (coverage === 'extended') {
      assert.ok(prompt.includes(answer));
      assert.ok(updated.indices.length > previous.length);
    } else {
      assert.deepEqual(updated.indices, previous);
    }
    assert.equal(updated.summary, 'short');
  });
}

test('a failed summary after a hook model switch sends the saved summary and keeps the cache', async (t) => {
  const other = fauxProvider({
    provider: 'other',
    models: [{ id: 'other', contextWindow: 300, maxTokens: 2000 }],
  });
  const { h, faux, config, project } = environment(t, 300, { retry: { maxRetries: 0 } }, [
    other.provider,
  ]);
  const switchPath = join(project, 'model');
  writeFileSync(switchPath, 'faux/main');
  h.extension(
    'zz-compaction-test.mjs',
    `import { readFileSync } from 'node:fs';
export default api => api.on('prepareRequest', (_, ctx) => {
  const [provider, id] = readFileSync(${JSON.stringify(switchPath)}, 'utf8').split('/');
  return { model: ctx.registry.getModel(provider, id) };
});`,
  );
  let mainSummaries = 0;
  let mainAnswers = 0;
  const mainLog = script(faux, (call) => {
    if (isSummary(call)) {
      mainSummaries++;
      return fauxAssistantMessage(mainSummaries === 1 ? 'cached summary' : 'recovered summary');
    }
    mainAnswers++;
    return fauxAssistantMessage(mainAnswers === 1 ? 'a'.repeat(760) : 'recovered');
  });
  const otherLog = script(other, (call) =>
    isSummary(call) ? earlyError('model switch failed') : fauxAssistantMessage('other answer'),
  );
  const session = await save(config, largeHistory());
  const messagesPath = join(sessionDir(session.id), 'messages.jsonl');
  const raw = readFileSync(messagesPath);
  await (await freshAgent(session)).prompt('first');
  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  const valid = readFileSync(cachePath);

  writeFileSync(switchPath, 'other/other');
  const warnings = captureWarnings(t);
  await (await freshAgent(loadSession(session.id))).prompt('second');
  assert.match(warnings.join('\n'), /model switch failed/);
  assert.equal(summaryCalls(otherLog).length, 1);
  assert.equal(mainCalls(otherLog).length, 1);
  assert.match(requestText(mainCalls(otherLog)[0]), /cached summary/);
  assert.match(requestText(summaryCalls(otherLog)[0]), /Existing summary:\ncached summary/);
  assert.ok(readFileSync(cachePath).equals(valid), 'a failed update preserves the cache');

  writeFileSync(switchPath, 'faux/main');
  const third = await freshAgent(loadSession(session.id));
  await third.prompt('third');
  const recovered = third.state.messages.at(-1);
  assert.ok(recovered?.role === 'assistant');
  assert.equal(contentText(recovered.content), 'recovered');
  assert.equal(mainSummaries, 2);
  assert.equal(mainAnswers, 2);
  assert.match(requestText(summaryCalls(mainLog)[1]), /Existing summary:\ncached summary/);
  assert.ok(readFileSync(messagesPath).subarray(0, raw.length).equals(raw));
});

test('default summary uses the post-hook request model and survives restart', async (t) => {
  const other = fauxProvider({
    provider: 'other',
    models: [{ id: 'other', contextWindow: 1000, maxTokens: 2000 }],
  });
  const { h, faux, config } = environment(t, 300, undefined, [other.provider]);
  config.systemPrompt = 's'.repeat(2400);
  h.extension(
    'zz-compaction-test.mjs',
    `export default api => api.on('prepareRequest', (_, ctx) => ({ model: ctx.registry.getModel('other', 'other') }));`,
  );
  faux.setResponses([fauxAssistantMessage('must not run')]);
  const calls = script(other, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'other summary' : 'other answer'),
  );
  const session = await save(config, largeHistory());
  await (await freshAgent(session)).prompt('goal');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 1);
  assert.equal(calls[0].model, 'other');
  assert.equal(faux.state.callCount, 0);

  await (await freshAgent(loadSession(session.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 1, 'restart reuses the summary');
  assert.equal(mainCalls(calls).length, 2);
  assert.equal(faux.state.callCount, 0);
});

for (const [kind, reason] of [
  ['delta', 'error'],
  ['end', 'length'],
] as const) {
  test(`empty ${kind} before zero-output ${reason} is discarded on retry`, async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, (call) => {
      if (isSummary(call)) return fauxAssistantMessage('summary');
      if (mainCalls(calls).length === 2) return fauxAssistantMessage('ok');
      return reason === 'error' ? overflow() : fauxAssistantMessage([], { stopReason: 'length' });
    });
    const original = faux.provider.streamSimple.bind(faux.provider);
    t.mock.method(
      faux.provider,
      'streamSimple',
      (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
        const stream = original(model, context, options);
        if (isSummaryContext(context)) return stream;
        return generatedStream(model, options, async function* () {
          for await (const event of stream) {
            if (event.type === 'done' || event.type === 'error') {
              const final = event.type === 'done' ? event.message : event.error;
              const partial: AssistantMessage = {
                ...final,
                content: [{ type: 'text', text: '' }],
                stopReason: 'pending',
                usage: { ...final.usage, output: 0, totalTokens: final.usage.input },
              };
              const empty: AssistantMessageEvent =
                kind === 'delta'
                  ? { type: 'text_delta', contentIndex: 0, delta: '', partial }
                  : { type: 'text_end', contentIndex: 0, content: '', partial };
              yield empty;
              if (event.type === 'done' && event.reason === 'length') {
                yield {
                  ...event,
                  message: {
                    ...event.message,
                    usage: {
                      ...event.message.usage,
                      input: model.contextWindow,
                      output: 0,
                      totalTokens: model.contextWindow,
                    },
                  },
                };
                continue;
              }
            }
            yield event;
          }
        });
      },
    );
    const session = await save(config, [
      user('old goal'),
      fauxAssistantMessage('old answer', { timestamp: 2 }),
    ]);
    const events: AgentEvent[] = [];
    const agent = await freshAgent(session, (event) => {
      events.push(event);
    });
    await agent.prompt('new goal');
    assert.equal(mainCalls(calls).length, 2);
    assert.equal(summaryCalls(calls).length, 1);
    const updates = events.filter((event) => {
      if (event.type !== 'message_update') return false;
      const update = event.assistantMessageEvent;
      return kind === 'delta'
        ? update.type === 'text_delta' && update.delta === ''
        : update.type === 'text_end' && update.content === '';
    });
    assert.equal(updates.length, 1, 'only the final attempt flushes the held empty event');
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(contentText(last.content), 'ok');
  });
}

test('forced compaction preserves overflow when only the active exchange remains', async (t) => {
  const { h, faux, config, project } = environment(t);
  const marker = join(project, 'tool-runs');
  config.tools = ['echo'];
  h.extension('zz-compaction-test.mjs', echoTool(marker));
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('must not summarize');
    return mainCalls(calls).length === 1 ? toolExchange('once', 2) : overflow();
  });
  const agent = await freshAgent(await save(config, []));
  await agent.prompt('goal');
  assert.equal(mainCalls(calls).length, 2);
  assert.equal(summaryCalls(calls).length, 0);
  assert.equal(readFileSync(marker, 'utf8'), 'x');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'error');
  assert.match(last.errorMessage ?? '', /^prompt is too long/);
});

test('an oversized active tool exchange fails preflight before dispatch', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, () => fauxAssistantMessage('must not run'));
  const agent = await freshAgent(
    await save(config, [
      user('goal'),
      toolExchange('once', 2),
      result('once', 'x'.repeat(2000), 3),
    ]),
  );
  await agent.continue();
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /Latest message and tool output too large/);
  assert.equal(calls.length, 0);
});

test('batch compaction keeps a whole initial batch and reuses its summary', async (t) => {
  const { faux, config } = environment(
    t,
    100000,
    { compaction: { model: 'faux/summary' } },
    [],
    true,
  );
  faux.models[1].contextWindow = 500000;
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? `summary ${summaryCalls(calls).length}` : 'answer'),
  );
  const first = `FIRST${'f'.repeat(45000)}`;
  const second = `SECOND${'s'.repeat(45000)}`;
  const session = await save(config, [
    user('u'.repeat(200000)),
    fauxAssistantMessage('a'.repeat(200000), { timestamp: 2 }),
  ]);
  const agent = await freshAgent(session);
  await agent.prompt([user(first, 3), user(second, 4), user('GOAL', 5)]);
  assert.equal(summaryCalls(calls).length, 1);
  const initial = requestText(mainCalls(calls)[0]);
  assert.ok(initial.includes(first), 'FIRST is retained verbatim');
  assert.ok(initial.includes(second), 'SECOND is retained verbatim');
  assert.match(initial, /GOAL/);

  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  const saved = readFileSync(cachePath);
  for (const text of ['next 1', 'next 2', 'next 3']) {
    await (await freshAgent(loadSession(session.id))).prompt(text);
    const request = requestText(mainCalls(calls).at(-1)!);
    assert.ok(request.includes(first), `${text} keeps FIRST`);
    assert.ok(request.includes(second), `${text} keeps SECOND`);
  }
  assert.equal(summaryCalls(calls).length, 1, 'following turns reuse the saved summary');
  assert.ok(readFileSync(cachePath).equals(saved), 'following turns leave the cache valid');
});

test('batch compaction keeps an initial batch on a forced retry', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    return mainCalls(calls).length === 1 ? overflow() : fauxAssistantMessage('answer');
  });
  const agent = await freshAgent(
    await save(config, [user('old'), fauxAssistantMessage('old answer', { timestamp: 2 })]),
  );
  await agent.prompt([user('FIRST', 3), user('SECOND', 4)]);
  assert.equal(mainCalls(calls).length, 2);
  assert.equal(summaryCalls(calls).length, 1);
  assert.match(requestText(mainCalls(calls)[0]), /FIRST[\s\S]*SECOND/);
  const retry = requestText(mainCalls(calls)[1]);
  assert.match(retry, /FIRST/, 'the forced request keeps FIRST verbatim');
  assert.match(retry, /SECOND/, 'the forced request keeps SECOND verbatim');
});

test('batch compaction keeps a steered batch on a forced retry', async (t) => {
  const { h, faux, config, project } = environment(t);
  const marker = join(project, 'tool-runs');
  config.tools = ['echo'];
  h.extension('zz-compaction-test.mjs', echoTool(marker));
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  let started = false;
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    const attempt = mainCalls(calls).length;
    if (attempt === 1) {
      started = true;
      return gate.promise.then(() => toolExchange('once', 2));
    }
    return attempt === 2 ? overflow() : fauxAssistantMessage('answer');
  });
  const agent = await freshAgent(
    await save(config, [user('old'), fauxAssistantMessage('old answer', { timestamp: 2 })]),
  );
  const prompting = agent.prompt('start');
  await until(() => started);
  agent.steer(user('FIRST', 3));
  agent.steer(user('SECOND', 4));
  gate.resolve();
  await prompting;
  assert.equal(readFileSync(marker, 'utf8'), 'x');
  assert.equal(mainCalls(calls).length, 3);
  assert.match(requestText(mainCalls(calls)[1]), /FIRST[\s\S]*SECOND/);
  const retry = requestText(mainCalls(calls)[2]);
  assert.match(retry, /FIRST/, 'the steered request keeps FIRST verbatim');
  assert.match(retry, /SECOND/, 'the steered request keeps SECOND verbatim');
});

test('batch compaction keeps the newest inputs that fit', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    return mainCalls(calls).length === 1 ? overflow() : fauxAssistantMessage('answer');
  });
  const first = `FIRST${'f'.repeat(600)}`;
  const agent = await freshAgent(
    await save(config, [user('old'), fauxAssistantMessage('old answer', { timestamp: 2 })]),
  );
  await agent.prompt([user(first, 3), user('SECOND', 4), user('THIRD', 5)]);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'stop');
  assert.doesNotMatch(last.errorMessage ?? '', /Latest message and tool output too large/);
  assert.equal(mainCalls(calls).length, 2);
  const retry = requestText(mainCalls(calls)[1]);
  assert.ok(!retry.includes(first), 'the oldest oversized input is summarized');
  assert.match(retry, /SECOND/, 'the newest input that fits is retained');
  assert.match(retry, /THIRD/, 'the goal is retained');
});

test('manual compaction keeps the final answer and summarizes its tool exchanges', async (t) => {
  const { faux, config } = environment(t, 500);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'kept-turn summary' : 'must not run'),
  );
  const session = await save(config, [
    user('old question'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
    user('latest question', 3),
    toolExchange('first', 4),
    result('first', 'first result', 5),
    toolExchange('second', 6),
    result('second', 'second result', 7),
    fauxAssistantMessage('final answer', { timestamp: 8 }),
  ]);
  assert.ok(await compactSession(session.id, undefined, undefined, await createRuntime()));
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 0);
  const prompt = requestText(summaryCalls(calls)[0]);
  for (const text of [
    'old question',
    'old answer',
    'Tool call first',
    'first result',
    'Tool call second',
    'second result',
  ])
    assert.ok(prompt.includes(text), text);
  for (const text of ['latest question', 'final answer']) assert.ok(!prompt.includes(text), text);

  assert.equal(
    await compactSession(session.id, undefined, undefined, await createRuntime()),
    undefined,
  );
  assert.equal(summaryCalls(calls).length, 1);

  await (await freshAgent(loadSession(session.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 1);
  const messages = mainCalls(calls)[0].context.messages.filter(
    (message) => message.role !== 'system',
  );
  assert.deepEqual(
    messages.map((message) => [message.role, contentText(message.content)]),
    [
      ['user', 'Summary of earlier conversation messages:\nkept-turn summary'],
      ['user', 'latest question'],
      ['assistant', 'final answer'],
      ['user', 'next'],
    ],
  );
});

test('manual compaction places the summary chronologically when only tool work after the question was covered', async (t) => {
  const { faux, config } = environment(t, 500);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'tool summary' : 'must not run'),
  );
  const session = await save(config, [
    user('latest question', 1),
    toolExchange('first', 2),
    result('first', 'first result', 3),
    fauxAssistantMessage('final answer', { timestamp: 4 }),
  ]);
  assert.ok(await compactSession(session.id, undefined, undefined, await createRuntime()));
  assert.equal(summaryCalls(calls).length, 1);
  const prompt = requestText(summaryCalls(calls)[0]);
  assert.match(prompt, /Tool call first/);
  assert.match(prompt, /first result/);
  assert.doesNotMatch(prompt, /latest question|final answer/);

  await (await freshAgent(loadSession(session.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 1);
  const messages = mainCalls(calls)[0].context.messages.filter(
    (message) => message.role !== 'system',
  );
  assert.deepEqual(
    messages.map((message) => [message.role, contentText(message.content)]),
    [
      ['user', 'latest question'],
      ['user', 'Summary of earlier conversation messages:\ntool summary'],
      ['assistant', 'final answer'],
      ['user', 'next'],
    ],
  );
});

test('manual compaction keeps parallel tool calls and results together when summarized or kept', async (t) => {
  const { faux, config } = environment(t, 500);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'parallel summary' : 'must not run'),
  );
  function parallel(timestamp: number) {
    return fauxAssistantMessage(
      [
        fauxToolCall('echo', { text: 'a' }, { id: 'a' }),
        fauxToolCall('echo', { text: 'b' }, { id: 'b' }),
      ],
      { stopReason: 'toolUse', timestamp },
    );
  }

  const summarized = await save(config, [
    user('old question'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
    user('latest question', 3),
    parallel(4),
    result('a', 'a result', 5),
    result('b', 'b result', 6),
    fauxAssistantMessage('final answer', { timestamp: 7 }),
  ]);
  assert.ok(await compactSession(summarized.id, undefined, undefined, await createRuntime()));
  assert.equal(summaryCalls(calls).length, 1);
  const prompt = requestText(summaryCalls(calls)[0]);
  assert.match(
    prompt,
    /Tool call a echo[\s\S]*Tool call b echo[\s\S]*Tool result echo \(a\):\na result[\s\S]*Tool result echo \(b\):\nb result/,
  );
  assert.doesNotMatch(prompt, /latest question|final answer/);
  await (await freshAgent(loadSession(summarized.id))).prompt('next');
  const summarizedMessages = mainCalls(calls)[0].context.messages.filter(
    (message) => message.role !== 'system',
  );
  assert.deepEqual(
    summarizedMessages.map((message) => [message.role, contentText(message.content)]),
    [
      ['user', 'Summary of earlier conversation messages:\nparallel summary'],
      ['user', 'latest question'],
      ['assistant', 'final answer'],
      ['user', 'next'],
    ],
  );

  const kept = await save(config, [
    user('old question'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
    user('kept question', 3),
    parallel(4),
    result('a', 'a result', 5),
    result('b', 'b result', 6),
    fauxAssistantMessage('partial failed answer', {
      stopReason: 'error',
      errorMessage: 'failed',
      timestamp: 7,
    }),
  ]);
  assert.ok(await compactSession(kept.id, undefined, undefined, await createRuntime()));
  assert.equal(summaryCalls(calls).length, 2);
  const keptPrompt = requestText(summaryCalls(calls)[1]);
  assert.match(keptPrompt, /old question/);
  assert.doesNotMatch(keptPrompt, /Tool call|kept question|partial failed/);
  await (await freshAgent(loadSession(kept.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 2);
  const keptMessages = mainCalls(calls)[1].context.messages.filter(
    (message) => message.role !== 'system',
  );
  assert.deepEqual(
    keptMessages.map((message) => message.role),
    ['user', 'user', 'assistant', 'toolResult', 'toolResult', 'assistant', 'user'],
  );
  const call = keptMessages[2];
  assert.ok(call.role === 'assistant');
  assert.deepEqual(
    call.content.flatMap((block) => (block.type === 'toolCall' ? [block.id] : [])),
    ['a', 'b'],
  );
  const results = keptMessages.slice(3, 5);
  assert.deepEqual(
    results.map((message) => (message.role === 'toolResult' ? message.toolCallId : undefined)),
    ['a', 'b'],
  );
  assert.deepEqual(
    results.map((message) => contentText(message.content)),
    ['a result', 'b result'],
  );
});

test('manual compaction keeps the last question and answer of a finished turn without tools', async (t) => {
  const { faux, config } = environment(t, 500);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'no-tools summary' : 'must not run'),
  );
  const session = await save(config, [
    user('old question'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
    user('latest question', 3),
    fauxAssistantMessage('final answer', { timestamp: 4 }),
  ]);
  assert.ok(await compactSession(session.id, undefined, undefined, await createRuntime()));
  assert.equal(summaryCalls(calls).length, 1);
  const prompt = requestText(summaryCalls(calls)[0]);
  assert.match(prompt, /old question/);
  assert.match(prompt, /old answer/);
  assert.doesNotMatch(prompt, /latest question|final answer/);

  await (await freshAgent(loadSession(session.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 1);
  const messages = mainCalls(calls)[0].context.messages.filter(
    (message) => message.role !== 'system',
  );
  assert.deepEqual(
    messages.map((message) => [message.role, contentText(message.content)]),
    [
      ['user', 'Summary of earlier conversation messages:\nno-tools summary'],
      ['user', 'latest question'],
      ['assistant', 'final answer'],
      ['user', 'next'],
    ],
  );
});

test('manual compaction is a no-op for one question and one answer', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, () => fauxAssistantMessage('must not run'));
  const session = await save(config, [
    user('only question'),
    fauxAssistantMessage('only answer', { timestamp: 2 }),
  ]);
  assert.equal(
    await compactSession(session.id, undefined, undefined, await createRuntime()),
    undefined,
  );
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')), false);
});

for (const stopReason of ['error', 'aborted'] as const) {
  test(`manual compaction keeps a failed ${stopReason} answer and the unanswered input`, async (t) => {
    const { faux, config } = environment(t, 500);
    const calls = script(faux, (call) =>
      fauxAssistantMessage(isSummary(call) ? 'failed-turn summary' : 'must not run'),
    );
    const failed = fauxAssistantMessage('partial failed answer', {
      stopReason,
      ...(stopReason === 'error' ? { errorMessage: 'failed turn' } : {}),
      timestamp: 6,
    });
    const session = await save(config, [
      user('old question'),
      fauxAssistantMessage('old answer', { timestamp: 2 }),
      user('latest question', 3),
      toolExchange('last', 4),
      result('last', 'last result', 5),
      failed,
    ]);
    assert.ok(await compactSession(session.id, undefined, undefined, await createRuntime()));
    assert.equal(summaryCalls(calls).length, 1);
    const prompt = requestText(summaryCalls(calls)[0]);
    assert.match(prompt, /old question/);
    assert.match(prompt, /old answer/);
    assert.doesNotMatch(prompt, /latest question|Tool call|last result|failed turn|partial failed/);

    await (await freshAgent(loadSession(session.id))).prompt('next');
    assert.equal(summaryCalls(calls).length, 1);
    const messages = mainCalls(calls)[0].context.messages.filter(
      (message) => message.role !== 'system',
    );
    assert.deepEqual(
      messages.map((message) => message.role),
      ['user', 'user', 'assistant', 'toolResult', 'assistant', 'user'],
    );
    assert.match(contentText(messages[0].content), /failed-turn summary/);
    assert.equal(contentText(messages[1].content), 'latest question');
    const call = messages[2];
    assert.ok(call.role === 'assistant');
    assert.ok(call.content.some((block) => block.type === 'toolCall' && block.id === 'last'));
    const toolResult = messages[3];
    assert.ok(toolResult.role === 'toolResult');
    assert.equal(toolResult.toolCallId, 'last');
    assert.equal(contentText(toolResult.content), 'last result');
    const keptFailed = messages[4];
    assert.ok(keptFailed.role === 'assistant');
    assert.equal(keptFailed.stopReason, stopReason);
    assert.equal(keptFailed.errorMessage, stopReason === 'error' ? 'failed turn' : undefined);
    assert.equal(contentText(messages[5].content), 'next');

    const only = await save(config, [
      user('only question', 3),
      toolExchange('last', 4),
      result('last', 'last result', 5),
      failed,
    ]);
    assert.equal(
      await compactSession(only.id, undefined, undefined, await createRuntime()),
      undefined,
    );
    assert.equal(summaryCalls(calls).length, 1);
  });
}

test('manual compaction of an answered batch keeps the whole batch', async (t) => {
  const { faux, config } = environment(t, 500);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'batch summary' : 'must not run'),
  );
  const session = await save(config, [
    user('old question', 1),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
    user('batch one', 3),
    user('batch two', 4),
    user('last question', 5),
    fauxAssistantMessage('batch answer', { timestamp: 6 }),
  ]);
  assert.ok(await compactSession(session.id, undefined, undefined, await createRuntime()));
  assert.equal(summaryCalls(calls).length, 1);
  const prompt = requestText(summaryCalls(calls)[0]);
  assert.match(prompt, /old question/);
  assert.match(prompt, /old answer/);
  assert.doesNotMatch(prompt, /batch one|batch two|last question|batch answer/);

  await (await freshAgent(loadSession(session.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 1);
  const messages = mainCalls(calls)[0].context.messages.filter(
    (message) => message.role !== 'system',
  );
  assert.deepEqual(
    messages.map((message) => [message.role, contentText(message.content)]),
    [
      ['user', 'Summary of earlier conversation messages:\nbatch summary'],
      ['user', 'batch one'],
      ['user', 'batch two'],
      ['user', 'last question'],
      ['assistant', 'batch answer'],
      ['user', 'next'],
    ],
  );

  const only = await save(config, [
    user('batch one', 1),
    user('batch two', 2),
    user('last question', 3),
    fauxAssistantMessage('batch answer', { timestamp: 4 }),
  ]);
  assert.equal(
    await compactSession(only.id, undefined, undefined, await createRuntime()),
    undefined,
  );
  assert.equal(summaryCalls(calls).length, 1);
});

for (const [part, text] of [
  ['question', 'q'.repeat(1200)],
  ['answer', 'a'.repeat(1200)],
] as const) {
  test(`manual compaction reports a large kept ${part} against the budget`, async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, () => fauxAssistantMessage('must not run'));
    const session = await save(config, [
      user('old question'),
      fauxAssistantMessage('old answer', { timestamp: 2 }),
      user(part === 'question' ? text : 'latest question', 3),
      fauxAssistantMessage(part === 'answer' ? text : 'final answer', { timestamp: 4 }),
    ]);
    await assert.rejects(
      compactSession(session.id, undefined, undefined, await createRuntime()),
      /Latest message and tool output too large/,
    );
    assert.equal(calls.length, 0);
  });
}

test('a summary saved under the old rule is still usable after a new user message', async (t) => {
  const { faux, config } = environment(t, 500);
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'must not run' : 'answer'),
  );
  const session = await save(config, [
    user('old question'),
    fauxAssistantMessage('old answer', { timestamp: 2 }),
    user('latest question', 3),
    fauxAssistantMessage('final answer', { timestamp: 4 }),
  ]);
  let indices: number[] = [];
  let hash = '';
  await ownSession(
    session.id,
    undefined,
    async (_ctx, nextRequest) => {
      const { context } = await nextRequest();
      function find(role: string, text: string) {
        return context.messages.findIndex(
          (message) => message.role === role && contentText(message.content) === text,
        );
      }
      indices = [
        find('user', 'old question'),
        find('assistant', 'old answer'),
        find('assistant', 'final answer'),
      ].sort((a, b) => a - b);
      assert.ok(indices.every((index) => index > 0));
      hash = createHash('sha256')
        .update(JSON.stringify(indices.map((index) => [index, context.messages[index]])))
        .digest('hex');
    },
    undefined,
    await createRuntime(),
  );
  const dir = join(sessionDir(session.id), 'extension-data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'compaction.json'),
    JSON.stringify({
      version: 1,
      indices,
      hash,
      summary: 'old rule summary',
      time: Date.now(),
    }),
  );

  await (await freshAgent(loadSession(session.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 0);
  assert.equal(calls.length, 1);
  const messages = calls[0].context.messages.filter((message) => message.role !== 'system');
  assert.deepEqual(
    messages.map((message) => [message.role, contentText(message.content)]),
    [
      ['user', 'Summary of earlier conversation messages:\nold rule summary'],
      ['user', 'latest question'],
      ['user', 'next'],
    ],
  );
});

test('manual compaction saves only the sidecar and the next request reuses it', async (t) => {
  const { h, faux, config } = environment(t, 300, {
    retry: { maxRetries: 0 },
    compaction: { model: 'faux/summary:high' },
  });
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'manual summary' : 'answer'),
  );
  const session = await save(config, manualHistory());
  const messagesPath = join(sessionDir(session.id), 'messages.jsonl');
  const eventsPath = join(sessionDir(session.id), 'events.jsonl');
  const messages = readFileSync(messagesPath);
  const events = readFileSync(eventsPath);

  assert.ok(await compactSession(session.id, undefined, undefined, await createRuntime()));
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 0);
  assert.equal(summaryCalls(calls)[0].model, 'summary');
  assert.equal(summaryCalls(calls)[0].reasoning, 'high');
  assert.equal(summaryCalls(calls)[0].cacheRetention, 'none');
  assert.ok(readFileSync(messagesPath).equals(messages));
  assert.ok(readFileSync(eventsPath).equals(events));
  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  const cache = readFileSync(cachePath);
  assert.equal(JSON.parse(cache.toString()).summary, 'manual summary');

  assert.equal(
    await compactSession(session.id, undefined, undefined, await createRuntime()),
    undefined,
  );
  assert.equal(summaryCalls(calls).length, 1);
  assert.ok(readFileSync(cachePath).equals(cache));

  await (await freshAgent(loadSession(session.id))).prompt('next');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(mainCalls(calls).length, 1);
  assert.match(requestText(mainCalls(calls)[0]), /manual summary/);
  assert.ok(readFileSync(eventsPath).equals(events));
  assert.equal(h.messages(session.id).at(-1)?.role, 'assistant');
});

test('manual compaction is a no-op when no messages can be covered', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, () => fauxAssistantMessage('must not run'));
  for (const history of [[], [user('only goal')]]) {
    const session = await save(config, history);
    assert.equal(
      await compactSession(session.id, undefined, undefined, await createRuntime()),
      undefined,
    );
    assert.equal(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')), false);
  }
  assert.equal(calls.length, 0);
});

test('manual no-op needs no budget when the system and latest input have nothing to cover', async (t) => {
  const { faux, config } = environment(t, 300);
  config.systemPrompt = 's'.repeat(2000);
  const calls = script(faux, () => fauxAssistantMessage('must not run'));
  const session = await save(config, [user('x'.repeat(2000))]);

  assert.equal(
    await compactSession(session.id, undefined, undefined, await createRuntime()),
    undefined,
  );
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')), false);
});

test('a failed manual summary preserves history, cache, events and status', async (t) => {
  const { h, faux, config } = environment(t, 300, { retry: { maxRetries: 0 } });
  let fail = false;
  const calls = script(faux, (call) => {
    if (!isSummary(call)) return fauxAssistantMessage('must not run');
    return fail ? earlyError('summary broken') : fauxAssistantMessage('saved summary');
  });
  const session = await save(config, manualHistory());
  assert.ok(await compactSession(session.id, undefined, undefined, await createRuntime()));
  const extra = [user('later question', 5), fauxAssistantMessage('later answer', { timestamp: 6 })];
  appendFileSync(
    join(sessionDir(session.id), 'messages.jsonl'),
    extra.map((message) => `${JSON.stringify(message)}\n`).join(''),
  );
  fail = true;
  const paths = [
    'messages.jsonl',
    'extension-data/compaction.json',
    'events.jsonl',
    'status.json',
  ].map((name) => join(sessionDir(session.id), name));
  const before = paths.map((path) => readFileSync(path));

  await assert.rejects(
    compactSession(session.id, undefined, undefined, await createRuntime()),
    /summary broken$/,
  );
  assert.deepEqual(
    paths.map((path) => readFileSync(path)),
    before,
  );
  assert.equal(h.json(session.id, 'status').state, 'idle');
  assert.equal(h.unlocked(session.id), true);
  assert.equal(mainCalls(calls).length, 0);
});

test('an aborted manual summary preserves history, cache, events and status', async (t) => {
  const { h, faux, config } = environment(t, 300, { retry: { maxRetries: 0 } });
  const controller = new AbortController();
  t.after(() => controller.abort());
  let started = false;
  const calls = script(faux, (call) => {
    if (!isSummary(call)) return fauxAssistantMessage('must not run');
    if (!started) return fauxAssistantMessage('saved summary');
    return new Promise<AssistantMessage>((_, reject) => {
      const { signal } = call;
      assert.ok(signal);
      function cancel() {
        reject(signal?.reason);
      }
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    });
  });
  const session = await save(config, manualHistory());
  assert.ok(await compactSession(session.id, undefined, undefined, await createRuntime()));
  const extra = [user('later question', 5), fauxAssistantMessage('later answer', { timestamp: 6 })];
  appendFileSync(
    join(sessionDir(session.id), 'messages.jsonl'),
    extra.map((message) => `${JSON.stringify(message)}\n`).join(''),
  );
  started = true;
  const paths = [
    'messages.jsonl',
    'extension-data/compaction.json',
    'events.jsonl',
    'status.json',
  ].map((name) => join(sessionDir(session.id), name));
  const before = paths.map((path) => readFileSync(path));

  const compacting = compactSession(
    session.id,
    undefined,
    controller.signal,
    await createRuntime(),
  );
  const rejection = assert.rejects(compacting, /cancelled summary/);
  await until(() => calls.length === 2);
  controller.abort(new Error('cancelled summary'));
  await rejection;
  assert.deepEqual(
    paths.map((path) => readFileSync(path)),
    before,
  );
  assert.equal(h.json(session.id, 'status').state, 'idle');
  assert.equal(h.unlocked(session.id), true);
});

test('manual compaction rejects queued and owned sessions and unknown IDs without writes', async (t) => {
  const { faux, config } = environment(t);
  const calls = script(faux, () => fauxAssistantMessage('must not run'));
  const session = await save(config, manualHistory());
  const queued = join(sessionDir(session.id), 'inbox/queued');
  writeFileSync(queued, JSON.stringify({ text: 'queued' }));
  await assert.rejects(compactSession(session.id), /Session is busy/);
  assert.equal(readFileSync(queued, 'utf8'), JSON.stringify({ text: 'queued' }));
  rmSync(queued);

  const release = holdRunnerLock(t, join(sessionDir(session.id), 'lock'));
  await assert.rejects(compactSession(session.id), /Session is busy/);
  release();
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(sessionDir(session.id), 'extension-data/compaction.json')), false);

  const missing = '00000000-0000-0000-0000-000000000000';
  await assert.rejects(compactSession(missing), /Unknown session/);
  assert.equal(existsSync(sessionDir(missing)), false);
});

test('manual compaction ignores stale running status and hands off arriving sends', async (t) => {
  const { h, faux, config } = environment(t, 300, { retry: { maxRetries: 0 } });
  config.model = 'faux/faux-1';
  h.fake();
  let gate = Promise.withResolvers<void>();
  let fail = false;
  t.after(() => gate.resolve());
  const calls = script(faux, (call) => {
    if (!isSummary(call)) return fauxAssistantMessage('answer');
    const current = gate;
    return current.promise.then(() =>
      fail ? earlyError('summary broken') : fauxAssistantMessage('manual summary'),
    );
  });
  const session = await save(config, manualHistory());
  writeFileSync(
    join(sessionDir(session.id), 'status.json'),
    JSON.stringify({ state: 'running', runId: 'killed', pid: 999999 }),
  );
  const compacting = compactSession(session.id);
  await until(() => summaryCalls(calls).length === 1);
  const request = await send(session.id, 'later');
  assert.ok(request);
  assert.deepEqual(h.pending(session.id), [request]);
  gate.resolve();
  assert.ok(await compacting);
  await h.idle(session.id);
  assert.deepEqual(h.pending(session.id), []);
  assert.ok(
    h
      .messages(session.id)
      .some((message) => message.role === 'user' && contentText(message.content) === 'later'),
  );
  assert.equal(h.events(session.id).filter((event) => event.type === 'assistant_end').length, 1);

  const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
  const cache = readFileSync(cachePath);
  fail = true;
  gate = Promise.withResolvers<void>();
  const failed = compactSession(session.id);
  const rejection = assert.rejects(failed, /summary broken$/);
  await until(() => summaryCalls(calls).length === 2);
  const afterFailure = await send(session.id, 'after failure');
  assert.ok(afterFailure);
  assert.deepEqual(h.pending(session.id), [afterFailure]);
  gate.resolve();
  await rejection;
  await h.idle(session.id);
  assert.ok(
    h
      .messages(session.id)
      .some(
        (message) => message.role === 'user' && contentText(message.content) === 'after failure',
      ),
  );
  assert.ok(readFileSync(cachePath).equals(cache));
  assert.equal(
    h
      .events(session.id)
      .some(
        (event) => event.type === 'error' && event.message?.includes('summary broken') === true,
      ),
    false,
  );
  assert.equal(h.json(session.id, 'status').state, 'idle');
});

for (const summaryFails of [false, true]) {
  test(`manual compaction ${summaryFails ? 'summary and launch' : 'launch'} failure`, async (t) => {
    const { h, faux, config } = environment(t, 300, { retry: { maxRetries: 0 } });
    const gate = Promise.withResolvers<void>();
    const calls = script(faux, (call) => {
      if (!isSummary(call)) return fauxAssistantMessage('must not run');
      return gate.promise.then(() =>
        summaryFails ? earlyError('summary broken') : fauxAssistantMessage('new summary'),
      );
    });
    const session = await save(config, manualHistory());
    const originalSpawn = cp.spawn;
    function spawn(command: string, ...args: unknown[]) {
      const argv = args[0];
      if (
        command === process.execPath &&
        Array.isArray(argv) &&
        String(argv[0]).includes('/bin/runner.')
      )
        throw new Error('launch broken');
      return Reflect.apply(originalSpawn, cp, [command, ...args]) as cp.ChildProcess;
    }
    t.mock.method(cp, 'spawn', spawn as unknown as typeof cp.spawn);
    syncBuiltinESMExports();
    try {
      const compacting = compactSession(session.id, undefined, undefined, await createRuntime());
      const rejection = assert.rejects(compacting, (error: unknown) => {
        if (summaryFails) {
          assert.ok(error instanceof AggregateError);
          assert.equal(error.errors.length, 2);
          assert.match(error.message, /summary broken/);
          assert.match(error.message, /; launch broken$/);
        } else {
          assert.ok(error instanceof Error);
          assert.equal(error instanceof AggregateError, false);
          assert.match(error.message, /launch broken/);
        }
        return true;
      });
      await until(() => summaryCalls(calls).length === 1);
      const request = await send(session.id, 'queued');
      assert.ok(request);
      gate.resolve();
      await rejection;

      const status = h.json(session.id, 'status');
      assert.ok(status.state === 'error');
      assert.match(status.message ?? '', /launch broken/);
      assert.deepEqual(h.pending(session.id), [request]);
      assert.equal(h.events(session.id).at(-1)?.type, 'error');
      const cachePath = join(sessionDir(session.id), 'extension-data/compaction.json');
      if (summaryFails) assert.equal(existsSync(cachePath), false);
      else assert.equal(JSON.parse(readFileSync(cachePath, 'utf8')).summary, 'new summary');
    } finally {
      gate.resolve();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test('manual compaction uses the hooked request model, context, tools, images and signal', async (t) => {
  const other = fauxProvider({
    provider: 'other',
    models: [{ id: 'other', contextWindow: 4000, maxTokens: 2000 }],
  });
  const { h, faux, config, project } = environment(t, 300, undefined, [other.provider]);
  const marker = join(project, 'hook.json');
  config.tools = ['echo'];
  h.extension('zz-compaction-tool.mjs', echoTool(join(project, 'tool-runs')));
  h.extension(
    'zz-compaction-hooks.mjs',
    `import { writeFileSync } from 'node:fs';
export default api => {
  api.on('prepareRequest', (request, ctx) => {
    const system = request.context.messages.find(message => message.role === 'system');
    const image = request.context.messages.some(message => typeof message.content !== 'string' &&
      message.content.some(block => block.type === 'image'));
    writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
      tools: request.context.tools.map(tool => tool.name),
      system: JSON.stringify(system), image, signal: Boolean(ctx.signal),
    }));
    return { model: ctx.registry.getModel('other', 'other') };
  });
  api.on('transformContext', messages => messages.map(message => message.role === 'assistant' ? {
    ...message, content: [...message.content, { type: 'text', text: 'TRANSFORMED' }],
  } : message));
};`,
  );
  const fauxCalls = script(faux, () => fauxAssistantMessage('must not run'));
  const otherCalls = script(other, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'other summary' : 'other answer'),
  );
  const history = manualHistory();
  const first = history[0];
  assert.ok(first.role === 'user' && typeof first.content !== 'string');
  first.content.push({
    type: 'image',
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  });
  const session = await save(config, history);
  const controller = new AbortController();

  assert.ok(await compactSession(session.id, undefined, controller.signal, await createRuntime()));
  assert.equal(fauxCalls.length, 0);
  assert.equal(summaryCalls(otherCalls).length, 1);
  assert.equal(otherCalls[0].model, 'other');
  assert.match(requestText(otherCalls[0]), /TRANSFORMED/);
  const hook = JSON.parse(readFileSync(marker, 'utf8'));
  assert.deepEqual(hook.tools, ['echo']);
  assert.match(hook.system, /system/);
  assert.equal(hook.image, true);
  assert.equal(hook.signal, true);
  assert.equal(existsSync(join(project, 'tool-runs')), false);
});
