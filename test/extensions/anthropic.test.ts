import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import {
  type Api,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  normalizeContext,
  type Provider,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  BILLING_HEADER_MARKER,
  buildBillingHeaderValue,
  CLAUDE_CODE_VERSION,
  CLAUDE_CODE_VERSION_ENV,
  createAnthropicOAuthStreamSimple,
  createBillingVersionSync,
  createLearnedClaudeCodeFloor,
  createStatusCommandHandler,
  DEFAULT_CLAUDE_CODE_ENTRYPOINT,
  describeRecoveryHint,
  EXTENSION_VERSION,
  hasClaudeCodeVersionOverride,
  higherVersion,
  isAnthropicOAuthToken,
  readClaudeCliVersion,
  resolveClaudeCodeVersion,
  shapeAnthropicOAuthPayload,
  withBillingBlockOnContinuation,
} from '../../extensions/providers/anthropic.ts';
import { createRuntime } from '../../src/extensions.ts';
import { builtins } from '../../src/models.ts';
import { localHome, noFetch } from '../home.ts';

const OAUTH_TOKEN = 'sk-ant-oat01-example-access-token';
const API_KEY = 'sk-ant-api03-example-key';
const USER_TEXT = 'Summarize the repository status.';
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const REJECTION_REQUEST_ID = 'req_test_rejection';

const MODEL = {
  id: 'claude-haiku-4-5',
  name: 'Claude Haiku',
  api: 'anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 200000,
  maxTokens: 8192,
} as Model<'anthropic-messages'>;

const CONTEXT = normalizeContext({ messages: [] });

/** Independent oracle for the Claude Code billing header recipe. */
function expectedHeader(
  messageText: string,
  version: string = CLAUDE_CODE_VERSION,
  entrypoint = 'sdk-cli',
): string {
  const cch = createHash('sha256').update(messageText).digest('hex').slice(0, 5);
  const sampled = [4, 7, 20].map((index) => messageText[index] || '0').join('');
  const suffix = createHash('sha256')
    .update(`59cf53e54c78${sampled}${version}`)
    .digest('hex')
    .slice(0, 3);
  return `x-anthropic-billing-header: cc_version=${version}.${suffix}; cc_entrypoint=${entrypoint}; cch=${cch};`;
}

type SamplePayload = {
  model: string;
  stream: boolean;
  messages: Array<Record<string, unknown>>;
  system: Array<{ type: string; text: string; cache_control?: unknown }>;
  [key: string]: unknown;
};

function samplePayload(overrides: Record<string, unknown> = {}): SamplePayload {
  return {
    model: 'claude-haiku-4-5',
    stream: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: USER_TEXT }] }],
    system: [
      {
        type: 'text',
        text: "You are Claude Code, Anthropic's official CLI for Claude.",
        cache_control: { type: 'ephemeral' },
      },
      {
        type: 'text',
        text: 'You are a helpful assistant.\n\n<instructions source="/tmp/AGENTS.md">\nRules\n</instructions>',
        cache_control: { type: 'ephemeral' },
      },
    ],
    ...overrides,
  };
}

function shapedPayload(version = CLAUDE_CODE_VERSION, entrypoint = 'sdk-cli') {
  return {
    model: 'claude-haiku-4-5',
    stream: true,
    system: [
      { type: 'text', text: expectedHeader(USER_TEXT, version, entrypoint) },
      { type: 'text', text: 'You are a helpful assistant.' },
    ],
    messages: [{ role: 'user', content: [{ type: 'text', text: USER_TEXT }] }],
  };
}

function systemTexts(payload: unknown): string[] {
  const system = (payload as { system?: Array<{ text?: unknown }> }).system;
  return Array.isArray(system)
    ? system.map((block) => (typeof block.text === 'string' ? block.text : ''))
    : [];
}

type CapturingCalls = Array<{
  model: Model<Api>;
  context: TranscriptContext;
  options?: SimpleStreamOptions;
}>;

function capturingDelegate(stream: AssistantMessageEventStream) {
  const calls: CapturingCalls = [];
  const delegate = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ) => {
    calls.push({ model, context, options });
    return stream;
  };
  return { calls, delegate };
}

function tooOldResponse(
  requiredVersion: string | undefined,
  rejectedVersion = '2.1.260',
): Response {
  const message = requiredVersion
    ? `Claude Code ${rejectedVersion} does not support this model; version ${requiredVersion} or newer is required.`
    : `Claude Code ${rejectedVersion} does not support this model.`;
  return new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message,
        details: { error_code: 'claude_code_version_too_old' },
      },
      request_id: REJECTION_REQUEST_ID,
    }),
    {
      status: 400,
      headers: {
        'content-type': 'application/json',
        'content-length': '999',
        'request-id': REJECTION_REQUEST_ID,
      },
    },
  );
}

function okResponse() {
  return new Response('event: message_start\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function capturingFetch(responses: Response[]) {
  const calls: Array<{ input: unknown; init: RequestInit | undefined }> = [];
  const fetchFn = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    calls.push({ input, init });
    const response = responses[Math.min(calls.length, responses.length) - 1];
    assert.ok(response);
    return response;
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

function requestInit(userAgent?: string, body = JSON.stringify(shapedPayload())): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(userAgent ? { 'user-agent': userAgent } : {}),
    },
    body,
  };
}

async function assertHinted(response: Response, hint: string): Promise<void> {
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('request-id'), REJECTION_REQUEST_ID);
  assert.equal(response.headers.get('content-length'), null);
  const body = (await response.json()) as {
    type: string;
    request_id: string;
    error: { type: string; message: string; details: { error_code: string } };
  };
  assert.equal(body.type, 'error');
  assert.equal(body.request_id, REJECTION_REQUEST_ID);
  assert.equal(body.error.type, 'invalid_request_error');
  assert.equal(body.error.details.error_code, 'claude_code_version_too_old');
  assert.ok(body.error.message.endsWith(` ${hint}`), body.error.message);
}

const envOriginals = new Map<string, string | undefined>();

function setEnv(t: TestContext, name: string, value: string | undefined) {
  if (!envOriginals.has(name)) {
    envOriginals.set(name, process.env[name]);
    t.after(() => {
      const previous = envOriginals.get(name);
      envOriginals.delete(name);
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('billing header matches the Claude Code recipe and entrypoint label', async () => {
  assert.equal(CLAUDE_CODE_VERSION, '2.1.323');
  const header = await buildBillingHeaderValue(USER_TEXT, CLAUDE_CODE_VERSION);
  assert.equal(header, expectedHeader(USER_TEXT));
  assert.equal(
    header,
    'x-anthropic-billing-header: cc_version=2.1.323.9d5; cc_entrypoint=sdk-cli; cch=8edf5;',
  );
  assert.equal(DEFAULT_CLAUDE_CODE_ENTRYPOINT, 'sdk-cli');
  assert.equal(await buildBillingHeaderValue('abc', '2.1.300'), expectedHeader('abc', '2.1.300'));
  assert.equal(await buildBillingHeaderValue('', CLAUDE_CODE_VERSION), undefined);
  assert.equal(BILLING_HEADER_MARKER, 'x-anthropic-billing-header:');
});

test('Claude Code version targeting validates the env override and reads user-agent', async (t) => {
  assert.equal(resolveClaudeCodeVersion({}), '2.1.323');
  assert.equal(resolveClaudeCodeVersion({ [CLAUDE_CODE_VERSION_ENV]: ' 2.1.300 ' }), '2.1.300');
  assert.equal(hasClaudeCodeVersionOverride({ [CLAUDE_CODE_VERSION_ENV]: '2.1.300' }), true);
  for (const invalid of ['latest', '2.1', 'v2.1.260', '2.1.260-beta']) {
    assert.throws(
      () => resolveClaudeCodeVersion({ [CLAUDE_CODE_VERSION_ENV]: invalid }),
      /must be a bare X\.Y\.Z version/,
    );
  }
  assert.equal(readClaudeCliVersion('claude-cli/2.9.9 (external, sdk-cli)'), '2.9.9');
  assert.equal(readClaudeCliVersion('notclaude-cli/2.9.9'), undefined);
  assert.equal(higherVersion('2.1.323', '2.9.9'), '2.9.9');
  assert.equal(higherVersion('2.1.323', '2.1.200'), '2.1.323');

  setEnv(t, CLAUDE_CODE_VERSION_ENV, '2.1.300');
  const shaped = (await shapeAnthropicOAuthPayload(samplePayload())) as ReturnType<
    typeof samplePayload
  >;
  assert.equal(systemTexts(shaped)[0], expectedHeader(USER_TEXT, '2.1.300', 'sdk-cli'));

  setEnv(t, CLAUDE_CODE_VERSION_ENV, '2.1');
  await assert.rejects(
    () => shapeAnthropicOAuthPayload(samplePayload()),
    /must be a bare X\.Y\.Z version/,
  );
});

test('OAuth shaping prepends the billing block, preserves slopq prompts, and avoids duplicates', async () => {
  const payload = samplePayload({ 'anthropic-beta': 'existing-beta' });
  const shaped = (await shapeAnthropicOAuthPayload(payload)) as ReturnType<typeof samplePayload>;
  assert.notEqual(shaped, payload);
  const blocks = shaped.system as Array<{ text: string; cache_control?: unknown }>;
  assert.equal(blocks[0]?.text, expectedHeader(USER_TEXT));
  assert.equal(blocks[0]?.cache_control, undefined);
  assert.equal(blocks[1]?.text, payload.system[0]?.text);
  assert.deepEqual(blocks[1]?.cache_control, payload.system[0]?.cache_control);
  assert.equal(blocks[2]?.text, payload.system[1]?.text);
  assert.equal(shaped['anthropic-beta'], 'existing-beta');
  assert.deepEqual(shaped.messages, payload.messages);

  const slopqPrompt = [
    'You are a helpful assistant.',
    '',
    '<available_agents>\n<agent>\n<name>worker</name>\n<description>Work</description>\n</agent>\n</available_agents>',
    '',
    '<instructions source="/tmp/AGENTS.md">\nRules\n</instructions>',
  ].join('\n');
  const shapedSlopq = await shapeAnthropicOAuthPayload(
    samplePayload({ system: [{ type: 'text', text: slopqPrompt }] }),
  );
  assert.equal(systemTexts(shapedSlopq)[1], slopqPrompt);

  const duplicateHeader = expectedHeader(USER_TEXT);
  const duplicate = (await shapeAnthropicOAuthPayload(
    samplePayload({
      system: [
        { type: 'text', text: duplicateHeader },
        { type: 'text', text: 'You are a helpful assistant.' },
      ],
    }),
  )) as ReturnType<typeof samplePayload>;
  assert.equal(duplicate.system.length, 2);
  assert.equal(duplicate.system[0]?.text, duplicateHeader);

  const noUserText = samplePayload({
    messages: [{ role: 'user', content: [{ type: 'tool_result', output: 'none' }] }],
  });
  const textless = (await shapeAnthropicOAuthPayload(noUserText)) as ReturnType<
    typeof samplePayload
  >;
  assert.deepEqual(textless.system, noUserText.system);

  const other = { not: 'an anthropic payload' };
  assert.equal(await shapeAnthropicOAuthPayload(other), other);
});

test('streamSimple wrapper shapes only OAuth tokens and preserves caller callbacks', async () => {
  const stream = createAssistantMessageEventStream();
  const { calls, delegate } = capturingDelegate(stream);
  const wrapped = createAnthropicOAuthStreamSimple(delegate);

  assert.equal(isAnthropicOAuthToken(OAUTH_TOKEN), true);
  assert.equal(isAnthropicOAuthToken(API_KEY), false);
  assert.equal(isAnthropicOAuthToken(undefined), false);

  const callerFetch = (async () => okResponse()) as typeof fetch;
  const callerOnPayload = (payload: unknown) => {
    const next = payload as ReturnType<typeof samplePayload>;
    return { ...next, system: [...next.system, { type: 'text', text: 'INJECTED_BY_CALLER' }] };
  };
  assert.equal(
    wrapped(MODEL, CONTEXT, {
      apiKey: OAUTH_TOKEN,
      fetch: callerFetch,
      onPayload: callerOnPayload,
    }),
    stream,
  );
  const oauthOptions = calls[0]?.options;
  assert.equal(oauthOptions?.apiKey, OAUTH_TOKEN);
  assert.equal(typeof oauthOptions?.onPayload, 'function');
  assert.equal(typeof oauthOptions?.fetch, 'function');
  assert.notEqual(oauthOptions?.fetch, callerFetch);
  const shaped = await oauthOptions?.onPayload?.(samplePayload(), MODEL);
  assert.equal(systemTexts(shaped)[0], expectedHeader(USER_TEXT));
  assert.ok(systemTexts(shaped).includes('INJECTED_BY_CALLER'));

  let received: RequestInit | undefined;
  const baseFetch = (async (_input: unknown, init?: RequestInit) => {
    received = init;
    return okResponse();
  }) as typeof fetch;
  wrapped(MODEL, CONTEXT, { apiKey: OAUTH_TOKEN, fetch: baseFetch });
  const injectedOptions = calls[1]?.options;
  assert.equal(typeof injectedOptions?.fetch, 'function');
  const body = JSON.stringify(await injectedOptions?.onPayload?.(samplePayload(), MODEL));
  await injectedOptions?.fetch?.(MESSAGES_URL, {
    method: 'POST',
    headers: { 'user-agent': `claude-cli/${CLAUDE_CODE_VERSION}` },
    body,
  });
  assert.equal(received?.method, 'POST');
  assert.equal(received?.body, body);

  const apiFetch = (async () => okResponse()) as typeof fetch;
  const apiCallerOnPayload = (payload: unknown) => {
    const next = payload as ReturnType<typeof samplePayload>;
    return { ...next, system: [...next.system, { type: 'text', text: 'API_CALLER_BLOCK' }] };
  };
  wrapped(MODEL, CONTEXT, {
    apiKey: API_KEY,
    fetch: apiFetch,
    onPayload: apiCallerOnPayload,
  });
  const apiOptions = calls[2]?.options;
  assert.equal(apiOptions?.fetch, apiFetch);
  const apiShaped = await apiOptions?.onPayload?.(samplePayload(), MODEL);
  assert.equal(systemTexts(apiShaped)[0], samplePayload().system[0]?.text);
  assert.ok(systemTexts(apiShaped).includes('API_CALLER_BLOCK'));
  assert.ok(!systemTexts(apiShaped).some((text) => text.includes(BILLING_HEADER_MARKER)));

  wrapped(MODEL, CONTEXT, { apiKey: API_KEY });
  assert.equal(calls[3]?.options?.fetch, undefined);
  const input = samplePayload();
  assert.equal(await calls[3]?.options?.onPayload?.(input, MODEL), input);
});

test('billing version sync raises from user-agent and honors an explicit override', async (t) => {
  setEnv(t, CLAUDE_CODE_VERSION_ENV, undefined);
  const original = JSON.stringify(shapedPayload());
  const base = capturingFetch([okResponse()]);
  const sync = createBillingVersionSync(createLearnedClaudeCodeFloor(), base.fetch);
  sync.recordRequest(samplePayload());
  await sync.fetch(MESSAGES_URL, requestInit('claude-cli/2.9.9', original));
  assert.equal(base.calls.length, 1);
  assert.equal(base.calls[0]?.init?.body, JSON.stringify(shapedPayload('2.9.9')));

  const lowerBase = capturingFetch([okResponse()]);
  const lowerSync = createBillingVersionSync(createLearnedClaudeCodeFloor(), lowerBase.fetch);
  lowerSync.recordRequest(samplePayload());
  await lowerSync.fetch(MESSAGES_URL, requestInit('claude-cli/1.0.0', original));
  assert.equal(lowerBase.calls[0]?.init?.body, original);

  setEnv(t, CLAUDE_CODE_VERSION_ENV, '2.1.300');
  const overrideBase = capturingFetch([okResponse()]);
  const overrideSync = createBillingVersionSync(createLearnedClaudeCodeFloor(), overrideBase.fetch);
  overrideSync.recordRequest(samplePayload());
  const overrideBody = JSON.stringify(shapedPayload('2.1.300'));
  await overrideSync.fetch(MESSAGES_URL, requestInit('claude-cli/2.9.9', overrideBody));
  assert.equal(overrideBase.calls[0]?.init?.body, overrideBody);
});

test('claude_code_version_too_old retries once and learns the floor across requests', async (t) => {
  setEnv(t, CLAUDE_CODE_VERSION_ENV, undefined);
  const floor = createLearnedClaudeCodeFloor();
  const first = capturingFetch([tooOldResponse('2.9.0'), okResponse()]);
  const firstSync = createBillingVersionSync(floor, first.fetch);
  firstSync.recordRequest(samplePayload());
  const response = await firstSync.fetch(MESSAGES_URL, requestInit());
  assert.equal(first.calls.length, 2);
  assert.equal(response.status, 200);
  assert.equal(first.calls[1]?.init?.body, JSON.stringify(shapedPayload('2.9.0')));

  const second = capturingFetch([okResponse()]);
  const secondSync = createBillingVersionSync(floor, second.fetch);
  secondSync.recordRequest(samplePayload());
  await secondSync.fetch(MESSAGES_URL, requestInit());
  assert.equal(second.calls.length, 1);
  assert.equal(second.calls[0]?.init?.body, JSON.stringify(shapedPayload('2.9.0')));
});

test('unrecovered version rejections preserve status, headers, error_code and request_id', async (t) => {
  setEnv(t, CLAUDE_CODE_VERSION_ENV, undefined);

  const noHeader = capturingFetch([tooOldResponse('2.9.0')]);
  const noHeaderSync = createBillingVersionSync(createLearnedClaudeCodeFloor(), noHeader.fetch);
  noHeaderSync.recordRequest(samplePayload());
  const noHeaderResponse = await noHeaderSync.fetch(
    MESSAGES_URL,
    requestInit('claude-cli/2.1.323', JSON.stringify({ model: 'claude-haiku-4-5', stream: true })),
  );
  assert.equal(noHeader.calls.length, 1);
  await assertHinted(
    noHeaderResponse,
    describeRecoveryHint({
      kind: 'no-billing-header',
      userAgentVersion: '2.1.323',
    }),
  );

  const rebuildFail = capturingFetch([tooOldResponse('2.9.0')]);
  const rebuildSync = createBillingVersionSync(createLearnedClaudeCodeFloor(), rebuildFail.fetch);
  const rebuildResponse = await rebuildSync.fetch(MESSAGES_URL, requestInit());
  assert.equal(rebuildFail.calls.length, 1);
  await assertHinted(
    rebuildResponse,
    describeRecoveryHint({ kind: 'set-override', requiredVersion: '2.9.0' }),
  );

  const override = capturingFetch([tooOldResponse('2.9.0')]);
  const overrideSync = createBillingVersionSync(createLearnedClaudeCodeFloor(), override.fetch);
  overrideSync.recordRequest(samplePayload());
  setEnv(t, CLAUDE_CODE_VERSION_ENV, '2.1.260');
  const overrideResponse = await overrideSync.fetch(
    MESSAGES_URL,
    requestInit(undefined, JSON.stringify(shapedPayload('2.1.260'))),
  );
  assert.equal(override.calls.length, 1);
  await assertHinted(
    overrideResponse,
    describeRecoveryHint({
      kind: 'override',
      overrideVersion: '2.1.260',
      requiredVersion: '2.9.0',
    }),
  );

  setEnv(t, CLAUDE_CODE_VERSION_ENV, undefined);
  const twice = capturingFetch([tooOldResponse('2.9.0'), tooOldResponse('2.9.5', '2.9.0')]);
  const twiceSync = createBillingVersionSync(createLearnedClaudeCodeFloor(), twice.fetch);
  twiceSync.recordRequest(samplePayload());
  const twiceResponse = await twiceSync.fetch(MESSAGES_URL, requestInit());
  assert.equal(twice.calls.length, 2);
  await assertHinted(
    twiceResponse,
    describeRecoveryHint({ kind: 'set-override', requiredVersion: '2.9.5' }),
  );
});

test('message-thread continuations receive the billing block and version sync', async (t) => {
  setEnv(t, CLAUDE_CODE_VERSION_ENV, undefined);
  const header = expectedHeader(USER_TEXT);
  const continuation = JSON.stringify({
    model: 'claude-haiku-4-5',
    stream: true,
    messages: [{ role: 'user', content: 'next turn' }],
    thread: { type: 'continue', previous_message_id: 'msg_1' },
  });
  const spliced = withBillingBlockOnContinuation(continuation, header);
  const prefix = `{"system":[${JSON.stringify({ type: 'text', text: header })}],`;
  assert.equal(spliced, `${prefix}${continuation.slice(1)}`);

  assert.equal(
    withBillingBlockOnContinuation(
      JSON.stringify({
        model: 'claude-haiku-4-5',
        stream: true,
        system: [{ type: 'text', text: 'existing' }],
        thread: { type: 'continue', previous_message_id: 'msg_1' },
      }),
      header,
    ),
    undefined,
  );
  assert.equal(
    withBillingBlockOnContinuation(
      JSON.stringify({
        model: 'claude-haiku-4-5',
        stream: true,
        thread: { type: 'create' },
      }),
      header,
    ),
    undefined,
  );
  assert.equal(withBillingBlockOnContinuation('{"thread":{"type":"continue"', header), undefined);

  const base = capturingFetch([okResponse()]);
  const sync = createBillingVersionSync(createLearnedClaudeCodeFloor(), base.fetch);
  sync.recordRequest(samplePayload());
  await sync.fetch(MESSAGES_URL, {
    method: 'POST',
    headers: { 'user-agent': 'claude-cli/2.9.9' },
    body: continuation,
  });
  const sent = JSON.parse(base.calls[0]?.init?.body as string) as {
    system: Array<{ text: string }>;
    thread: unknown;
    messages: unknown;
  };
  assert.equal(sent.system[0]?.text, expectedHeader(USER_TEXT, '2.9.9'));
  assert.deepEqual(sent.thread, { type: 'continue', previous_message_id: 'msg_1' });
  assert.deepEqual(sent.messages, [{ role: 'user', content: 'next turn' }]);
});

test('extension wraps the built-in anthropic provider and reports status', async (t) => {
  const h = localHome(t);
  h.preload(noFetch);

  const anthropic = builtins.providers().find((provider) => provider.id === 'anthropic');
  assert.ok(anthropic);
  const stream = createAssistantMessageEventStream();
  const calls: Array<{
    kind: string;
    model: Model<Api>;
    options?: SimpleStreamOptions & Record<string, unknown>;
  }> = [];
  const base: Provider = {
    ...anthropic,
    filterModels: (models) => models,
    stream: ((
      model: Model<Api>,
      _context: TranscriptContext,
      options?: SimpleStreamOptions & Record<string, unknown>,
    ) => {
      calls.push({ kind: 'stream', model, options });
      return stream;
    }) as Provider['stream'],
    streamSimple: ((
      model: Model<Api>,
      _context: TranscriptContext,
      options?: SimpleStreamOptions & Record<string, unknown>,
    ) => {
      calls.push({ kind: 'streamSimple', model, options });
      return stream;
    }) as Provider['streamSimple'],
  };
  t.mock.method(builtins, 'providers', () => [base]);

  const errors: Error[] = [];
  const runtime = await createRuntime((error) => errors.push(error));
  assert.deepEqual(errors, []);

  const registered = runtime.registry.getProvider('anthropic');
  assert.ok(registered);
  assert.equal(registered.id, anthropic.id);
  assert.equal(registered.name, anthropic.name);
  assert.equal(registered.baseUrl, anthropic.baseUrl);
  assert.equal(registered.auth, anthropic.auth);
  assert.equal(registered.auth.apiKey?.name, 'Anthropic API key');
  assert.equal(registered.auth.oauth?.name, 'Anthropic (Claude Pro/Max)');
  assert.deepEqual(
    registered.getModels().map((model) => model.id),
    anthropic.getModels().map((model) => model.id),
  );
  assert.equal(
    registered.filterModels?.(registered.getModels(), undefined)?.length,
    registered.getModels().length,
  );

  const model = registered.getModels()[0];
  assert.ok(model);
  assert.equal(registered.streamSimple(model, CONTEXT, { apiKey: OAUTH_TOKEN }), stream);
  let call = calls.at(-1);
  assert.equal(call?.kind, 'streamSimple');
  assert.equal(typeof call?.options?.onPayload, 'function');
  assert.equal(typeof call?.options?.fetch, 'function');
  const shaped = await call?.options?.onPayload?.(samplePayload(), model);
  assert.equal(systemTexts(shaped)[0], expectedHeader(USER_TEXT, CLAUDE_CODE_VERSION));

  const beforeStream = calls.length;
  const streamOnly = {
    apiKey: OAUTH_TOKEN,
    thinkingEnabled: true,
    thinkingBudgetTokens: 2048,
    effort: 'high',
    claudeCodeToolNames: false,
  } as const;
  assert.equal(registered.stream(model, CONTEXT, streamOnly), stream);
  assert.equal(calls.length, beforeStream + 1);
  const streamCall = calls.at(-1);
  assert.equal(streamCall?.kind, 'stream');
  assert.equal(streamCall?.options?.thinkingEnabled, true);
  assert.equal(streamCall?.options?.thinkingBudgetTokens, 2048);
  assert.equal(streamCall?.options?.effort, 'high');
  assert.equal(streamCall?.options?.claudeCodeToolNames, false);
  assert.equal(typeof streamCall?.options?.onPayload, 'function');
  assert.equal(typeof streamCall?.options?.fetch, 'function');
  const streamShaped = await streamCall?.options?.onPayload?.(samplePayload(), model);
  assert.equal(systemTexts(streamShaped)[0], expectedHeader(USER_TEXT, CLAUDE_CODE_VERSION));

  const streamApiFetch = (async () => okResponse()) as typeof fetch;
  registered.stream(model, CONTEXT, { apiKey: API_KEY, fetch: streamApiFetch });
  call = calls.at(-1);
  assert.equal(call?.kind, 'stream');
  assert.equal(call?.options?.fetch, streamApiFetch);
  const streamApiInput = samplePayload();
  assert.equal(await call?.options?.onPayload?.(streamApiInput, model), streamApiInput);

  const apiFetch = (async () => okResponse()) as typeof fetch;
  registered.streamSimple(model, CONTEXT, { apiKey: API_KEY, fetch: apiFetch });
  call = calls.at(-1);
  assert.equal(call?.options?.fetch, apiFetch);
  const input = samplePayload();
  assert.equal(await call?.options?.onPayload?.(input, model), input);

  const status = h.ok(['anthropic:status']);
  assert.match(status, /^anthropic diagnostics$/m);
  assert.match(status, /^ {2}version: 3\.9\.0$/m);
  assert.match(status, /^ {4}anthropic: no OAuth login$/m);
  assert.doesNotMatch(status, /entrypoint|shaped providers|config warnings/);
  assert.equal(EXTENSION_VERSION, '3.9.0');
});

test('status handler reports account profile and hides identity unless --account', async (t) => {
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    fetchCalls++;
    const init = args[1];
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${OAUTH_TOKEN}`);
    assert.equal(headers.get('anthropic-beta'), 'oauth-2025-04-20');
    return new Response(
      JSON.stringify({
        account: { email: 'person@example.com' },
        organization: {
          organization_type: 'claude_team',
          rate_limit_tier: 'default_raven',
          seat_tier: 'team_standard',
          subscription_status: 'active',
          has_extra_usage_enabled: true,
          name: "Person's Org",
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  const handler = createStatusCommandHandler(() => ({
    version: EXTENSION_VERSION,
  }));
  const ctx = {
    print: (text: string) => outputs.push(text),
    modelRegistry: {
      async getAuth(provider: string) {
        return provider === 'anthropic' ? { auth: { apiKey: OAUTH_TOKEN } } : undefined;
      },
    },
  };
  const outputs: string[] = [];
  await handler('', ctx);
  assert.equal(fetchCalls, 1);
  assert.match(
    outputs[0] ?? '',
    /^ {4}anthropic: claude_team, seat team_standard, rate limit default_raven, subscription active, extra usage on$/m,
  );
  assert.doesNotMatch(outputs[0] ?? '', /person@example\.com/);

  outputs.length = 0;
  await handler('--account', ctx);
  assert.equal(fetchCalls, 2);
  assert.match(
    outputs[0] ?? '',
    /^ {4}anthropic: person@example\.com \(Person's Org\), claude_team/m,
  );
});
