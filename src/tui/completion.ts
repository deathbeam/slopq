import { statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Models } from '@earendil-works/pi-ai';
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
  Editor,
} from '@earendil-works/pi-tui';
import type { Argument, Command, Option } from 'commander';

import { getCompletionKind, pathFrom } from '../commands.ts';
import type { CommandContext } from '../extensions.ts';
import type { SessionSummary } from '../session.ts';
import { sessionSubject } from '../text.ts';

function commandItem(command: Command): AutocompleteItem {
  return {
    value: command.name(),
    label: command.name(),
    description: command.description(),
  };
}

function hasOptionName(option: Option, name: string) {
  return option.short === name || option.long === name;
}

function completionValue(value: string) {
  return tokenize(value)
    .words.map((w) => w.value)
    .join(' ');
}

function quoteWord(value: string) {
  if (value.includes('"') && value.includes("'")) return undefined;
  if (value.includes('"')) return `'${value}'`;
  if (value.includes("'") || /\s/.test(value)) return `"${value}"`;
  return value;
}

function parseWords(command: Command, words: string[]) {
  let current = command;
  let given = false;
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
    const subcommand = !given
      ? visibleCommands(current).find((item) => item.name() === word)
      : undefined;
    if (subcommand) current = subcommand;
    else given = true;
  }
  return { command: current, given, valueOption, hasValue, optionsEnded };
}

function completion(
  editor: CompletionEditor,
  menu: readonly Command[],
  isCommand: (name: string) => boolean,
  completionItems: (
    value: Argument | Option,
    prefix: string,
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
            value ? [{ value, label: value, description: option.description }] : [],
          ),
        );
        const matches = items.filter((item) => completionValue(item.value).startsWith(typed));
        const option = visible.find((item) => hasOptionName(item, typed));
        // Enter applies an open menu instead of submitting, so open none once the input can run as is.
        if (!matches.length || (option && !option.required)) return null;
        return { items: matches, prefix: rawTyped };
      }
      if (takingValue && valueOption) {
        const items = valueOption.argChoices
          ? valueOption.argChoices.map((value) => ({ value, label: value }))
          : await completionItems(valueOption, typed);
        if (!items) return null;
        const complete = typed
          ? items.some((item) => completionValue(item.value) === typed)
          : !valueOption.required || state.hasValue;
        if (complete) return null;
        return {
          items: items.filter((item) => completionValue(item.value).startsWith(typed)),
          prefix: rawTyped,
        };
      }
      const argument = selected.registeredArguments[0];
      let items: AutocompleteItem[] | undefined;
      if (!state.given) {
        if (selected.commands.length) items = visibleCommands(selected).map(commandItem);
        else if (argument) items = await completionItems(argument, typed);
      }
      if (!items) return await pi.getSuggestions(lines, row, column, options);
      const complete = typed
        ? items.some((item) => completionValue(item.value) === typed)
        : state.given || argument?.required === false;
      if (complete) return null;
      return {
        items: items.filter((item) => completionValue(item.value).startsWith(typed)),
        prefix: rawTyped,
      };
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
  async function sessionCompletionItems(related = true): Promise<AutocompleteItem[]> {
    if (signal?.aborted) return [];
    sessionItems ??= slopq.ls({ signal }).catch(() => {
      sessionItems = undefined;
      return []; // An unreadable session must not end attach.
    });
    let items = await sessionItems;
    if (related) {
      const family = new Set([id]);
      if (session?.parentId !== undefined) family.add(session?.parentId);
      const parent = session?.parentId ?? id;
      items = items
        .filter(
          (item) =>
            family.has(item.id) || (item.parentId !== undefined && family.has(item.parentId)),
        )
        .sort((a, b) => Number(b.id === parent) - Number(a.id === parent));
    }
    return items.map((item) => ({
      value: item.id,
      label: item.id,
      description: sessionSubject(item.prompt),
    }));
  }
  function agentCompletionItems() {
    agentItems ??= slopq.agents({ cwd }).map((agent) => ({
      value: agent.id,
      label: agent.id,
      description: agent.description,
    }));
    return agentItems;
  }
  async function completionItems(value: Argument | Option, prefix: string) {
    switch (getCompletionKind(value)) {
      case 'related-session':
        return sessionCompletionItems();
      case 'any-session':
        return sessionCompletionItems(false);
      case 'agent':
        return agentCompletionItems();
      case 'provider':
        return registry.getProviders().map((provider) => ({
          value: provider.id,
          label: provider.id,
          description: provider.name,
        }));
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
          const value = quoteWord(`${base}${entry.name}/`);
          return value === undefined ? [] : [{ value, label: `${entry.name}/` }];
        });
      }
    }
    // Model catalogs need an async cache refresh, so completing them could delay every key.
  }

  const autocomplete = completion(editor, menu, isCommand, completionItems, pi);
  return {
    autocomplete,
    resetCache() {
      sessionItems = undefined;
      agentItems = undefined;
    },
  };
}
