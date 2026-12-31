import { statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Models } from '@earendil-works/pi-ai';
import { type Argument, Command, type Option } from 'commander';

import {
  attachCommand,
  executeCommand,
  getCompletion,
  helpCommand,
  installCommand,
  mergeCommands,
  tokenize,
} from './commands.ts';
import { parseModel, resolvePath } from './config.ts';
import type { CommandContext, RegisteredCommand } from './extensions.ts';
import type { SessionSummary } from './session.ts';
import { oneLine, sanitizeText, sessionSubject } from './text.ts';

const completionCacheTtlMs = 3000;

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
