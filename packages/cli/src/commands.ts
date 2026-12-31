import { statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Models } from '@earendil-works/pi-ai';
import { Argument, Command, Option } from 'commander';

import { parseModel, resolvePath } from './config.ts';
import type { CommandContext, RegisteredCommand } from './extensions.ts';
import type { SessionSummary } from './session.ts';
import { oneLine, sanitizeText, sessionSubject } from './text.ts';

const completionSources = new WeakMap<Argument | Option, Completion>();
const commandExamples = new WeakMap<Command, CommandExamples>();
const completionCacheTtlMs = 3000;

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

/** One item in a command completion menu: `value` is inserted, `label` is shown, `description` is optional detail. */
export interface CompletionSuggestion {
  value: string;
  label: string;
  description?: string;
}

/**
 * Result of completing text before the cursor after a slash command name.
 * An object holds menu items and the raw word before the cursor they replace.
 * `null` means no menu should open. `'fallback'` means command definitions do not answer this text,
 * so the UI may use its own completion.
 */
export type CommandCompletion =
  | { items: CompletionSuggestion[]; prefix: string }
  | 'fallback'
  | null;

/** Slash commands for one session context: menu entries in `list`, completion in `complete`, execution in `run`. */
export interface Commands {
  readonly list: readonly { name: string; description: string; usage: string }[];
  complete(text: string): Promise<CommandCompletion>;
  run(text: string): Promise<{ output: string; error?: string }> | undefined;
}

type CompletionCache = {
  time: number;
  sessionItems?: Promise<SessionSummary[]>;
  agentItems?: Promise<CompletionSuggestion[]>;
  modelItems?: Promise<CompletionSuggestion[]>;
  functionItems: Map<Argument | Option, Map<string, Promise<CompletionSuggestion[]>>>;
};

function cleanText(value: unknown) {
  return typeof value === 'string' ? sanitizeText(oneLine(value)) : '';
}

function displayItem(value: string, description?: unknown, label = value): CompletionSuggestion {
  const detail = cleanText(description);
  const item = { value: cleanText(value), label: cleanText(label) };
  return detail ? { ...item, description: detail } : item;
}

function hasOptionName(option: Option, name: string) {
  return option.short === name || option.long === name;
}

function quoteWord(value: string) {
  if (value.includes('"') && value.includes("'")) return undefined;
  if (value.includes('"')) return `'${value}'`;
  if (value.includes("'") || /\s/.test(value)) return `"${value}"`;
  return value;
}

function parseWords(command: Command, words: string[]) {
  let current = command;
  const positionals: string[] = [];
  let valueOption: Option | undefined;
  let hasValue = false;
  let optionsEnded = false;
  for (const word of words) {
    const optionWord = word.length > 1 && word.startsWith('-');
    if (valueOption && (!optionWord || (valueOption.required && !hasValue))) {
      hasValue = true;
      if (!valueOption.variadic) valueOption = undefined;
      continue;
    }
    valueOption = undefined;
    if (!optionsEnded && word === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && optionWord) {
      const option = current.options.find((item) => hasOptionName(item, word));
      if (option?.required || option?.optional) {
        valueOption = option;
        hasValue = false;
      }
      continue;
    }
    const subcommand = !positionals.length
      ? visibleCommands(current).find((item) => item.name() === word)
      : undefined;
    if (subcommand) current = subcommand;
    else positionals.push(word);
  }
  return { command: current, positionals, valueOption, hasValue, optionsEnded };
}

function completionValue(value: string) {
  return tokenize(value)
    .words.map((w) => w.value)
    .join(' ');
}

function completionQuery(value: Argument | Option | undefined, typed: string) {
  if (!value || getCompletion(value) !== 'model') return typed;
  try {
    return parseModel(typed).model;
  } catch {
    return typed;
  }
}

function withDefault(value: Argument | Option | undefined, items: readonly CompletionSuggestion[]) {
  const defaultValue = value?.defaultValue;
  if (typeof defaultValue !== 'string' || !defaultValue) return items;
  const text = completionValue(cleanText(defaultValue));
  const match = items.find((item) => completionValue(item.value) === text);
  const first = match ?? displayItem(defaultValue, value?.defaultValueDescription);
  return [first, ...items.filter((item) => item !== match)];
}

async function suggestionItems(
  value: Argument | Option | undefined,
  found: readonly CompletionSuggestion[],
  typed: string,
  complete?: boolean,
) {
  const query = completionQuery(value, typed);
  const items = withDefault(value, found);
  if (typed && (complete ?? items.some((item) => completionValue(item.value) === query)))
    return null;
  if (value && getCompletion(value) === 'model') {
    const { fuzzyFilter } = await import('@earendil-works/pi-tui');
    return fuzzyFilter([...items], query, (item) => completionValue(item.value));
  }
  return items.filter((item) => completionValue(item.value).startsWith(query));
}

function customItems(rows: unknown): CompletionSuggestion[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (typeof row !== 'object' || row === null) return [];
    const { value, description } = row as { value?: unknown; description?: unknown };
    if (typeof value !== 'string' || !cleanText(value)) return [];
    return [displayItem(value, description)];
  });
}

// Includes Commander's implicit help command and omits hidden ones.
function visibleCommands(command: Command) {
  return command.createHelp().visibleCommands(command);
}

/** Menu entry for a command name: the cleaned name and summary or description. */
function commandItem(command: Command): CompletionSuggestion {
  return displayItem(command.name(), command.summary() || command.description());
}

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
 */
export function executeCommand(
  registrations: readonly RegisteredCommand[],
  context: CommandContext,
  text: string,
  helpWidth: () => number,
): Promise<{ output: string; error?: string }> | undefined {
  const parsed = tokenize(text.slice(1));
  const args = parsed.words.map((word, index) => (index === 0 ? word.raw : word.value));
  const registered = registrations.find((command) => command.name === args[0]);
  if (!registered) return;
  if (parsed.open) return Promise.resolve({ output: '', error: 'Unmatched quote' });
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

/**
 * Creates a command completer for one session context.
 * Caches session, agent, model and custom completion results until they expire or `resetCache()` runs.
 */
export function createCompleter(context: CommandContext, registry: Models) {
  const { slopq, cwd, signal, session } = context;
  const id = session?.id;
  let cache: CompletionCache = { time: Date.now(), functionItems: new Map() };
  function resetCache() {
    cache = { time: Date.now(), functionItems: new Map() };
  }
  async function sessionCompletionItems(related = true): Promise<CompletionSuggestion[]> {
    if (signal?.aborted) return [];
    const current = cache;
    let items = await (current.sessionItems ??= Array.fromAsync(slopq.ls({ signal })).catch(() => {
      current.sessionItems = undefined;
      return []; // An unreadable session must not end attach.
    }));
    if (related) {
      const parent = session?.parentId ?? id;
      const family = new Set([id, parent]);
      items = items
        .filter(
          (item) =>
            family.has(item.id) || (item.parentId !== undefined && family.has(item.parentId)),
        )
        .sort((a, b) => Number(b.id === parent) - Number(a.id === parent));
    }
    return items.map((item) =>
      displayItem(item.id, sessionSubject(item.title ?? item.prompt, 640)),
    );
  }
  function agentCompletionItems() {
    const current = cache;
    return (current.agentItems ??= slopq
      .agents({ cwd })
      .then((agents) => agents.map((agent) => displayItem(agent.id, agent.description)))
      .catch((error) => {
        current.agentItems = undefined;
        throw error;
      }));
  }
  function modelCompletionItems() {
    const current = cache;
    return (current.modelItems ??= (async () => {
      await registry.refresh({ allowNetwork: false, signal }).catch(() => {});
      signal?.throwIfAborted();
      const models = await registry.getAvailable(undefined, { signal });
      return models
        .map((model) => displayItem(`${model.provider}/${model.id}`, model.name))
        .sort((a, b) => a.value.localeCompare(b.value));
    })().catch((error) => {
      current.modelItems = undefined;
      throw error;
    }));
  }
  function functionCompletionItems(
    value: Argument | Option,
    source: (values: readonly string[]) => unknown,
    positionals: readonly string[],
  ) {
    const current = cache;
    let byKey = current.functionItems.get(value);
    if (!byKey) current.functionItems.set(value, (byKey = new Map()));
    const key = JSON.stringify(positionals);
    let items = byKey.get(key);
    if (!items) {
      items = Promise.resolve()
        .then(() => source(positionals))
        .then(customItems)
        .catch((error) => {
          byKey.delete(key);
          throw error;
        });
      byKey.set(key, items);
    }
    return items;
  }
  async function completionItems(
    value: Argument | Option,
    prefix: string,
    positionals: readonly string[],
  ) {
    const source = getCompletion(value);
    if (typeof source === 'function') return functionCompletionItems(value, source, positionals);
    switch (source) {
      case 'related-session':
        return sessionCompletionItems();
      case 'any-session':
        return sessionCompletionItems(false);
      case 'agent':
        return agentCompletionItems();
      case 'provider':
        return registry.getProviders().map((provider) => displayItem(provider.id, provider.name));
      case 'model':
        return modelCompletionItems();
      case 'directory': {
        const slash = prefix.lastIndexOf('/');
        const base = prefix.slice(0, slash + 1);
        const partial = prefix.slice(slash + 1);
        const directory = resolvePath(context.cwd, base || '.');
        const entries = (await readdir(directory, { withFileTypes: true }))
          .flatMap((entry) => {
            if (!entry.name.toLowerCase().startsWith(partial.toLowerCase())) return [];
            if (entry.isDirectory()) return [entry];
            if (!entry.isSymbolicLink()) return [];
            try {
              return statSync(join(directory, entry.name)).isDirectory() ? [entry] : [];
            } catch {
              return [];
            }
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        // A directory name without its trailing slash is already a valid value.
        if (entries.some((entry) => `${base}${entry.name}/` === `${prefix}/`)) return undefined;
        return entries.flatMap((entry) => {
          const name = cleanText(entry.name);
          const value = quoteWord(`${base}${name}/`);
          return value === undefined ? [] : [displayItem(value, undefined, `${name}/`)];
        });
      }
    }
  }

  async function complete(text: string, menu: readonly Command[]): Promise<CommandCompletion> {
    if (Date.now() - cache.time >= completionCacheTtlMs) resetCache();
    try {
      const parsed = tokenize(text.trimStart());
      if (!parsed.inWord) parsed.words.push({ value: '', raw: '' });
      const [first, ...rest] = parsed.words;
      const firstRaw = first?.raw ?? '';
      if (!firstRaw.startsWith('/')) return 'fallback';
      const command = menu.find((item) => item.name() === firstRaw.slice(1));
      // Pi would match //ls as /ls, and Enter would run the match.
      if (firstRaw.startsWith('//')) return null;
      const typedWord = rest.pop();
      if (!command || !typedWord) return 'fallback';
      const { value: typed, raw: rawTyped } = typedWord;
      const state = parseWords(
        command,
        rest.map((word) => word.value),
      );
      const selected = state.command;
      const optionWord = typed.length > 1 && typed.startsWith('-');
      const valueOption = state.valueOption;
      const takingValue = valueOption && (!optionWord || (valueOption.required && !state.hasValue));
      if (typed.startsWith('-') && !state.optionsEnded && !takingValue) {
        const visible = selected.createHelp().visibleOptions(selected);
        const items = visible.flatMap((option) =>
          [...new Set([option.short, option.long])].flatMap((value) =>
            value ? [displayItem(value, option.description)] : [],
          ),
        );
        const option = visible.find((item) => hasOptionName(item, typed));
        // Enter applies an open menu instead of submitting, so open none once the input can run as is.
        const complete = option !== undefined && !option.required;
        const matches = await suggestionItems(undefined, items, typed, complete);
        return matches?.length ? { items: matches, prefix: rawTyped } : null;
      }
      if (takingValue && valueOption) {
        const found = valueOption.argChoices
          ? valueOption.argChoices.map((value) => displayItem(value))
          : await completionItems(valueOption, typed, state.positionals);
        if (!found) return null;
        const items = await suggestionItems(valueOption, found, typed);
        return items && { items, prefix: rawTyped };
      }
      let items: CompletionSuggestion[] | undefined;
      let argument: Argument | undefined;
      if (!state.positionals.length && selected.commands.length) {
        items = visibleCommands(selected).map(commandItem);
      } else {
        const args = selected.registeredArguments;
        argument =
          args[state.positionals.length] ?? (args.at(-1)?.variadic ? args.at(-1) : undefined);
        if (argument) items = await completionItems(argument, typed, state.positionals);
      }
      if (!items) return 'fallback';
      const result = await suggestionItems(argument, items, typed);
      return result && { items: result, prefix: rawTyped };
    } catch {
      return null;
    }
  }

  return { complete, resetCache };
}

/**
 * Builds the slash commands a UI offers for one session context. `context.commands` are the commands the host
 * received; this adds `/attach` and `/help`. `run(text)` returns undefined at once when `text` does not name a
 * registered command, otherwise a promise of `{ output, error? }`; when it settles it drops cached completions,
 * which otherwise expire after a few seconds. A command that fails to install is left out of `list` and
 * `/help`, and reported to `onInstallError` when given, but `run` still tries it and returns the error.
 *
 * const commands = createCommands(context, registry, { helpWidth: () => 100 });
 * renderMenu(commands.list);
 * const completion = await commands.complete(textBeforeCursor);
 * const result = commands.run(text);
 * if (!result) sendPrompt(text);
 * else {
 *   const { output, error } = await result;
 *   showResult(output, error);
 * }
 */
export function createCommands(
  context: CommandContext,
  registry: Models,
  options: {
    helpWidth: () => number;
    onInstallError?: (command: RegisteredCommand, error: unknown) => void;
  },
): Commands {
  const definitions = new Command('slopq').configureOutput({
    getOutHelpWidth: options.helpWidth,
  });
  const registrations = mergeCommands(context.commands, [
    attachCommand(),
    helpCommand(() => definitions),
  ]);
  const commandContext: CommandContext = {
    ...context,
    commands: registrations,
    get session() {
      return context.session;
    },
  };
  for (const command of registrations) {
    try {
      installCommand(definitions, command, commandContext);
    } catch (error) {
      options.onInstallError?.(command, error);
    }
  }
  definitions.configureHelp({
    subcommandTerm: (command) => `/${command.createHelp().subcommandTerm(command)}`,
    visibleOptions: () => [],
    commandUsage: () => '/<command> [arguments]',
  });
  const completer = createCompleter(commandContext, registry);
  const list = definitions
    .createHelp()
    .visibleCommands(definitions)
    .map((command) => {
      const item = commandItem(command);
      return {
        name: item.value,
        description: item.description ?? '',
        usage: `/${command.createHelp().subcommandTerm(command)}`,
      };
    });
  function run(text: string) {
    const task = executeCommand(registrations, commandContext, text, options.helpWidth);
    return task?.finally(() => completer.resetCache());
  }
  return {
    list,
    complete: (text) => completer.complete(text, definitions.commands),
    run,
  };
}
