import { statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Models } from '@earendil-works/pi-ai';
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
  Editor,
  fuzzyFilter,
} from '@earendil-works/pi-tui';
import type { Argument, Command, Option } from 'commander';

import { getCompletion, pathFrom } from '../commands.ts';
import type { CommandContext } from '../extensions.ts';
import { loadCachedModels } from '../models.ts';
import { parseModel, type SessionSummary } from '../session.ts';
import { oneLine, sanitizeText, sessionSubject } from '../text.ts';

function cleanText(value: unknown) {
  return typeof value === 'string' ? sanitizeText(oneLine(value)) : '';
}

function displayItem(value: string, description?: unknown, label = value): AutocompleteItem {
  const detail = cleanText(description);
  const item = { value: cleanText(value), label: cleanText(label) };
  return detail ? { ...item, description: detail } : item;
}

function commandItem(command: Command): AutocompleteItem {
  return displayItem(command.name(), command.description());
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

function withDefault(value: Argument | Option | undefined, items: readonly AutocompleteItem[]) {
  const defaultValue = value?.defaultValue;
  if (typeof defaultValue !== 'string' || !defaultValue) return items;
  const text = completionValue(cleanText(defaultValue));
  const match = items.find((item) => completionValue(item.value) === text);
  const first = match ?? displayItem(defaultValue, value?.defaultValueDescription);
  return [first, ...items.filter((item) => item !== match)];
}

function suggestionItems(
  value: Argument | Option | undefined,
  found: readonly AutocompleteItem[],
  typed: string,
  complete?: boolean,
) {
  const query = completionQuery(value, typed);
  const items = withDefault(value, found);
  if (typed && (complete ?? items.some((item) => completionValue(item.value) === query)))
    return null;
  if (value && getCompletion(value) === 'model')
    return fuzzyFilter([...items], query, (item) => completionValue(item.value));
  return items.filter((item) => completionValue(item.value).startsWith(query));
}

function customItems(rows: unknown): AutocompleteItem[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (typeof row !== 'object' || row === null) return [];
    const { value, description } = row as { value?: unknown; description?: unknown };
    if (typeof value !== 'string' || !cleanText(value)) return [];
    return [displayItem(value, description)];
  });
}

function completion(
  editor: CompletionEditor,
  menu: readonly Command[],
  isCommand: (name: string) => boolean,
  completionItems: (
    value: Argument | Option,
    prefix: string,
    positionals: readonly string[],
  ) => AutocompleteItem[] | undefined | Promise<AutocompleteItem[] | undefined>,
  pi: CombinedAutocompleteProvider,
): AutocompleteProvider {
  const suggest: AutocompleteProvider['getSuggestions'] = async (lines, row, column, options) => {
    const current = lines[row].slice(0, column);
    try {
      const parsed = tokenize(current.trimStart());
      if (!parsed.inWord) parsed.words.push({ value: '', raw: '' });
      const [first, ...rest] = parsed.words;
      const firstRaw = first?.raw ?? '';
      if (row || !firstRaw.startsWith('/'))
        return await pi.getSuggestions(lines, row, column, options);
      const command = menu.find((item) => item.name() === firstRaw.slice(1));
      // Pi would match //ls as /ls and /run as /instructions, and Enter would run the match.
      if (firstRaw.startsWith('//') || (!command && isCommand(firstRaw.slice(1)))) return null;
      const typedWord = rest.pop();
      if (!command || !typedWord) return await pi.getSuggestions(lines, row, column, options);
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
        const matches = suggestionItems(undefined, items, typed, complete);
        return matches?.length ? { items: matches, prefix: rawTyped } : null;
      }
      if (takingValue && valueOption) {
        const found = valueOption.argChoices
          ? valueOption.argChoices.map((value) => displayItem(value))
          : await completionItems(valueOption, typed, state.positionals);
        if (!found) return null;
        const items = suggestionItems(valueOption, found, typed);
        return items && { items, prefix: rawTyped };
      }
      let items: AutocompleteItem[] | undefined;
      let argument: Argument | undefined;
      if (!state.positionals.length && selected.commands.length) {
        items = visibleCommands(selected).map(commandItem);
      } else {
        const args = selected.registeredArguments;
        argument =
          args[state.positionals.length] ?? (args.at(-1)?.variadic ? args.at(-1) : undefined);
        if (argument) items = await completionItems(argument, typed, state.positionals);
      }
      if (!items) return await pi.getSuggestions(lines, row, column, options);
      const result = suggestionItems(argument, items, typed);
      return result && { items: result, prefix: rawTyped };
    } catch {
      return null; // Pi does not catch completion errors, so a bad read would end attach.
    }
  };
  return {
    async getSuggestions(lines, row, column, options) {
      const textBeforeCursor = lines[row].slice(0, column);
      const suggestions = await suggest(lines, row, column, options);
      if (!suggestions) return suggestions;
      return {
        ...suggestions,
        items: suggestions.items.map((item) => ({ ...item, textBeforeCursor })),
      };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      try {
        if (
          !('textBeforeCursor' in item) ||
          item.textBeforeCursor !== lines[cursorLine].slice(0, cursorCol)
        )
          return { lines, cursorLine, cursorCol };
        const result = pi.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
        editor.completionApplied = true;
        return result;
      } catch {
        return { lines, cursorLine, cursorCol };
      }
    },
  };
}

// Includes Commander's implicit help command and omits hidden ones.
export function visibleCommands(command: Command) {
  return command.createHelp().visibleCommands(command);
}

export class CompletionEditor extends Editor {
  completionApplied = false;

  protected confirmAutocomplete() {
    this.completionApplied = false;
    const result = super.confirmAutocomplete();
    return this.completionApplied ? result : 'none';
  }
}

export function tokenize(text: string) {
  const open = !/^(?:\s|[^\s"']|"[^"]*"|'[^']*')*$/.test(text);
  const words = [...text.matchAll(/(?:[^\s"']|"[^"]*"?|'[^']*'?)+/g)].map((match) => {
    const raw = match[0];
    return { raw, value: raw.replace(/"([^"]*)"?|'([^']*)'?/g, (_, a, b) => a ?? b) };
  });
  const inWord = open || (text.length > 0 && !/\s$/.test(text));
  return { words, open, inWord };
}

export function createCompletion(
  editor: CompletionEditor,
  menu: readonly Command[],
  isCommand: (name: string) => boolean,
  context: CommandContext,
  registry: Models,
) {
  const { slopq, cwd, signal, session } = context;
  const id = session?.id;
  const pi = new CombinedAutocompleteProvider(menu.map(commandItem), cwd);
  let sessionItems: Promise<SessionSummary[]> | undefined;
  let agentItems: AutocompleteItem[] | undefined;
  let modelItems: Promise<AutocompleteItem[]> | undefined;
  const functionItems = new Map<Argument | Option, Map<string, Promise<AutocompleteItem[]>>>();
  async function sessionCompletionItems(related = true): Promise<AutocompleteItem[]> {
    if (signal?.aborted) return [];
    sessionItems ??= slopq.ls({ signal }).catch(() => {
      sessionItems = undefined;
      return []; // An unreadable session must not end attach.
    });
    let items = await sessionItems;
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
    return items.map((item) => displayItem(item.id, sessionSubject(item.prompt)));
  }
  function agentCompletionItems() {
    agentItems ??= slopq.agents({ cwd }).map((agent) => displayItem(agent.id, agent.description));
    return agentItems;
  }
  function modelCompletionItems() {
    modelItems ??= (async () => {
      await loadCachedModels(registry, signal);
      const models = await registry.getAvailable(undefined, { signal });
      return models
        .map((model) => displayItem(`${model.provider}/${model.id}`, model.name))
        .sort((a, b) => a.value.localeCompare(b.value));
    })().catch((error) => {
      modelItems = undefined;
      throw error;
    });
    return modelItems;
  }
  function functionCompletionItems(
    value: Argument | Option,
    source: (values: readonly string[]) => unknown,
    positionals: readonly string[],
  ) {
    let byKey = functionItems.get(value);
    if (!byKey) functionItems.set(value, (byKey = new Map()));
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
        const directory = pathFrom(context)(base || '.');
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

  const autocomplete = completion(editor, menu, isCommand, completionItems, pi);
  return {
    autocomplete,
    resetCache() {
      sessionItems = undefined;
      agentItems = undefined;
      modelItems = undefined;
      functionItems.clear();
    },
  };
}
