import { createAgent } from '../../packages/cli/src/agent.ts';
import { createRuntime } from '../../packages/cli/src/extensions.ts';

type Args = Parameters<typeof createAgent>;

export async function freshAgent(session: Args[0], onEvent?: Args[2], notify?: Args[5]) {
  return createAgent(session, await createRuntime(), onEvent, undefined, undefined, notify);
}
