import {
  installCommand,
  mergeCommands,
  tokenize,
  withCompletion,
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

function isCommanderError(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('commander.')
  );
}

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
  handlers: {
    print?: (value: string) => void;
    open?: (target: string) => void;
  } = {},
) {
  const registrations = mergeCommands(commands, [attachCommand(), helpRegistration()]);
  const context: CommandContext = {
    slopq,
    cwd,
    signal,
    session,
    commands: registrations,
    print: handlers.print ?? (() => {}),
    open: handlers.open ?? (() => {}),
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

function helpRegistration(): RegisteredCommand {
  return {
    name: 'help',
    source: '',
    registrar(command, context) {
      command
        .description('List commands')
        .addArgument(
          withCompletion(command.createArgument('[command]', 'command name'), () => {
            const definitions = makeDefinitions(context.commands, context);
            return definitions.commands.map((item) => ({
              value: item.name(),
              description: item.summary() || item.description(),
            }));
          }),
        )
        .action((name?: string) => {
          const definitions = makeDefinitions(context.commands, context);
          const target = name
            ? definitions.commands.find((item) => item.name() === name)
            : definitions;
          if (!target) throw new Error(`Unknown command '${name}'`);
          target.configureOutput({ writeOut: context.print }).outputHelp();
        });
    },
  };
}

function attachCommand(): RegisteredCommand {
  return {
    name: 'attach',
    source: '',
    registrar(command, context) {
      command
        .helpGroup('Extensions:')
        .description('Attach to a session')
        .addArgument(
          withCompletion(command.createArgument('<id>', 'session ID'), 'related-session'),
        )
        .action((target: string) => context.open(target));
    },
  };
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
  const parsed = tokenize(text.slice(1));
  const args = parsed.words.map((word, index) => (index === 0 ? word.raw : word.value));
  const name = args[0];
  let selectedId: string | undefined;
  let output = '';
  const { registrations, context } = buildContext(slopq, commands, session.cwd, signal, session, {
    print(value) {
      output += `${value}\n`;
    },
    open(target) {
      slopq.session(target);
      selectedId = target;
    },
  });
  const registered = registrations.find((command) => command.name === name);
  if (parsed.open && registered) return { kind: 'command', output: '', error: 'Unmatched quote' };
  if (!registered) return { kind: 'prompt' };
  if (text.length > maxCommandChars) throw new Error('command is too long');
  const parser = new Command('slopq');
  parser
    .enablePositionalOptions()
    .configureOutput({
      writeOut: (value) => {
        output += value;
      },
      writeErr: (value) => {
        output += value;
      },
      outputError: (value, write) => write(value),
      getOutHelpWidth: () => 100,
    })
    .exitOverride();
  let failure: string | undefined;
  try {
    installCommand(parser, registered, context);
    await parser.parseAsync(args, { from: 'user' });
  } catch (error) {
    if (!isCommanderError(error)) {
      const message = error instanceof Error ? error.message : String(error);
      failure = registered.source ? `${registered.source}: ${message}` : message;
    }
  }
  return {
    kind: 'command',
    output: output.trimEnd(),
    ...(failure === undefined ? {} : { error: failure }),
    ...(selectedId === undefined ? {} : { sessionId: selectedId }),
  };
}
