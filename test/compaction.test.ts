import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { run } from '../src/agent.ts';
import { createRuntime } from '../src/extensions.ts';
import { clear } from '../src/runner.ts';
import {
  createSession,
  loadSession,
  type SessionConfig,
  type SessionMessage,
  sessionDir,
} from '../src/session.ts';
import { freshAgent } from './agent.ts';
import { until } from './home.ts';
import { type Call, earlyError, generatedStream, script, streamHome } from './stream-fixture.ts';

const user = (text: string, timestamp = 1): SessionMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
  timestamp,
});

const result = (id: string, text: string, timestamp: number): SessionMessage => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: 'echo',
  content: [{ type: 'text', text }],
  details: {},
  isError: false,
  timestamp,
});

const toolExchange = (id: string, timestamp: number) =>
  fauxAssistantMessage([fauxToolCall('echo', {}, { id })], {
    stopReason: 'toolUse',
    timestamp,
  });

const overflow = () => earlyError('prompt is too long: 999 tokens > 100 maximum');

const isSummaryContext = (context: TranscriptContext) =>
  context.messages.length === 1 &&
  context.messages[0].role === 'user' &&
  /^(Summarize these|Update the existing)/.test(contentText(context.messages[0].content));

const isSummary = (call: Call) => isSummaryContext(call.context);
const mainCalls = (calls: Call[]) => calls.filter((call) => !isSummary(call));
const summaryCalls = (calls: Call[]) => calls.filter(isSummary);
const requestText = (call: Call) =>
  call.context.messages.map((message) => contentText(message.content)).join('\n');

function environment(
  t: TestContext,
  window = 300,
  settings?: unknown,
  additionalProviders: Provider[] = [],
) {
  const faux = fauxProvider({
    provider: 'faux',
    models: [
      { id: 'main', contextWindow: window, maxTokens: 2000 },
      { id: 'summary', contextWindow: 4000, maxTokens: 2000 },
    ],
  });
  const h = streamHome(t, [faux.provider, ...additionalProviders], settings);
  const project = join(h.env.HOME, 'project');
  mkdirSync(project, { recursive: true });
  const config: SessionConfig = {
    agent: 'default',
    model: 'faux/main',
    thinking: 'off',
    tools: [],
    systemPrompt: 'system',
    cwd: project,
    dirs: [],
  };
  return { h, faux, config, project };
}

function save(config: SessionConfig, messages: SessionMessage[]) {
  const { id } = createSession({ model: config.model, cwd: config.cwd });
  writeFileSync(join(sessionDir(id), 'meta.json'), JSON.stringify(config));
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

const largeHistory = (): SessionMessage[] => [
  user(`old goal ${'u'.repeat(400)}`),
  fauxAssistantMessage(`old answer ${'a'.repeat(400)}`, { timestamp: 2 }),
];

test('compacts content, preserves raw logs, and reuses then extends the private cache after restart', async (t) => {
  const { h, faux, config } = environment(t);
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage(`summary ${summaryCalls(calls).length}`);
    return fauxAssistantMessage(mainCalls(calls).length === 2 ? 'y'.repeat(600) : 'answer');
  });
  const history = largeHistory();
  const oldAssistant = history[1];
  assert.ok(oldAssistant.role === 'assistant');
  oldAssistant.usage.input = 1_000_000;
  oldAssistant.usage.totalTokens = 1_000_000;
  const session = save(config, history);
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
  assert.deepEqual(
    summaryCalls(calls)[0].context.messages.map((message) => message.role),
    ['user'],
  );
  assert.ok(
    readFileSync(messagesPath).subarray(0, originalMessages.length).equals(originalMessages),
  );
  assert.ok(readFileSync(eventsPath).equals(originalEvents));
  assert.doesNotMatch(readFileSync(messagesPath, 'utf8'), /Summary of earlier conversation/);

  const cachePath = join(sessionDir(session.id), 'compaction.json');
  assert.equal(statSync(cachePath).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(sessionDir(session.id)).filter((name) => name.endsWith('.tmp')),
    [],
  );
  const firstCache = JSON.parse(readFileSync(cachePath, 'utf8'));

  await (await freshAgent(loadSession(session.id))).prompt('second');
  assert.equal(summaryCalls(calls).length, 1, 'large old usage must not cause another summary');
  assert.equal(mainCalls(calls).length, 2);
  assert.equal(mainCalls(calls)[1].sessionId, session.id);
  const restarted = mainCalls(calls)[1].context;
  const estimate = estimateContextTokens(restarted);
  const retained = restarted.messages.find(
    (message) => message.role === 'assistant' && contentText(message.content) === 'answer',
  );
  assert.ok(retained && retained.role === 'assistant');
  assert.equal(retained.usage.totalTokens, 0, 'request copies must not carry stale usage');
  assert.equal(estimate.usageTokens, 0);
  assert.ok(estimate.tokens + 22 <= 225, 'a 22-token output request must retain its room');
  const rawRetained = h
    .messages(session.id)
    .find((message) => message.role === 'assistant' && contentText(message.content) === 'answer');
  assert.ok(rawRetained && rawRetained.role === 'assistant');
  assert.ok(rawRetained.usage.totalTokens > 0, 'raw history keeps its original usage');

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
    const session = save(config, [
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

test('a long turn keeps its goal and cuts only complete tool exchanges', async (t) => {
  const { faux, config } = environment(t, 400);
  const calls = script(faux, (call) => fauxAssistantMessage(isSummary(call) ? 'summary' : 'done'));
  const session = save(config, [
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
  const session = save(config, largeHistory());
  await (await freshAgent(session)).prompt('first');
  const cachePath = join(sessionDir(session.id), 'compaction.json');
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
  await (await freshAgent(save(config, largeHistory()))).prompt('goal');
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

test('summary failure and oversized latest input fail clearly before a main request', async (t) => {
  await t.test('summary failure', async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, (call) =>
      isSummary(call) ? earlyError('summary broken') : fauxAssistantMessage('must not run'),
    );
    const agent = await freshAgent(save(config, largeHistory()));
    await agent.prompt('goal');
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.stopReason, 'error');
    assert.match(
      last.errorMessage ?? '',
      /Compaction summary failed: stopReason error: summary broken/,
    );
    assert.equal(mainCalls(calls).length, 0);
  });

  await t.test('oversized latest input', async (t) => {
    const { faux, config } = environment(t);
    const calls = script(faux, () => fauxAssistantMessage('must not run'));
    const agent = await freshAgent(save(config, largeHistory()));
    await agent.prompt('x'.repeat(2000));
    const last = agent.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.match(last.errorMessage ?? '', /Latest input cannot fit/);
    assert.equal(calls.length, 0);
  });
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
  const agent = await freshAgent(save(config, largeHistory()));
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
  const session = save(config, [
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

test('repeated overflow stops after the single retry', async (t) => {
  const { h, faux, config } = environment(t);
  const calls = script(faux, (call) =>
    isSummary(call) ? fauxAssistantMessage('summary') : overflow(),
  );
  const session = save(config, [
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
    const session = save(config, [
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
    const { faux, config } = environment(t);
    const calls = script(faux, () => message);
    const session = save(config, [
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
    const session = save(config, [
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
  const session = save(config, [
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
  const session = save(config, [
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
    { combos: { cheap: ['other/first', 'faux/main'] }, compaction: { model: 'faux/summary' } },
    [other.provider],
  );
  config.model = 'combo/cheap';
  const first = script(other, () => earlyError('member unavailable'));
  const calls = script(faux, (call) =>
    fauxAssistantMessage(isSummary(call) ? 'old context' : 'backup answer'),
  );
  const history = largeHistory();
  const session = save(config, history);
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
    { combos: { cheap: ['faux/main', 'other/other'] } },
    [other.provider],
  );
  config.model = 'combo/cheap';
  const calls = script(faux, (call) => {
    if (isSummary(call)) return fauxAssistantMessage('summary');
    return mainCalls(calls).length === 1 ? overflow() : fauxAssistantMessage('combo answer');
  });
  const agent = await freshAgent(
    save(config, [user('old goal'), fauxAssistantMessage('old answer', { timestamp: 2 })]),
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
    combos: { cheap: ['missing/a', 'also-missing/b'] },
  });
  config.model = 'combo/cheap';
  const calls = script(faux, () => fauxAssistantMessage('must not run'));
  const session = save(config, []);
  const agent = await freshAgent(session);
  await agent.prompt('goal');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /Combo cheap has no available members/);
  assert.match(last.errorMessage ?? '', /missing\/a/);
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(sessionDir(session.id), 'compaction.json')), false);
});

const imageHistory = (text = 'old goal'): SessionMessage[] => [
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
  await (await freshAgent(save(config, imageHistory()))).prompt('goal');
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
  const agent = await freshAgent(save(config, imageHistory()));
  await agent.prompt('goal');
  assert.equal(summaryCalls(calls).length, 1);
  assert.equal(summaryCalls(calls)[0].maxTokens, 1);
  assert.equal(mainCalls(calls).length, 0);
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /stopReason length/);
});

test('summary prompts skip aborted tool calls and errored assistant output', async (t) => {
  const { faux, config } = environment(t, 1000);
  const session = save(config, [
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
          ...fauxText(`VISIBLE_UPDATE_${'a'.repeat(600)}`),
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
  const session = save(config, [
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
  const agent = await freshAgent(save(config, imageHistory('old goal '.repeat(40))));
  await agent.prompt('goal');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /summary.*fit/i);
  assert.equal(calls.length, 0);
});

for (const [kind, response, expected] of [
  ['overlong', fauxAssistantMessage('x'.repeat(2000)), /still exceeds/],
  [
    'truncated',
    fauxAssistantMessage('truncated summary', { stopReason: 'length' }),
    /stopReason length/,
  ],
] as const) {
  test(`the ${kind} update preserves the valid sidecar and recovers after restart`, async (t) => {
    const { faux, config } = environment(t);
    let summaries = 0;
    const calls = script(faux, (call) => {
      if (isSummary(call)) {
        summaries++;
        if (summaries === 2) return response;
        return fauxAssistantMessage(summaries === 1 ? 'first summary' : 'recovered summary');
      }
      return fauxAssistantMessage(mainCalls(calls).length === 1 ? 'a'.repeat(600) : 'recovered');
    });
    const session = save(config, largeHistory());
    await (await freshAgent(session)).prompt('first');
    const cachePath = join(sessionDir(session.id), 'compaction.json');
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
    const { faux, config } = environment(t, 32768);
    faux.models[0].maxTokens = 8192;
    faux.models[1].contextWindow = 8192;
    const session = save(config, [
      user('old goal'),
      fauxAssistantMessage([fauxThinking('x'.repeat(90000)), fauxText('answer')]),
    ]);
    const answer = coverage === 'extended' ? 'a'.repeat(11000) : 'answer';
    const calls = script(faux, (call) => {
      if (!isSummary(call)) return fauxAssistantMessage(call.model === 'main' ? answer : 'done');
      if (call.model === 'main') return fauxAssistantMessage('x'.repeat(23000));
      return summaryCalls(calls).length === 2
        ? earlyError('failed resize')
        : fauxAssistantMessage('short');
    });
    await (await freshAgent(session)).prompt('first');
    const path = join(sessionDir(session.id), 'compaction.json');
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

test('a failed hook model switch preserves the old cache for a switch back', async (t) => {
  const other = fauxProvider({
    provider: 'other',
    models: [{ id: 'other', contextWindow: 300, maxTokens: 2000 }],
  });
  const { h, faux, config, project } = environment(t, 300, undefined, [other.provider]);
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
    return fauxAssistantMessage(mainAnswers === 1 ? 'a'.repeat(600) : 'recovered');
  });
  const otherLog = script(other, (call) =>
    isSummary(call) ? earlyError('model switch failed') : fauxAssistantMessage('must not run'),
  );
  const session = save(config, largeHistory());
  const messagesPath = join(sessionDir(session.id), 'messages.jsonl');
  const raw = readFileSync(messagesPath);
  await (await freshAgent(session)).prompt('first');
  const cachePath = join(sessionDir(session.id), 'compaction.json');
  const valid = readFileSync(cachePath);

  writeFileSync(switchPath, 'other/other');
  const second = await freshAgent(loadSession(session.id));
  await second.prompt('second');
  const failed = second.state.messages.at(-1);
  assert.ok(failed?.role === 'assistant');
  assert.match(failed.errorMessage ?? '', /model switch failed/);
  assert.equal(summaryCalls(otherLog).length, 1);
  assert.equal(mainCalls(otherLog).length, 0);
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
  const session = save(config, largeHistory());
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
    const session = save(config, [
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
  const agent = await freshAgent(save(config, []));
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
    save(config, [user('goal'), toolExchange('once', 2), result('once', 'x'.repeat(2000), 3)]),
  );
  await agent.continue();
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.match(last.errorMessage ?? '', /Latest input cannot fit/);
  assert.equal(calls.length, 0);
});
