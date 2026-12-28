import type {
  AssistantMessage,
  JsonObject,
  ToolCall,
  ToolResultMessage,
  Usage,
} from '@earendil-works/pi-ai';

import type { SessionEvent, SessionMessage } from '../../packages/slopq/src/session.ts';

export type EventFixture = Partial<SessionEvent> & { type: SessionEvent['type']; text?: string };

export function lines(...items: (EventFixture | Partial<SessionMessage>)[]) {
  return items.map((item) => `${JSON.stringify(item)}\n`).join('');
}

export function usage(input: number, output: number, cacheRead: number, cacheWrite: number): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function assistantUsage(
  timestamp: number,
  {
    model = 'faux/faux-1',
    cost = 0,
    input = 0,
    output = 0,
    cacheRead = 0,
    cacheWrite = 0,
    stopReason = 'stop',
  }: {
    model?: string;
    cost?: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    stopReason?: 'stop' | 'error' | 'aborted';
  } = {},
): AssistantMessage {
  const slash = model.indexOf('/');
  const tokens = usage(input, output, cacheRead, cacheWrite);
  return {
    ...assistant(),
    api: 'faux',
    provider: model.slice(0, slash),
    model: model.slice(slash + 1),
    usage: { ...tokens, cost: { ...tokens.cost, total: cost } },
    stopReason,
    timestamp,
  };
}

export function start(id: string) {
  return { type: 'tool_execution_start', toolCallId: id, toolName: 'sample' } as const;
}

export function end(id: string) {
  return { ...start(id), type: 'tool_execution_end' } as const;
}

export function call(id: string, args: JsonObject): ToolCall {
  return {
    type: 'toolCall',
    id,
    name: 'sample',
    arguments: args,
  };
}

export function assistant(...content: ToolCall[]) {
  return { role: 'assistant', content } as AssistantMessage;
}

export function result(toolCallId: string, text: string, durationMs?: number): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'sample',
    timestamp: 0,
    isError: false,
    durationMs,
    details: { private: true },
    content: [
      { type: 'image', data: 'private', mimeType: 'image/png' },
      { type: 'text', text },
    ],
  };
}
