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
  modelText,
  type Notice,
  type RunResult,
  type Sender,
  type Session,
  type SessionConfig,
  type SessionMessage,
  type StoredAssistantMessage,
  sessionData,
  sessionDir,
  sumUsage,
} from './session.ts';
import { sanitizeText } from './text.ts';
import { capToolResult } from './truncate.ts';

function toModelMessage(message: AgentMessage): Message | undefined {
  if (message.role === 'assistant') {
    const { id: _, ...assistant } = message as StoredAssistantMessage;
    return assistant;
  }
  if (message.role === 'system' || message.role === 'toolResult') return message;
  if (message.role !== 'user') return undefined;
  const { sender, ...user } = message as UserMessage & { sender?: Sender };
  if (sender?.reason === undefined) return user;
  const content =
    typeof user.content === 'string'
      ? modelText(user.content, sender)
      : user.content[0]?.type === 'text'
        ? [
            { ...user.content[0], text: modelText(user.content[0].text, sender) },
            ...user.content.slice(1),
          ]
        : [{ type: 'text' as const, text: modelText('', sender) }, ...user.content];
  return { ...user, content };
}

async function buildAgent(
  session: SessionConfig | Session,
  runtime: Runtime,
  onEvent?: Parameters<Agent['subscribe']>[0],
  onContextWindow?: (contextWindow: number) => void,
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
      onContextWindow?.(model.contextWindow);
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
            yield* streamWithRetry(
              model,
              streamOptions,
              (requestOptions) => {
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
          })(),
        undefined,
        streamOptions.signal,
      );
    },
    convertToLlm: (messages) =>
      messages.map(toModelMessage).filter((message): message is Message => message !== undefined),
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
        if (event.message.role === 'assistant')
          (event.message as StoredAssistantMessage).id = assistantId;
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
  onContextWindow?: (contextWindow: number) => void,
  notify?: (notice: Notice) => void,
): Promise<Agent> {
  return (await buildAgent(session, runtime, onEvent, onContextWindow, undefined, notify)).agent;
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
