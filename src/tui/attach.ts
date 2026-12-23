import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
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
import { Command, CommanderError, type Option } from 'commander';
import { createSlopq } from '../api.ts';
import {
  addSessionOptions,
  builtinCommands,
  type CommandRouter,
  installCommand,
  pathFrom,
} from '../commands.ts';
import { isMissing } from '../config.ts';
import type { CommandContext, CommandRegistrar } from '../extensions.ts';
import { logPollMs } from '../log.ts';
import {
  loadSession,
  readStatus,
  type Session,
  type SessionOptions,
  type SessionState,
  sessionDir,
} from '../session.ts';
import { sanitizeText, sessionSubject } from '../text.ts';
import { createTerminalInteraction } from './auth-prompt.ts';
import { dim, Transcript } from './transcript.ts';

type StateReply = { id: number; state: SessionState | undefined } | { id: number; error: string };

const commandItem = (command: Command): AutocompleteItem => ({
  value: command.name(),
  label: command.name(),
  description: command.description(),
});

// Includes Commander's implicit help command and omits hidden ones.
const visibleCommands = (command: Command) => command.createHelp().visibleCommands(command);
const hasOptionName = (option: Option, name: string) =>
  option.short === name || option.long === name;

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

function parseWords(command: Command, words: string[]) {
  let current = command;
  let given = false;
  let valueOption: Option | undefined;
  let hasValue = false;
  let optionsEnded = false;
  let cwdGiven = false;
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
      cwdGiven ||= option?.long === '--cwd';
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
  return { command: current, given, valueOption, hasValue, optionsEnded, cwdGiven };
}

function completion(
  menu: readonly Command[],
  isCommand: (name: string) => boolean,
  argumentItems: (command: Command) => AutocompleteItem[] | undefined,
  optionItems: (
    command: Command,
    option: Option,
    prefix: string,
    cwdGiven: boolean,
    signal: AbortSignal,
  ) => AutocompleteItem[] | undefined | Promise<AutocompleteItem[] | undefined>,
  pi: CombinedAutocompleteProvider,
): AutocompleteProvider {
  let completed = '';
  return {
    async getSuggestions(lines, row, column, options) {
      try {
        completed = lines[row].slice(0, column);
        const [first, ...rest] = completed.trimStart().split(/\s+/);
        if (row || !first.startsWith('/'))
          return await pi.getSuggestions(lines, row, column, options);
        const command = menu.find((item) => item.name() === first.slice(1));
        // Pi would match //ls as /ls and /run as /instructions, and Enter would run the match.
        if (first.startsWith('//') || (!command && isCommand(first.slice(1)))) return null;
        const typed = rest.pop();
        if (!command || typed === undefined)
          return await pi.getSuggestions(lines, row, column, options);
        const state = parseWords(command, rest.filter(Boolean));
        const selected = state.command;
        const optionWord = typed.length > 1 && typed.startsWith('-');
        const valueOption = state.valueOption;
        const takingValue =
          valueOption && (!optionWord || (valueOption.required && !state.hasValue));
        if (typed.startsWith('-') && !state.optionsEnded && !takingValue) {
          const visible = selected.createHelp().visibleOptions(selected);
          const items = visible.flatMap((option) =>
            [...new Set([option.short, option.long])].flatMap((value) =>
              value ? [{ value, label: value, description: option.description }] : [],
            ),
          );
          const matches = items.filter((item) => item.value.startsWith(typed));
          const option = visible.find((item) => hasOptionName(item, typed));
          // Enter applies an open menu instead of submitting, so open none once the input can run as is.
          if (!matches.length || (option && !option.required)) return null;
          return { items: matches, prefix: typed };
        }
        if (takingValue && valueOption) {
          const items = await optionItems(
            selected,
            valueOption,
            typed,
            state.cwdGiven,
            options.signal,
          );
          if (!items) return null;
          const complete = typed
            ? items.some((item) => item.value === typed)
            : !valueOption.required || state.hasValue;
          if (complete) return null;
          return { items: items.filter((item) => item.value.startsWith(typed)), prefix: typed };
        }
        const argument = selected.registeredArguments[0];
        const items = !state.given || argument?.variadic ? argumentItems(selected) : undefined;
        if (!items) return await pi.getSuggestions(lines, row, column, options);
        const complete = typed
          ? items.some((item) => item.value === typed)
          : state.given || argument?.required === false;
        if (complete) return null;
        return { items: items.filter((item) => item.value.startsWith(typed)), prefix: typed };
      } catch {
        return null; // Pi does not catch completion errors, so a bad read would end attach.
      }
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      try {
        // Keys that arrive together reach the editor before the menu updates.
        if (lines[cursorLine].slice(0, cursorCol) !== completed)
          return { lines, cursorLine, cursorCol };
        return pi.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      } catch {
        return { lines, cursorLine, cursorCol };
      }
    },
  };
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
  const switchTo = (target: string) => {
    next = loadSession(target);
    controller.abort();
  };
  const detach = () => {
    // A signal or a closed terminal also cancels a pending switch.
    next = undefined;
    controller.abort();
  };
  const fail = (error: unknown) => controller.abort(error);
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
  const commandOutput = new Container();
  const editor = new Editor(tui, transcript.theme.editor, { paddingX: 1 });
  let state: SessionState | undefined;
  let previous: string | undefined;
  let lastCheck = 0;
  let revision = 0;
  let requestId = 0;
  let inFlight: { id: number; revision: number } | undefined;
  let running = false;
  tui.addChild(transcript);
  tui.addChild(liveThinking);
  tui.addChild(commandOutput);
  tui.addChild(editor);
  tui.addChild({
    render(width) {
      if (!state) return [''];
      const { failure, tool, user, markdown } = transcript.theme;
      const stateColor = {
        idle: tool.fg,
        running: markdown.code,
        pending: markdown.code,
        waiting: markdown.code,
        error: failure.fg,
      }[state];
      const fields: [string | undefined, (text: string) => string][] = [
        [state, stateColor],
        [agent, (text) => text],
        [displayModel, user.fg],
        ['Ctrl+O details', dim],
        ['Ctrl+C detach', dim],
        [cwd, (text) => text],
      ];
      const footer = fields
        .flatMap(([text, color]) => (text ? color(sanitizeText(text).replace(/\s/g, ' ')) : []))
        .join(dim(' · '));
      return [truncateToWidth(footer, width)];
    },
    invalidate() {},
  });
  tui.setFocus(editor);

  const clearOutput = () => {
    if (!commandOutput.children.length) return;
    commandOutput.clear();
    tui.requestRender();
  };
  const showOutput = (output: string, error?: string) => {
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
  };
  const login = async (provider: string, options: { apiKey?: boolean }) => {
    signal.throwIfAborted();
    let interaction: ReturnType<typeof createTerminalInteraction> | undefined;
    try {
      // The auth prompt owns stdin and stdout until the editor resumes.
      tui.stop();
      running = false;
      interaction = createTerminalInteraction(signal);
      await slopq.login(provider, interaction, options);
    } finally {
      interaction?.close();
      if (!running && !signal.aborted) {
        running = true;
        tui.start();
        // Auth wrote a new scrollback region, so append a fresh frame without clearing it.
        tui.restoreRenderState(blankFrame);
        tui.renderNow();
      }
    }
  };

  const commands: Readonly<Record<string, CommandRegistrar>> = {
    ...builtinCommands,
    attach(command) {
      command
        .description('Switch to another session')
        .argument('<id>', 'session ID')
        .action((target: string) => switchTo(target));
    },
    new(command, context) {
      command.description('Create a session and switch to it');
      addSessionOptions(command, agent).action((options: SessionOptions) => {
        const inherited =
          command.getOptionValueSource('agent') === 'default'
            ? { model: `${model}:${thinking}` }
            : {};
        const path = pathFrom(context);
        switchTo(
          slopq.new({
            ...inherited,
            ...options,
            cwd: path(options.cwd ?? cwd),
            dir: options.dir?.map(path) ?? session.dirs,
          }),
        );
      });
    },
  };
  const context: CommandContext = { slopq, cwd, session, signal, print() {}, login };
  const definitions = new Command();
  for (const [name, registrar] of Object.entries(commands))
    installCommand(definitions, name, registrar, context);
  const menu = [
    ...definitions.commands,
    new Command('help').description('List commands'),
    ...router.program.commands.filter((command) => router.commands.has(command.name())),
  ];
  const isCommand = (name: string) =>
    visibleCommands(router.program).some((command) => command.name() === name);
  const pi = new CombinedAutocompleteProvider(menu.map(commandItem), cwd);
  let sessionItems: AutocompleteItem[] | undefined;
  let agentItems: AutocompleteItem[] | undefined;
  const sessionCompletionItems = () => {
    try {
      // Listing probes the locks of every running session, too slow for each key.
      sessionItems ??= slopq.ls().map((item) => ({
        value: item.id,
        label: item.id,
        description: sessionSubject(item.prompt),
      }));
      return sessionItems;
    } catch {
      return []; // An unreadable session must not end attach.
    }
  };
  const agentCompletionItems = () => {
    agentItems ??= slopq.agents({ cwd }).map((agent) => ({
      value: agent.id,
      label: agent.id,
      description: agent.description,
    }));
    return agentItems;
  };
  const argumentItems = (command: Command): AutocompleteItem[] | undefined => {
    if (command.commands.length) return visibleCommands(command).map(commandItem);
    if (!Object.hasOwn(commands, command.name())) return;
    switch (command.registeredArguments[0]?.name()) {
      case 'provider':
        return router.runtime.registry.getProviders().map((provider) => ({
          value: provider.id,
          label: provider.id,
          description: provider.name,
        }));
      case 'id':
        return sessionCompletionItems();
    }
  };
  const optionItems = async (
    command: Command,
    option: Option,
    prefix: string,
    cwdGiven: boolean,
    signal: AbortSignal,
  ): Promise<AutocompleteItem[] | undefined> => {
    if (option.argChoices) return option.argChoices.map((value) => ({ value, label: value }));
    if (Object.hasOwn(commands, command.name())) {
      if (command.name() === 'ls' && option.long === '--parent') return sessionCompletionItems();
      if (command.name() === 'new' && option.long === '--agent' && !cwdGiven)
        return agentCompletionItems();
      if (option.long === '--cwd' || option.long === '--dir') {
        const suggestions = await pi.getSuggestions([prefix], 0, prefix.length, {
          signal,
          force: true,
        });
        const items = suggestions?.items.filter((item) => item.label.endsWith('/'));
        // A directory name without its trailing slash is already a valid value.
        return items?.some((item) => item.value === `${prefix}/`) ? undefined : items;
      }
    }
    // Model catalogs need an async cache refresh, so completing them could delay every key.
  };
  editor.setAutocompleteProvider(completion(menu, isCommand, argumentItems, optionItems, pi));

  for (const error of router.runtime.errors) transcript.error(error.message);

  const runCommand = (text: string) => {
    const args = text.slice(1).trim().split(/\s+/).filter(Boolean);
    const name = args[0];
    const extension = router.commands.get(name);
    const registrar = Object.hasOwn(commands, name) ? commands[name] : extension?.registrar;
    if (!registrar) {
      if (!isCommand(name)) return;
      if (name === 'help') {
        const rows = menu.map((command) => [
          command.createHelp().subcommandTerm(command),
          command.description(),
        ]);
        rows.push(['/text', 'Send /text to the model']);
        showOutput(rows.map(([term, text]) => `/${term.padEnd(28)} ${text}`).join('\n'));
      } else showOutput('', `/${name} only works in the shell`);
      return { name, task: Promise.resolve() };
    }
    let output = '';
    const print = (value: string) => {
      output += `${value}\n`;
    };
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
    const task = Promise.resolve()
      .then(() => {
        installCommand(parser, name, registrar, { ...context, print });
        return parser.parseAsync(args, { from: 'user' });
      })
      .catch((error: unknown) => {
        if (error instanceof CommanderError) return;
        const message = error instanceof Error ? error.message : String(error);
        failure = extension ? `${extension.source}: ${message}` : message;
      })
      .finally(() => showOutput(output, failure));
    return { name, task };
  };

  const send = (text: string, history = text) => {
    clearOutput();
    editor.addToHistory(history);
    slopq.send(id, text).catch((error: unknown) => {
      transcript.error(error instanceof Error ? error.message : undefined);
      tui.requestRender();
    });
  };
  let activeTask: ReturnType<typeof runCommand>;
  editor.onSubmit = (text) => {
    sessionItems = undefined;
    agentItems = undefined;
    if (!text) return;
    if (text.startsWith('//')) return send(text.slice(1), text);
    const command = text.startsWith('/') && runCommand(text);
    if (!command) return send(text);
    editor.disableSubmit = true;
    const task = command.task
      .finally(() => {
        activeTask = undefined;
        editor.disableSubmit = false;
        tui.requestRender();
      })
      .catch(fail);
    activeTask = { name: command.name, task };
  };
  tui.addInputListener((data) => {
    if (!running || activeTask?.name === 'login' || signal.aborted || isKeyRelease(data))
      return { consume: true };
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
  const stateWorker = new Worker(
    new URL(`./state-worker${extname(import.meta.filename)}`, import.meta.url),
    { workerData: session },
  );
  stateWorker.on('message', (reply: StateReply) => {
    const request = inFlight;
    if (!request || request.id !== reply.id) return;
    inFlight = undefined;
    if (signal.aborted || request.revision !== revision) return;
    if ('error' in reply) {
      try {
        readStatus(dir); // Worker check failures are transient; attached session errors escape.
      } catch (error) {
        fail(error);
      }
      return;
    }
    if (reply.state !== undefined && state !== reply.state) {
      state = reply.state;
      tui.requestRender();
    }
  });
  stateWorker.on('error', fail);
  stateWorker.on('exit', (code) => {
    inFlight = undefined;
    if (!signal.aborted) fail(new Error(`State worker exited with code ${code}`));
  });
  const requestState = () => {
    if (inFlight || signal.aborted) return false;
    const id = ++requestId;
    inFlight = { id, revision };
    stateWorker.postMessage(id);
    return true;
  };
  try {
    running = true;
    tui.start();
    const apply = (colors: TerminalColors) => {
      if (signal.aborted || !transcript.theme.apply(colors)) return;
      transcript.invalidate();
      commandOutput.invalidate();
      tui.requestRender();
    };
    tui.queryTerminalColors({ timeoutMs: 0, onLateReply: apply }).then(apply, () => {});
    while (!signal.aborted) {
      const changed = await transcript.refresh(dir, signal);
      const status = readStatus(dir);
      const current = status.state;
      const raw = JSON.stringify(status);
      const rawChanged = raw !== previous;
      if (rawChanged || changed) revision++;
      const now = Date.now();
      let next = state;
      if (rawChanged && current !== 'idle') {
        next = current;
        lastCheck = now;
      } else if (rawChanged || now - lastCheck >= 1000) {
        if (requestState()) lastCheck = now;
      }
      previous = raw;
      const thinkingChanged = liveThinking.update(
        status.state === 'running' ? readLiveThinking(dir, status) : '',
      );
      if (changed || state !== next || thinkingChanged) {
        state = next;
        tui.requestRender();
      }
      await sleep(logPollMs, undefined, { signal }).catch(() => {});
    }
    const reason: unknown = signal.reason;
    if (!(reason instanceof Error && reason.name === 'AbortError')) throw reason;
  } catch (error) {
    if (!isMissing(error) || existsSync(dir)) throw error;
    deleted = true;
    if (running) tui.renderNow(); // Show an error from the /rm that deleted this session.
  } finally {
    controller.abort();
    stateWorker.terminate().catch(fail);
    await activeTask?.task;
    if (running) tui.stop();
    running = false;
    for (const name of signals) process.off(name, detach);
    process.stdin.off('end', detach).off('close', detach).off('error', fail);
    process.stdout.off('error', fail);
  }
  if (deleted) console.log(`Session deleted: ${id}`);
  return next;
}
