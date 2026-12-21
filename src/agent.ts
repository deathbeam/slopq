import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { Agent, type AgentContext } from '@earendil-works/pi-agent-core';
import { contentText } from '@earendil-works/pi-ai';
import type { ExtensionContext } from './extension.ts';
import {
  readLog,
  type Session,
  type SessionConfig,
  type SessionMessage,
  sessionDir,
} from './session.ts';
import { createSlopq } from './slopq.ts';
import { createRegistry, loadExtensions } from './tools.ts';
import { safe } from './view.ts';

function hookInput<T extends { context: AgentContext }>(input: T) {
  const tools = (input.context.tools ?? []).map(({ execute, prepareArguments, ...definition }) => ({
    ...structuredClone(definition),
    execute,
    prepareArguments,
  }));
  return { ...input, context: { ...input.context, tools } };
}

export async function createAgent(
  session: SessionConfig | Session,
  onEvent?: Parameters<Agent['subscribe']>[0],
): Promise<Agent> {
  if (!session.model)
    throw new Error('Select provider/model with --model, SLOPQ_MODEL or agent frontmatter');
  const registry = createRegistry();
  const ctx: ExtensionContext = {
    session: structuredClone(session),
    slopq: createSlopq(session),
    models: registry,
    get messages() {
      return agent.state.messages;
    },
    get signal() {
      return agent.signal;
    },
  };
  const { tools: available, hooks } = await loadExtensions(ctx);
  const slash = session.model.indexOf('/');
  const provider = session.model.slice(0, slash);
  const model = registry.getModel(provider, session.model.slice(slash + 1));
  if (!model) throw new Error(`Unknown model: ${session.model}`);
  const tools = session.tools.map((name) => {
    const tool = available.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    return tool;
  });
  const id = 'id' in session ? session.id : undefined;
  const history = id && join(sessionDir(id), 'messages.jsonl');
  const messages: SessionMessage[] = history
    ? readLog(history)
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  const agent = new Agent({
    sessionId: id ?? randomUUID(),
    streamFn: registry.streamSimple.bind(registry),
    initialState: {
      systemPrompt: session.systemPrompt,
      model,
      thinkingLevel: session.thinking,
      tools,
      messages,
    },
    async prepareRequest(request) {
      for (const handler of hooks.prepareRequest) {
        request = hookInput(request);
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
        const decision = await handler(hookInput(input), ctx);
        if (decision?.block) return decision;
      }
    },
    async afterToolCall(input) {
      let { result, isError } = input;
      for (const handler of hooks.afterToolCall) {
        const update = await handler({ ...hookInput(input), result, isError }, ctx);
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
      if (result !== input.result) return { ...result, isError };
    },
  });
  if (history) {
    agent.subscribe((event) => {
      if (event.type === 'message_end' && event.message.role !== 'system') {
        appendFileSync(history, `${JSON.stringify(event.message)}\n`);
      }
    });
  }
  if (onEvent) agent.subscribe(onEvent);
  agent.subscribe(async (event) => {
    if (event.type !== 'message_end') return;
    for (const handler of hooks.message_end) {
      try {
        await handler(event, ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : error;
        console.error(
          'slopq: message_end:',
          process.stderr.isTTY ? safe(String(message)) : message,
        );
      }
    }
  });
  return agent;
}

export async function run(
  config: SessionConfig,
  text: string,
  signal?: AbortSignal,
  onPrompt?: () => void,
): Promise<string> {
  signal?.throwIfAborted();
  const agent = await createAgent(config);
  signal?.throwIfAborted();
  const cancel = () => agent.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    onPrompt?.();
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
