import {
  attachCommand,
  executeCommand as runCommand,
  helpCommand,
  installCommand,
  mergeCommands,
  type CommandContext,
  type RegisteredCommand,
  type Session,
  type Slopq,
} from '@slopq/cli';
import { Command } from 'commander';

export const maxCommandChars = 8192;

interface CommandInfo {
  name: string;
  description: string;
  usage: string;
}

type CommandResult =
  | { kind: 'command'; output: string; error?: string; sessionId?: string }
  | { kind: 'prompt' };

function loginError(provider: string) {
  return new Error(
    `Login needs a terminal. Run this in your terminal instead:\nslopq login ${provider}`,
  );
}

function buildContext(
  slopq: Slopq,
  commands: readonly RegisteredCommand[],
  cwd: string,
  signal: AbortSignal | undefined,
  session: CommandContext['session'],
  open: (target: string) => void = () => {},
) {
  const registrations = mergeCommands(commands, [
    attachCommand(),
    helpCommand((context) => makeDefinitions(context.commands, context)),
  ]);
  const context: CommandContext = {
    slopq,
    cwd,
    signal,
    session,
    commands: registrations,
    print() {},
    open,
    async login(provider) {
      throw loginError(provider);
    },
  };
  return { registrations, context };
}

function makeDefinitions(registrations: readonly RegisteredCommand[], context: CommandContext) {
  const definitions = new Command('slopq').configureOutput({ getOutHelpWidth: () => 100 });
  for (const registration of registrations) {
    try {
      installCommand(definitions, registration, context);
    } catch {
      // A command that cannot register is omitted from help and execution.
    }
  }
  definitions.configureHelp({
    subcommandTerm: (command) => `/${command.createHelp().subcommandTerm(command)}`,
    visibleOptions: () => [],
    commandUsage: () => '/<command> [arguments]',
  });
  return definitions;
}

export function completionSetup(
  slopq: Slopq,
  commands: readonly RegisteredCommand[],
  session: Session,
  signal: AbortSignal | undefined,
) {
  const { registrations, context } = buildContext(slopq, commands, session.cwd, signal, session);
  return { context, menu: makeDefinitions(registrations, context).commands };
}

export function listCommands(
  slopq: Slopq,
  commands: readonly RegisteredCommand[],
  cwd: string,
  signal: AbortSignal | undefined,
): CommandInfo[] {
  const { registrations, context } = buildContext(slopq, commands, cwd, signal, {
    // Page commands always run in a chat, so list their attached forms even before one exists.
    id: 'attached',
    agent: '',
    model: '',
    tools: [],
    systemPrompt: '',
    cwd,
  });
  const definitions = makeDefinitions(registrations, context);
  return definitions
    .createHelp()
    .visibleCommands(definitions)
    .map((command) => ({
      name: command.name(),
      description: command.summary() || command.description() || '',
      usage: `/${command.createHelp().subcommandTerm(command)}`,
    }));
}

export async function executeCommand(options: {
  slopq: Slopq;
  commands: readonly RegisteredCommand[];
  session: Session;
  signal: AbortSignal;
  text: string;
}): Promise<CommandResult> {
  const { slopq, commands, session, signal, text } = options;
  let selectedId: string | undefined;
  const { registrations, context } = buildContext(
    slopq,
    commands,
    session.cwd,
    signal,
    session,
    (target) => {
      slopq.session(target);
      selectedId = target;
    },
  );
  const task = runCommand(registrations, context, text, () => 100, maxCommandChars);
  if (!task) return { kind: 'prompt' };
  const { output, error } = await task;
  return {
    kind: 'command',
    output: output.trimEnd(),
    ...(error === undefined ? {} : { error }),
    ...(selectedId === undefined ? {} : { sessionId: selectedId }),
  };
}
