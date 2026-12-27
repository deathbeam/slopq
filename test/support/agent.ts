import { createAgent } from '../../src/agent.ts';
import { createRuntime } from '../../src/extensions.ts';

type Args = Parameters<typeof createAgent>;

export async function freshAgent(session: Args[0], onEvent?: Args[2], notify?: Args[5]) {
  return createAgent(session, await createRuntime(), onEvent, undefined, undefined, notify);
}
