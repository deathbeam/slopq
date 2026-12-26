import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

import { Agent, type PrepareRequestContext } from '@earendil-works/pi-agent-core';
import { contentText, normalizeContext } from '@earendil-works/pi-ai';

import { createSlopq } from './api.ts';
import { createCompaction } from './compaction.ts';
import { readSettings } from './config.ts';
import { bindTools, type ExtensionContext, type Runtime } from './extensions.ts';
import { loadImages, repairAndReadLog, saveImages } from './log.ts';
import { loadCachedModels } from './models.ts';
import { readRetrySettings } from './retry.ts';
import { type Session, type SessionConfig, type SessionMessage, sessionDir } from './session.ts';
import { sanitizeText } from './text.ts';
import { capToolResult } from './truncate.ts';

export async function createAgent(
  session: SessionConfig | Session,
  runtime: Runtime,
  onEvent?: Parameters<Agent['subscribe']>[0],
  onContextWindow?: (contextWindow: number) => void,
  signal?: AbortSignal,
): Promise<Agent> {
  if (runtime.errors[0]) throw runtime.errors[0];
  if (!session.model)
    throw new Error('Select a model with --model provider/model or configure the agent');
  const retry = readRetrySettings(readSettings()); // Fail before the runner commits input.
  const { registry, hooks } = runtime;
  const ctx: ExtensionContext = {
    session: structuredClone(session),
    cwd: session.cwd,
    slopq: createSlopq(session),
    registry,
    get messages() {
      return agent.state.messages;
    },
    get signal() {
      return agent.signal ?? signal;
    },
  };
  const available = bindTools(runtime.tools, ctx);
  await loadCachedModels(registry);
  const slash = session.model.indexOf('/');
  const provider = session.model.slice(0, slash);
  const model = registry.getModel(provider, session.model.slice(slash + 1));
  if (!model) throw new Error(`Unknown model: ${session.model}`);
  const tools = session.tools.map((name) => {
    const tool = available.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    return tool;
  });
  const sessionId = 'id' in session ? session.id : randomUUID();
  const dir = 'id' in session ? sessionDir(sessionId) : undefined;
  const history = dir && join(dir, 'messages.jsonl');
  const messages: SessionMessage[] = history
    ? repairAndReadLog(history)
        .split('\n')
        .filter(Boolean)
        .map((line) => loadImages(JSON.parse(line)))
    : [];
  const compaction = createCompaction(registry, sessionId, dir, retry);
  const agent = new Agent({
    sessionId,
    steeringMode: 'all',
    streamFn: (model, context, options) => {
      onContextWindow?.(model.contextWindow);
      return compaction.streamFn(model, context, {
        ...options,
        ...(session.cacheRetention === undefined ? {} : { cacheRetention: session.cacheRetention }),
      });
    },
    initialState: {
      systemPrompt: session.systemPrompt,
      model,
      thinkingLevel: session.thinking,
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
    async transformContext(messages) {
      for (const handler of hooks.transformContext)
        messages = (await handler(messages, ctx)) ?? messages;
      return messages;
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
    if (event.type === 'agent_start') compaction.startRun();
  });
  if (history) {
    agent.subscribe((event) => {
      if (event.type === 'message_end' && event.message.role !== 'system') {
        appendFileSync(history, `${JSON.stringify(saveImages(event.message))}\n`);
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
          'slopq: message_end:',
          process.stderr.isTTY ? sanitizeText(String(message)) : message,
        );
      }
    }
  });
  return agent;
}

export async function nextRequest(agent: Agent, signal?: AbortSignal) {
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
  const messages = agent.transformContext
    ? await agent.transformContext(request.context.messages, signal)
    : request.context.messages;
  // normalizeContext does not add tools; the system message in messages carries the prompt and tools.
  const context = normalizeContext({ messages: await agent.convertToLlm(messages) });
  return { context, model: request.model };
}

export async function run(
  config: SessionConfig,
  text: string,
  runtime: Runtime,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const agent = await createAgent(config, runtime);
  signal?.throwIfAborted();
  function cancel() {
    return agent.abort();
  }
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await agent.prompt(text);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
  signal?.throwIfAborted();
  const last = agent.state.messages.at(-1);
  if (last?.role !== 'assistant' || last.stopReason === 'error' || last.stopReason === 'aborted') {
    throw new Error(agent.state.errorMessage || 'No final answer');
  }
  return contentText(last.content);
}
