import type { Models } from '@earendil-works/pi-ai';
import {
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
  Editor,
} from '@earendil-works/pi-tui';
import {
  commandItem,
  createCompleter,
  type CommandCompletion,
  type CommandContext,
} from '@slopq/cli';
import type { Command } from 'commander';

function completion(
  editor: CompletionEditor,
  complete: (text: string) => Promise<CommandCompletion>,
  pi: CombinedAutocompleteProvider,
): AutocompleteProvider {
  const suggest: AutocompleteProvider['getSuggestions'] = async (lines, row, column, options) => {
    try {
      if (row) return await pi.getSuggestions(lines, row, column, options);
      const result = await complete(lines[row].slice(0, column));
      if (result === 'fallback') return await pi.getSuggestions(lines, row, column, options);
      return result;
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

export class CompletionEditor extends Editor {
  completionApplied = false;

  protected confirmAutocomplete() {
    this.completionApplied = false;
    const result = super.confirmAutocomplete();
    return this.completionApplied ? result : 'none';
  }
}

export function createCompletion(
  editor: CompletionEditor,
  menu: readonly Command[],
  context: CommandContext,
  registry: Models,
) {
  const pi = new CombinedAutocompleteProvider(menu.map(commandItem), context.cwd);
  const { complete, resetCache } = createCompleter(context, registry);
  const autocomplete = completion(editor, (text) => complete(text, menu), pi);
  return { autocomplete, resetCache };
}
