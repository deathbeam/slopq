import { createAgent } from '../../packages/cli/src/agent.ts';
import { loadRuntime } from '../../packages/cli/src/extensions.ts';

type Args = Parameters<typeof createAgent>;

export async function freshAgent(session: Args[0], onEvent?: Args[2], notify?: Args[4]) {
  return createAgent(session, await loadRuntime(), onEvent, undefined, notify);
}
