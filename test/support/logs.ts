import type { LogOptions, Slopq } from '../../packages/cli/src/api.ts';
import type { SessionEvent, SessionMessage } from '../../packages/cli/src/session.ts';

export async function readMessages(
  scope: Pick<Slopq, 'logs'>,
  id: string,
  options: LogOptions = {},
) {
  const messages: SessionMessage[] = [];
  for await (const update of scope.logs(id, { ...options, type: ['message'] })) {
    if (update.type === 'message') messages.push(update.message);
  }
  return messages;
}

export async function readEvents(scope: Pick<Slopq, 'logs'>, id: string, options: LogOptions = {}) {
  const events: SessionEvent[] = [];
  for await (const update of scope.logs(id, { ...options, type: ['event'] })) {
    if (update.type === 'event') events.push(update.event);
  }
  return events;
}
