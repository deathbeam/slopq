import { existsSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  type AutocompleteItem,
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
  Container,
  Editor,
  isKeyRelease,
  matchesKey,
  ProcessTerminal,
  type TerminalColors,
  Text,
  TuiMainScreen,
  truncateToWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import { type Argument, Command, CommanderError, type Option } from 'commander';

import { createSlopq } from '../api.ts';
import {
  builtinCommands,
  type CommandRouter,
  getCompletionKind,
  installCommand,
  pathFrom,
} from '../commands.ts';
import { isMissing } from '../config.ts';
import type { CommandContext } from '../extensions.ts';
import { logPollMs } from '../log.ts';
import { readSessionState } from '../runner.ts';
import {
  type InboxRequest,
  loadSession,
  readStatus,
  type Session,
  type SessionState,
  type SessionSummary,
  sessionDir,
} from '../session.ts';
import { sanitizeText, sessionSubject } from '../text.ts';
import { createTerminalInteraction } from './auth-prompt.ts';
import { dim, Transcript } from './transcript.ts';

type FooterOptions = {
  width: number;
  state: SessionState;
  agent: string;
  model: string;
  cwd: string;
  usage: Transcript['usageStats'];
  theme: Transcript['theme'];
};

type PendingRow = { id: string; text: string };

function commandItem(command: Command): AutocompleteItem {
  return {
    value: command.name(),
    label: command.name(),
    description: command.description(),
  };
}

// Includes Commander's implicit help command and omits hidden ones.
function visibleCommands(command: Command) {
  return command.createHelp().visibleCommands(command);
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

function formatTokens(count: number) {
  if (count < 1000) return String(count);
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function readLiveThinking(dir: string, { runId, pid }: { runId: string; pid: number }) {
  try {
    const value: unknown = JSON.parse(readFileSync(join(dir, 'thinking.json'), 'utf8'));
    process.kill(pid, 0); // Throws when the runner crashed and left the file behind.
    if (!value || typeof value !== 'object') return '';
    const { runId: savedRunId, text } = value as { runId?: unknown; text?: unknown };
    return savedRunId === runId && typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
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

export class PendingInputs {
  private cache = new Map<string, string | undefined>();
  private rows: PendingRow[] = [];

  async refresh(
    dir: string,
    ids: readonly string[],
    committed: ReadonlySet<string>,
    signal?: AbortSignal,
  ) {
    const cache = new Map<string, string | undefined>();
    // Publications are immutable until unlink, so each ID needs only one read.
    for (const id of ids) {
      if (this.cache.has(id)) {
        cache.set(id, this.cache.get(id));
        continue;
      }
      try {
        const request = JSON.parse(
          await readFile(join(dir, 'inbox', id), { encoding: 'utf8', signal }),
        ) as Partial<InboxRequest> | null;
        cache.set(id, typeof request?.text === 'string' ? sessionSubject(request.text) : undefined);
      } catch {
        signal?.throwIfAborted();
      }
    }
    this.cache = cache;
    const rows = ids.flatMap((id) => {
      const text = this.cache.get(id);
      return text !== undefined && !committed.has(id) ? [{ id, text }] : [];
    });
    const changed = JSON.stringify(rows) !== JSON.stringify(this.rows);
    this.rows = rows;
    return changed;
  }

  render(width: number) {
    return this.rows.map((row) => truncateToWidth(dim(`Queued: ${row.text}`), width));
  }

  invalidate() {}
}

class ThinkingIndicator {
  private text = '';
  private width?: number;
  private lines: readonly string[] = [];

  update(text: string) {
    const next = sanitizeText(text);
    if (next === this.text) return false;
    this.text = next;
    this.invalidate();
    return true;
  }

  invalidate() {
    this.width = undefined;
  }

  render(width: number) {
    if (this.width === width) return this.lines;
    this.width = width;
    this.lines =
      width > 2 && this.text.trim()
        ? wrapTextWithAnsi(this.text.trimEnd(), width - 2).map((line) => dim(` ${line}`))
        : [];
    return this.lines;
  }
}

export function renderFooter({ width, state, agent, model, cwd, usage, theme }: FooterOptions) {
  const { failure, tool, user, warning, markdown } = theme;
  const stateColor = {
    idle: tool.fg,
    running: markdown.code,
    pending: markdown.code,
    waiting: markdown.code,
    error: failure.fg,
  }[state];
  function clean(text: string) {
    return sanitizeText(text).replace(/\s/g, ' ');
  }
  const { context, cache } = usage;
  let contextField: string | undefined;
  if (context) {
    const percent = Math.round((context.tokens / context.window) * 100);
    const color = percent > 90 ? failure.fg : percent > 70 ? warning.fg : tool.fg;
    contextField = `ctx ${formatTokens(context.tokens)}/${formatTokens(context.window)} ${color(`${percent}%`)}`;
  }
  let cacheField: string | undefined;
  if (cache !== undefined) {
    const percent = Math.round(cache * 100);
    const color = percent >= 90 ? tool.fg : percent >= 75 ? warning.fg : failure.fg;
    cacheField = `cache ${color(`${percent}%`)}`;
  }
  const fields: (string | undefined)[] = [
    state && stateColor(clean(state)),
    agent && clean(agent),
    model && user.fg(clean(model)),
    contextField,
    cacheField,
    dim('Ctrl+C detach'),
    dim('Ctrl+O details'),
    clean(cwd),
  ];
  const footer = fields.flatMap((text) => (text ? [text] : [])).join(dim(' · '));
  return truncateToWidth(footer, width);
}

class CompletionEditor extends Editor {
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

/** Runs until the user detaches or the session is deleted. Returns the session to attach next, if any. */
export async function attach(
  session: Session,
  router: CommandRouter,
): Promise<Session | undefined> {
  const { id, agent, model, thinking, cwd } = session;
  const displayModel = thinking === 'off' ? model : `${model}:${thinking}`;
  const slopq = createSlopq();
  const dir = sessionDir(id);
  const controller = new AbortController();
  const { signal } = controller;
  let next: Session | undefined;
  let deleted = false;
  async function switchTo(target: string) {
    signal.throwIfAborted();
    next = loadSession(target);
    controller.abort();
  }
  function detach() {
    // A signal or a closed terminal also cancels a pending switch.
    next = undefined;
    controller.abort();
  }
  function fail(error: unknown) {
    return controller.abort(error);
  }
  class Screen extends TuiMainScreen {
    doRender() {
      // Pi's editor recurses on a wide character in a single content column.
      if (this.terminal.columns < 4) return;
      // Pi schedules redraws outside the log reader's try/finally.
      try {
        super.doRender();
      } catch (error) {
        fail(error);
      }
    }
  }
  const tui = new Screen(new ProcessTerminal());
  const blankFrame = tui.captureRenderState();
  const transcript = new Transcript();
  const liveThinking = new ThinkingIndicator();
  const pendingInputs = new PendingInputs();
  const commandOutput = new Container();
  const editor = new CompletionEditor(tui, transcript.theme.editor, { paddingX: 1 });
  let state: SessionState | undefined;
  let stateLoop: Promise<void> | undefined;
  let running = false;
  let interaction: ReturnType<typeof createTerminalInteraction> | undefined;
  tui.addChild(transcript);
  tui.addChild(liveThinking);
  tui.addChild(pendingInputs);
  tui.addChild(commandOutput);
  tui.addChild(editor);
  tui.addChild({
    render(width) {
      if (!state) return [''];
      return [
        renderFooter({
          width,
          state,
          agent,
          model: displayModel,
          cwd,
          usage: transcript.usageStats,
          theme: transcript.theme,
        }),
      ];
    },
    invalidate() {},
  });
  tui.setFocus(editor);

  function clearOutput() {
    if (!commandOutput.children.length) return;
    commandOutput.clear();
    tui.requestRender();
  }
  function showOutput(output: string, error?: string) {
    if (signal.aborted) return;
    const text = sanitizeText(output).trimEnd();
    const blocks = [
      ...(text ? [new Text(text, 1, 0)] : []),
      ...(error === undefined ? [] : [transcript.errorBlock(error)]),
    ];
    commandOutput.clear();
    for (const block of blocks) commandOutput.addChild(block);
    if (commandOutput.render(tui.terminal.columns).length > tui.terminal.rows / 2) {
      commandOutput.clear();
      for (const block of blocks) transcript.add(block);
    }
    tui.requestRender();
  }
  async function login(provider: string, options: { apiKey?: boolean }) {
    signal.throwIfAborted();
    try {
      // The auth prompt owns stdin and stdout until the editor resumes.
      tui.stop();
      running = false;
      interaction = createTerminalInteraction(signal);
      await slopq.login(provider, interaction, options);
    } finally {
      interaction?.close();
      interaction = undefined;
      if (!running && !signal.aborted) {
        running = true;
        tui.start();
        // Auth wrote a new scrollback region, so append a fresh frame without clearing it.
        tui.restoreRenderState(blankFrame);
        tui.renderNow();
      }
    }
  }

  const context: CommandContext = {
    slopq,
    cwd,
    session,
    signal,
    print() {},
    login,
    attach: switchTo,
  };
  const commands = [
    ...Object.entries(builtinCommands).map(([name, registrar]) => ({
      name,
      registrar,
      source: '',
    })),
    ...router.commands.values(),
  ];
  const definitions = new Command();
  const menu: Command[] = [];
  for (const command of commands) {
    try {
      menu.push(installCommand(definitions, command.name, command.registrar, context));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      transcript.error(command.source ? `${command.source}: ${message}` : message);
    }
  }
  menu.push(new Command('help').description('List commands').argument('[command]'));
  function isCommand(name: string) {
    return visibleCommands(router.program).some((command) => command.name() === name);
  }
  const pi = new CombinedAutocompleteProvider(menu.map(commandItem), cwd);
  let sessionItems: Promise<SessionSummary[]> | undefined;
  let agentItems: AutocompleteItem[] | undefined;
  async function sessionCompletionItems(related = true): Promise<AutocompleteItem[]> {
    if (signal.aborted) return [];
    sessionItems ??= slopq.ls({ signal }).catch(() => {
      sessionItems = undefined;
      return []; // An unreadable session must not end attach.
    });
    let items = await sessionItems;
    if (related) {
      const family = new Set([id]);
      if (session.parentId !== undefined) family.add(session.parentId);
      const parent = session.parentId ?? id;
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
        return router.runtime.registry.getProviders().map((provider) => ({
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
  editor.setAutocompleteProvider(autocomplete);

  for (const error of router.runtime.errors) transcript.error(error.message);

  function runCommand(text: string) {
    const parsed = tokenize(text.slice(1));
    const args = parsed.words.map((word, index) => (index === 0 ? word.raw : word.value));
    const name = args[0];
    if (parsed.open && (commands.some((command) => command.name === name) || isCommand(name))) {
      showOutput('', 'Unmatched quote');
      return Promise.resolve();
    }
    const helpTarget = name === 'help' ? args[1] : undefined;
    const target = helpTarget ?? name;
    const registered = commands.find((command) => command.name === target);
    if (!registered) {
      if (!isCommand(target)) {
        if (!helpTarget) return;
        showOutput('', `Unknown command '${target}'`);
      } else if (name === 'help' && !helpTarget) {
        const rows = menu.map((command) => [
          command.createHelp().subcommandTerm(command),
          command.description(),
        ]);
        rows.push(['/text', 'Send /text to the model']);
        showOutput(rows.map(([term, text]) => `/${term.padEnd(28)} ${text}`).join('\n'));
      } else showOutput('', `/${target} only works in the shell`);
      return Promise.resolve();
    }
    let output = '';
    function print(value: string) {
      output += `${value}\n`;
    }
    const parser = new Command();
    parser
      .name('slopq')
      .enablePositionalOptions()
      .configureOutput({
        writeOut: (value) => {
          output += value;
        },
        writeErr: (value) => {
          output += value;
        },
        outputError: (value, write) => write(value),
      })
      .exitOverride();
    let failure: string | undefined;
    const task = (async () => {
      installCommand(parser, target, registered.registrar, { ...context, print });
      return parser.parseAsync(helpTarget ? [target, '--help'] : args, { from: 'user' });
    })()
      .catch((error: unknown) => {
        if (error instanceof CommanderError) return;
        const message = error instanceof Error ? error.message : String(error);
        failure = registered.source ? `${registered.source}: ${message}` : message;
      })
      .finally(() => showOutput(output, failure));
    return task;
  }

  function send(text: string) {
    clearOutput();
    slopq.send(id, text).catch((error: unknown) => {
      if (signal.aborted) return;
      transcript.error(error instanceof Error ? error.message : undefined);
      tui.requestRender();
    });
  }
  let activeTask: ReturnType<typeof runCommand>;
  editor.onSubmit = (text) => {
    sessionItems = undefined;
    agentItems = undefined;
    if (!text) return;
    editor.addToHistory(text);
    if (text.startsWith('//')) return send(text.slice(1));
    const task = text.startsWith('/') && runCommand(text);
    if (!task) return send(text);
    editor.disableSubmit = true;
    activeTask = task
      .finally(() => {
        activeTask = undefined;
        editor.disableSubmit = false;
        if (!signal.aborted) tui.requestRender();
      })
      .catch(fail);
  };
  tui.addInputListener((data) => {
    if (!running || signal.aborted || isKeyRelease(data)) return { consume: true };
    if (matchesKey(data, 'escape') && !editor.isShowingAutocomplete()) clearOutput();
    if (matchesKey(data, 'ctrl+o')) {
      transcript.toggle();
      tui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, 'ctrl+c') || (matchesKey(data, 'ctrl+d') && !editor.getText())) {
      detach();
      return { consume: true };
    }
    return { data: data.replace(/[\x80-\x9f\p{Bidi_Control}]/gu, '') };
  });
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of signals) process.on(name, detach);
  process.stdin.on('end', detach).on('close', detach).on('error', fail);
  process.stdout.on('error', fail);
  async function pollState() {
    while (!signal.aborted) {
      try {
        const next = await readSessionState(session, { nonblocking: true, signal });
        if (!signal.aborted && next !== undefined && next !== state) {
          state = next;
          tui.requestRender();
        }
      } catch {}
      await sleep(500, undefined, { signal }).catch(() => {});
    }
  }
  try {
    running = true;
    tui.start();
    stateLoop = pollState();
    function apply(colors: TerminalColors) {
      if (signal.aborted || !transcript.theme.apply(colors)) return;
      transcript.invalidate();
      commandOutput.invalidate();
      tui.requestRender();
    }
    tui.queryTerminalColors({ timeoutMs: 0, onLateReply: apply }).then(apply, () => {});
    while (!signal.aborted) {
      const ids = (await readdir(join(dir, 'inbox'))).sort();
      const readMessages = ids.some((id) => !transcript.committed.has(id));
      const changed = await transcript.refresh(dir, signal, readMessages);
      const pendingChanged = await pendingInputs.refresh(dir, ids, transcript.committed, signal);
      const status = readStatus(dir);
      const thinkingChanged = liveThinking.update(
        status.state === 'running' ? readLiveThinking(dir, status) : '',
      );
      if (changed || pendingChanged || thinkingChanged) tui.requestRender();
      await sleep(logPollMs, undefined, { signal }).catch(() => {});
    }
    const reason: unknown = signal.reason;
    if (!(reason instanceof Error && reason.name === 'AbortError')) throw reason;
  } catch (error) {
    if (!isMissing(error) || existsSync(dir)) throw error;
    deleted = true;
  } finally {
    editor.setAutocompleteProvider(autocomplete);
    controller.abort();
    interaction?.close();
    if (activeTask) await Promise.race([activeTask, sleep(100)]);
    await stateLoop;
    if (running) tui.stop();
    running = false;
    for (const name of signals) process.off(name, detach);
    process.stdin.off('end', detach).off('close', detach).off('error', fail);
    process.stdout.off('error', fail);
  }
  if (deleted) console.log(`Session deleted: ${id}`);
  return next;
}
