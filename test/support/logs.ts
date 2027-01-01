import type { TestContext } from 'node:test';

import { createSlopq, type Slopq } from '../../packages/cli/src/api.ts';
import type {
  SessionEvent,
  SessionMessage,
  TranscriptUpdate,
} from '../../packages/cli/src/session.ts';

export async function readMessages(scope: Pick<Slopq, 'logs'>, id: string) {
  const messages: SessionMessage[] = [];
  for await (const update of scope.logs(id, { type: ['message'] })) {
    if (update.type === 'message') messages.push(update.message);
  }
  return messages;
}

export async function readEvents(scope: Pick<Slopq, 'logs'>, id: string) {
  const events: SessionEvent[] = [];
  for await (const update of scope.logs(id, { type: ['event'] })) {
    if (update.type === 'event') events.push(update.event);
  }
  return events;
}

export function follow(t: TestContext, id: string, apply: (update: TranscriptUpdate) => void) {
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().logs(id, {
      watch: true,
      signal: controller.signal,
    })) {
      apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  return { controller, watching };
}
