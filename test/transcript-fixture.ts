import type {
  AssistantMessage,
  JsonObject,
  ToolCall,
  ToolResultMessage,
} from '@earendil-works/pi-ai';
import type { SessionEvent, SessionMessage } from '../src/session.ts';

export type EventFixture = Partial<SessionEvent> & { type: SessionEvent['type']; text?: string };
export const lines = (...items: (EventFixture | Partial<SessionMessage>)[]) =>
  items.map((item) => `${JSON.stringify(item)}\n`).join('');

export const start = (id: string) =>
  ({ type: 'tool_execution_start', toolCallId: id, toolName: 'sample' }) as const;
export const end = (id: string) => ({ ...start(id), type: 'tool_execution_end' }) as const;
export const call = (id: string, args: JsonObject): ToolCall => ({
  type: 'toolCall',
  id,
  name: 'sample',
  arguments: args,
});
export const assistant = (...content: ToolCall[]) =>
  ({ role: 'assistant', content }) as AssistantMessage;
export const result = (
  toolCallId: string,
  text: string,
  durationMs?: number,
): ToolResultMessage => ({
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
});
