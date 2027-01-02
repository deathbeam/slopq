import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  Agent,
  type AgentMessage,
  type PrepareRequestContext,
} from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  contentText,
  type ImageContent,
  lazyStream,
  type Message,
  normalizeContext,
  type UserMessage,
} from '@earendil-works/pi-ai';

import { createSlopq, type ExtensionContext } from './api.ts';
import { parseModel, readSettings } from './config.ts';
import {
  bindTools,
  checkRuntime,
  type BeforeModelCallContext,
  type Runtime,
} from './extensions.ts';
import { loadImages, saveImages } from './image.ts';
import { repairAndReadLog } from './log.ts';
import { loadCachedModels } from './models.ts';
import { readRetrySettings, streamWithRetry } from './retry.ts';
import {
  clearSessionData,
  reportLabel,
  type Notice,
  type ResponseTiming,
  type RunResult,
  type Session,
  type SessionConfig,
  type SessionMessage,
  type SessionSnapshot,
  type StoredAssistantMessage,
  type StoredUserMessage,
  sessionData,
  sessionDir,
  sumUsage,
} from './session.ts';
import { hasContent, sanitizeText } from './text.ts';
import { capToolResult } from './truncate.ts';

function snapshotNote(previous: SessionSnapshot, next: SessionSnapshot) {
  const parts: string[] = [];
  if (previous.agent !== next.agent)
    parts.push(
      `Your agent changed from ${previous.agent} to ${next.agent}. Follow the current system prompt.`,
    );
  const previousTools = new Set(previous.tools);
  const nextTools = new Set(next.tools);
  const added = next.tools.filter((name) => !previousTools.has(name));
  const removed = previous.tools.filter((name) => !nextTools.has(name));
  if (added.length) parts.push(`Tools added: ${added.join(', ')}.`);
  if (removed.length) parts.push(`Tools removed: ${removed.join(', ')}.`);
  if (previous.cwd !== next.cwd)
    parts.push(`Working directory changed from ${previous.cwd} to ${next.cwd}.`);
  if (!parts.length) return undefined;
  parts.push('Earlier statements about your role, tools or working directory are outdated.');
  return `[slopq] ${parts.join(' ')}`;
}

function prefixText(
  content: UserMessage['content'],
  prefix: string,
  separator = '\n\n',
): UserMessage['content'] {
  if (typeof content === 'string') return content ? `${prefix}${separator}${content}` : prefix;
  const [first, ...rest] = content;
  if (first?.type === 'text')
    return [
      { ...first, text: first.text ? `${prefix}${separator}${first.text}` : prefix },
      ...rest,
    ];
  return [{ type: 'text' as const, text: prefix }, ...content];
}

function toModelMessage(message: AgentMessage, note?: string): Message | undefined {
  if (message.role === 'assistant') {
    const {
      id: _,
      runId: _runId,
      contextWindow: _contextWindow,
      timing: _timing,
      ...assistant
    } = message as StoredAssistantMessage;
    return assistant;
  }
  if (message.role === 'system' || message.role === 'toolResult') return message;
  if (message.role !== 'user') return undefined;
  const { sender, meta: _meta, ...user } = message as StoredUserMessage;
  let content = user.content;
  if (sender?.reason !== undefined) content = prefixText(content, reportLabel(sender), ' ');
  if (note !== undefined) content = prefixText(content, note);
  return { ...user, content };
}

function convertToModelMessages(messages: AgentMessage[]) {
  const converted: Message[] = [];
  let previous: SessionSnapshot | undefined;
  for (const message of messages) {
    let note: string | undefined;
    const meta = message.role === 'user' ? (message as StoredUserMessage).meta : undefined;
    if (meta) {
      if (previous !== undefined) note = snapshotNote(previous, meta);
      previous = meta;
    }
    const modelMessage = toModelMessage(message, note);
    if (modelMessage !== undefined) converted.push(modelMessage);
  }
  return converted;
}

function responseTiming(
  message: AssistantMessage,
  requestedAt: number,
  firstAt: number,
  endAt: number,
): ResponseTiming | undefined {
  if (message.usage.output <= 0 && !message.content.some(hasContent)) return undefined;
  const firstTokenMs = Math.max(0, firstAt - requestedAt);
  const visibleThinking = message.content.reduce(
    (chars, block) =>
      chars + (block.type === 'thinking' && !block.redacted ? block.thinking.length : 0),
    0,
  );
  const start = (message.usage.reasoning ?? 0) > visibleThinking ? requestedAt : firstAt;
  const generationMs = endAt - start;
  const tokensPerSecond =
    message.usage.output > 0 && generationMs > 0
      ? message.usage.output / (generationMs / 1000)
      : undefined;
  return {
    firstTokenMs,
    ...(tokensPerSecond !== undefined && tokensPerSecond <= 3000 ? { generationMs } : {}),
  };
}

async function buildAgent(
  session: SessionConfig | Session,
  runtime: Runtime,
  onEvent?: Parameters<Agent['subscribe']>[0],
  getRunId?: () => string,
  signal?: AbortSignal,
  notify: (notice: Notice) => void = () => {},
  sessionId = 'id' in session ? session.id : randomUUID(),
) {
  checkRuntime(session, runtime);
  if (!session.model)
    throw new Error('Select a model with --model provider/model or configure the models setting');
  const { model: reference, thinking = 'off' } = parseModel(session.model);
  const retry = readRetrySettings(readSettings()); // Fail before the runner commits input.
  const { registry, hooks } = runtime;
  const ctx: ExtensionContext = {
    session: structuredClone(session),
    cwd: session.cwd,
    slopq: createSlopq(session),
    registry,
    data: sessionData(sessionId),
    notify: (notice) => {
      const id = notice.id ?? randomUUID();
      notify({ ...notice, id });
      return id;
    },
    get messages() {
      return agent.state.messages;
    },
    get signal() {
      return agent.signal ?? signal;
    },
  };
  const available = bindTools(runtime.tools, ctx);
  await loadCachedModels(registry);
  const slash = reference.indexOf('/');
  const model = registry.getModel(reference.slice(0, slash), reference.slice(slash + 1));
  if (!model) throw new Error(`Unknown model: ${session.model}`);
  const tools = session.tools.flatMap((name) => available.get(name) ?? []);
  const dir = 'id' in session ? sessionDir(sessionId) : undefined;
  const messagesPath = dir && join(dir, 'messages.jsonl');
  const messages: SessionMessage[] = messagesPath
    ? repairAndReadLog(messagesPath)
        .split('\n')
        .filter(Boolean)
        .map((line) => loadImages(JSON.parse(line)))
    : [];
  const modelHooks = hooks.beforeModelCall;
  async function prepareModelCall(input: BeforeModelCallContext) {
    let context = input.context;
    for (const handler of modelHooks) {
      context = (await handler({ ...input, context }, ctx)) ?? context;
    }
    return context;
  }
  let overflowUsed = false;
  const agent = new Agent({
    sessionId,
    steeringMode: 'all',
    streamFn: (model, context, options) => {
      const contextWindow = Number.isFinite(model.contextWindow) ? model.contextWindow : undefined;
      const streamOptions = {
        ...options,
        ...(session.cacheRetention === undefined ? {} : { cacheRetention: session.cacheRetention }),
      };
      return lazyStream(
        model,
        async () =>
          (async function* () {
            let requestContext = await prepareModelCall({
              model,
              context,
              options: streamOptions,
              overflow: false,
            });
            let sent: typeof context | undefined;
            let requestedAt = 0;
            const events = streamWithRetry(
              model,
              streamOptions,
              (requestOptions) => {
                requestedAt = performance.now();
                sent = requestContext;
                return registry.streamSimple(model, requestContext, requestOptions);
              },
              async () => {
                if (overflowUsed) return false;
                const replacement = await prepareModelCall({
                  model,
                  context,
                  options: streamOptions,
                  overflow: true,
                });
                if (isDeepStrictEqual(replacement, sent)) return false;
                overflowUsed = true;
                requestContext = replacement;
                return true;
              },
              retry,
            );
            let firstAt: number | undefined;
            for await (const event of events) {
              const now = performance.now();
              firstAt ??= now;
              if (event.type === 'done' || event.type === 'error') {
                const message = (
                  event.type === 'done' ? event.message : event.error
                ) as StoredAssistantMessage;
                message.contextWindow = contextWindow;
                if (event.type === 'done') {
                  const timing = responseTiming(event.message, requestedAt, firstAt, now);
                  if (timing) message.timing = timing;
                }
              }
              yield event;
            }
          })(),
        undefined,
        streamOptions.signal,
      );
    },
    convertToLlm: convertToModelMessages,
    initialState: {
      systemPrompt: session.systemPrompt,
      model,
      thinkingLevel: thinking,
      tools,
      messages,
    },
    async prepareRequest(request) {
      for (const handler of hooks.prepareRequest) {
        const update = await handler(request, ctx);
        request = {
          model: update?.model ?? request.model,
          thinkingLevel: update?.thinkingLevel ?? request.thinkingLevel,
          context: { ...(update?.context ?? request.context), tools },
        };
      }
      return request;
    },
    async beforeToolCall(input) {
      for (const handler of hooks.beforeToolCall) {
        const decision = await handler(input, ctx);
        if (decision?.block) return decision;
      }
    },
    async afterToolCall(input) {
      let { result, isError } = input;
      for (const handler of hooks.afterToolCall) {
        const update = await handler({ ...input, result, isError }, ctx);
        if (!update) continue;
        result = { ...result };
        // As in Pi, replacing content invalidates any earlier structured content.
        if (update.content) {
          result.content = update.content;
          delete result.structuredContent;
        }
        if (update.structuredContent != null) result.structuredContent = update.structuredContent;
        if (update.details != null) result.details = update.details;
        if (update.usage != null) result.usage = update.usage;
        if (update.terminate != null) result.terminate = update.terminate;
        isError = update.isError ?? isError;
      }
      result = capToolResult(result) ?? result;
      if (result !== input.result) return { ...result, isError };
    },
  });
  agent.subscribe((event) => {
    if (event.type === 'agent_start') overflowUsed = false;
  });
  if (messagesPath) {
    let assistantId: string | undefined;
    agent.subscribe((event) => {
      if (event.type === 'message_start' && event.message.role === 'assistant') {
        assistantId = randomUUID();
        (event.message as StoredAssistantMessage).id = assistantId;
      } else if (event.type === 'message_end' && event.message.role !== 'system') {
        if (event.message.role === 'assistant') {
          const message = event.message as StoredAssistantMessage;
          message.id = assistantId;
          message.runId = getRunId?.();
        }
        appendFileSync(messagesPath, `${JSON.stringify(saveImages(event.message))}\n`);
      }
    });
  }
  if (onEvent) agent.subscribe(onEvent);
  agent.subscribe(async (event) => {
    if (event.type !== 'message_end') return;
    for (const handler of hooks.messageEnd) {
      try {
        await handler(event, ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : error;
        console.error(
          'slopq: messageEnd:',
          process.stderr.isTTY ? sanitizeText(String(message)) : message,
        );
      }
    }
  });
  return { agent, ctx };
}

async function nextRequest(agent: Agent, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let request: PrepareRequestContext = {
    context: {
      messages: agent.state.messages.slice(),
      tools: agent.state.tools.slice(),
    },
    model: agent.state.model,
    thinkingLevel: agent.state.thinkingLevel,
  };
  const update = await agent.prepareRequest?.(request, signal);
  if (update) {
    request = {
      context: update.context ?? request.context,
      model: update.model ?? request.model,
      thinkingLevel: update.thinkingLevel ?? request.thinkingLevel,
    };
  }
  // normalizeContext does not add tools; the system message in messages carries the prompt and tools.
  const context = normalizeContext({
    messages: await agent.convertToLlm(request.context.messages),
  });
  return { context, model: request.model };
}

export async function createAgent(
  session: SessionConfig | Session,
  runtime: Runtime,
  onEvent?: Parameters<Agent['subscribe']>[0],
  getRunId?: () => string,
  notify?: (notice: Notice) => void,
): Promise<Agent> {
  return (await buildAgent(session, runtime, onEvent, getRunId, undefined, notify)).agent;
}

export async function createAgentContext(session: Session, runtime: Runtime, signal?: AbortSignal) {
  const { agent, ctx } = await buildAgent(session, runtime, undefined, undefined, signal);
  return { ctx, nextRequest: () => nextRequest(agent, signal) };
}

export async function run(
  config: SessionConfig,
  text: string,
  runtime: Runtime,
  signal?: AbortSignal,
  images?: ImageContent[],
): Promise<RunResult> {
  signal?.throwIfAborted();
  const sessionId = randomUUID();
  try {
    const agent = (
      await buildAgent(config, runtime, undefined, undefined, undefined, undefined, sessionId)
    ).agent;
    signal?.throwIfAborted();
    function cancel() {
      return agent.abort();
    }
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await agent.prompt(text, images);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    signal?.throwIfAborted();
    const messages = agent.state.messages;
    const last = messages.at(-1);
    if (
      last?.role !== 'assistant' ||
      last.stopReason === 'error' ||
      last.stopReason === 'aborted'
    ) {
      throw new Error(agent.state.errorMessage || 'No final answer');
    }
    return {
      text: contentText(last.content),
      stopReason: last.stopReason,
      model: `${last.provider}/${last.model}`,
      usage: sumUsage(
        messages.filter((message) => message.role === 'assistant').map((message) => message.usage),
      ),
    };
  } finally {
    clearSessionData(sessionId);
  }
}
