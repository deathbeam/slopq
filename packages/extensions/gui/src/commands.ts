import {
  createCommands,
  type CommandContext,
  type Commands,
  type ExtensionAPI,
  type RegisteredCommand,
  type Session,
  type Slopq,
} from '@slopq/cli';

export const maxCommandChars = 8192;

type CommandResult =
  | { kind: 'command'; output: string; error?: string; sessionId?: string }
  | { kind: 'prompt' };

export function createGuiCommands(
  slopq: Slopq,
  registry: ExtensionAPI['registry'],
  commands: readonly RegisteredCommand[],
  cwd: string,
  signal: AbortSignal | undefined,
  session: CommandContext['session'],
  open: (target: string) => void | Promise<void> = () => {},
): Commands {
  return createCommands(
    {
      slopq,
      cwd,
      signal,
      session,
      commands,
      print() {},
      open,
      async login(provider) {
        throw new Error(
          `Login needs a terminal. Run this in your terminal instead:\nslopq login ${provider}`,
        );
      },
    },
    registry,
    { helpWidth: () => 100 },
  );
}

export async function executeCommand(options: {
  slopq: Slopq;
  registry: ExtensionAPI['registry'];
  commands: readonly RegisteredCommand[];
  session: Session;
  signal: AbortSignal;
  text: string;
}): Promise<CommandResult> {
  const { slopq, registry, commands, session, signal, text } = options;
  let selectedId: string | undefined;
  const runner = createGuiCommands(
    slopq,
    registry,
    commands,
    session.cwd,
    signal,
    session,
    (target) =>
      slopq.get(target).then(() => {
        selectedId = target;
      }),
  );
  const [name] = text.slice(1).trimStart().split(/\s/);
  if (text.length > maxCommandChars && runner.list.some((command) => command.name === name)) {
    throw new Error('command is too long');
  }
  const task = runner.run(text);
  if (!task) return { kind: 'prompt' };
  const { output, error } = await task;
  return {
    kind: 'command',
    output: output.trimEnd(),
    ...(error === undefined ? {} : { error }),
    ...(selectedId === undefined ? {} : { sessionId: selectedId }),
  };
}
