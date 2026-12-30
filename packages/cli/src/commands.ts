import { Argument, Command, Option } from 'commander';

import { resolvePath } from './config.ts';
import type { CommandContext, RegisteredCommand } from './extensions.ts';

const completionSources = new WeakMap<Argument | Option, Completion>();
const commandExamples = new WeakMap<Command, CommandExamples>();

export type CommandExamples = readonly (readonly [string, string])[];

/**
 * Built-in completion source for an argument or option in a command completion menu.
 * `related-session` completes the attached session, its parent, and the direct children of either;
 * `any-session` completes every saved session; `model` completes models of providers with credentials.
 */
export type CompletionKind =
  | 'related-session'
  | 'any-session'
  | 'agent'
  | 'provider'
  | 'directory'
  | 'model';

/** An item returned by a custom completion function. The menu matches `value` and inserts it, then shows `description`. */
export interface CompletionItem {
  value: string;
  description?: string;
}

/** Receives the earlier positional values and returns items to offer, sync or async. */
export type CompletionFunction = (
  values: readonly string[],
) => CompletionItem[] | Promise<CompletionItem[]>;

export type Completion = CompletionKind | CompletionFunction;

/** Tags an argument or option with a built-in completion kind or custom completion function. */
export function withCompletion<T extends Argument | Option>(value: T, completion: Completion): T {
  completionSources.set(value, completion);
  return value;
}

/**
 * Returns the completion source attached to an argument or option by `withCompletion`.
 * A `CompletionKind` names a built-in source; a function receives the earlier positional values.
 */
export function getCompletion(value: Argument | Option) {
  return completionSources.get(value);
}

/**
 * Attaches examples to a command for the main `slopq --help` page.
 * The examples appear under `Examples:` while the command is installed, not in `/help` or the command's own help.
 */
export function withExamples<T extends Command>(command: T, examples: CommandExamples): T {
  commandExamples.set(command, examples);
  return command;
}

/** Returns the examples attached to a command by `withExamples`. */
export function getExamples(command: Command) {
  return commandExamples.get(command);
}

/**
 * Session ID argument: required, or optional and defaulting to the attached session,
 * with `related-session` completion.
 */
export function sessionArgument(context: CommandContext) {
  const id = context.session?.id;
  const argument = new Argument(id === undefined ? '<id>' : '[id]', 'session ID');
  if (id !== undefined) argument.default(id, 'attached session');
  return withCompletion(argument, 'related-session');
}

/** Adds the shared `--cwd` option, resolving paths from `context.cwd` and completing directories. */
export function cwdOption(context: CommandContext, description = 'working directory') {
  return withCompletion(
    new Option('--cwd <path>', description).argParser((path: string) =>
      resolvePath(context.cwd, path),
    ),
    'directory',
  );
}

export function agentOption(defaultAgent?: string) {
  const option = new Option('--agent <name>', 'agent to use');
  return withCompletion(
    defaultAgent === undefined ? option : option.default(defaultAgent),
    'agent',
  );
}

export function modelOption() {
  return withCompletion(
    new Option(
      '--model <provider/model[:thinking]>',
      'override agent model and thinking (default: off)',
    ),
    'model',
  );
}

/**
 * Installs a registered command on a parser under its name and returns the Commander command.
 * Non-empty `source` marks an extension command, which Commander lists under Extensions help.
 * The registrar receives `context` as given, so pass `{ ...ctx, print }` to capture another command's output.
 * To run another command, build a parser with `new Command('slopq')`, call `exitOverride()`, and detect usage
 * errors by an error with a `commander.*` `code`.
 */
export function installCommand(
  parser: Command,
  command: RegisteredCommand,
  context: CommandContext,
) {
  const installed = new Command(command.name).copyInheritedSettings(parser);
  if (command.source) installed.helpGroup('Extensions:');
  command.registrar(installed, context);
  parser.addCommand(installed);
  return installed;
}

/**
 * Returns the base commands with any command of the same name replaced by a supplied command.
 * Supplied commands with new names are appended.
 */
export function mergeCommands(
  base: readonly RegisteredCommand[],
  supplied: readonly RegisteredCommand[],
) {
  return [...new Map([...base, ...supplied].map((command) => [command.name, command])).values()];
}

/** Registers `/attach`, which opens a session through the command context. */
export function attachCommand(): RegisteredCommand {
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

/** Registers `/help`, which renders the definitions returned by `getDefinitions` through the command context. */
export function helpCommand(
  getDefinitions: (context: CommandContext) => Command,
): RegisteredCommand {
  return {
    name: 'help',
    source: '',
    registrar(command, context) {
      command
        .description('List commands')
        .addArgument(
          withCompletion(command.createArgument('[command]', 'command name'), () =>
            getDefinitions(context).commands.map((item) => ({
              value: item.name(),
              description: item.summary() || item.description(),
            })),
          ),
        )
        .action((name?: string) => {
          const definitions = getDefinitions(context);
          const target = name
            ? definitions.commands.find((item) => item.name() === name)
            : definitions;
          if (!target) throw new Error(`Unknown command '${name}'`);
          target.configureOutput({ writeOut: context.print }).outputHelp();
        });
    },
  };
}

/** Splits command input into words, keeping each raw word (quotes included) and whether a quote is open or the cursor is inside a word. */
export function tokenize(text: string) {
  const open = !/^(?:\s|[^\s"']|"[^"]*"|'[^']*')*$/.test(text);
  const words = [...text.matchAll(/(?:[^\s"']|"[^"]*"?|'[^']*'?)+/g)].map((match) => {
    const raw = match[0];
    return { raw, value: raw.replace(/"([^"]*)"?|'([^']*)'?/g, (_, a, b) => a ?? b) };
  });
  const inWord = open || (text.length > 0 && !/\s$/.test(text));
  return { words, open, inWord };
}

/**
 * Runs the registered slash command named by `text`, capturing its output and failure.
 * Returns undefined when `text` does not name a registered command, so a UI can send it as a prompt.
 * Rejects a registered command longer than `maxLength` before running it.
 */
export function executeCommand(
  registrations: readonly RegisteredCommand[],
  context: CommandContext,
  text: string,
  helpWidth: () => number,
  maxLength?: number,
): Promise<{ output: string; error?: string }> | undefined {
  const parsed = tokenize(text.slice(1));
  const args = parsed.words.map((word, index) => (index === 0 ? word.raw : word.value));
  const registered = registrations.find((command) => command.name === args[0]);
  if (!registered) return;
  if (parsed.open) return Promise.resolve({ output: '', error: 'Unmatched quote' });
  if (maxLength !== undefined && text.length > maxLength) {
    return Promise.reject(new Error('command is too long'));
  }
  let output = '';
  function print(value: string) {
    output += `${value}\n`;
  }
  const parser = new Command('slopq')
    .enablePositionalOptions()
    .configureOutput({
      writeOut: (value) => {
        output += value;
      },
      writeErr: (value) => {
        output += value;
      },
      outputError: (value, write) => write(value),
      getOutHelpWidth: helpWidth,
    })
    .exitOverride();
  return (async () => {
    let error: string | undefined;
    try {
      installCommand(parser, registered, { ...context, print });
      await parser.parseAsync(args, { from: 'user' });
    } catch (failure) {
      if (
        failure instanceof Error &&
        'code' in failure &&
        typeof failure.code === 'string' &&
        failure.code.startsWith('commander.')
      ) {
        return { output };
      }
      const message = failure instanceof Error ? failure.message : String(failure);
      error = registered.source ? `${registered.source}: ${message}` : message;
    }
    return { output, ...(error === undefined ? {} : { error }) };
  })();
}

export async function withSignal<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  function cancel(signal: NodeJS.Signals) {
    controller.abort(new Error(`Interrupted by ${signal}`));
  }
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    return await operation(controller.signal);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
