import type {
  AssistantMessage,
  JsonObject,
  ToolCall,
  ToolResultMessage,
} from '@earendil-works/pi-ai';

import type { SessionEvent, SessionMessage } from '../src/session.ts';

export type EventFixture = Partial<SessionEvent> & { type: SessionEvent['type']; text?: string };

export function lines(...items: (EventFixture | Partial<SessionMessage>)[]) {
  return items.map((item) => `${JSON.stringify(item)}\n`).join('');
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
