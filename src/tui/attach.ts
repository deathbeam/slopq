import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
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
import { Command, CommanderError } from 'commander';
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
  type SessionStatus,
  sessionDir,
} from '../session.ts';
import { sanitizeText, sessionSubject } from '../text.ts';
import { createTerminalInteraction } from './auth-prompt.ts';
import { dim, Transcript } from './transcript.ts';

const commandItem = (command: Command): AutocompleteItem => ({
  value: command.name(),
  label: command.name(),
  description: command.description(),
});

// Includes Commander's implicit help command and omits hidden ones.
const visibleCommands = (command: Command) => command.createHelp().visibleCommands(command);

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

function completion(
  menu: readonly Command[],
  isCommand: (name: string) => boolean,
  argumentItems: (command: Command) => AutocompleteItem[] | undefined,
  cwd: string,
): AutocompleteProvider {
  const pi = new CombinedAutocompleteProvider(menu.map(commandItem), cwd);
  let completed = '';
  return {
    async getSuggestions(lines, row, column, options) {
      completed = lines[row].slice(0, column);
      const [first, ...words] = completed.trimStart().split(/\s+/);
      if (row || !first.startsWith('/')) return pi.getSuggestions(lines, row, column, options);
      const command = menu.find((item) => item.name() === first.slice(1));
      // Pi would match //ls as /ls and /run as /instructions, and Enter would run the match.
      if (first.startsWith('//') || (!command && isCommand(first.slice(1)))) return null;
      const typed = words.pop();
      const argument = command?.registeredArguments[0];
      const given = words.filter((word) => !word.startsWith('-')).length;
      const items =
        command && typed !== undefined && (!given || argument?.variadic)
          ? argumentItems(command)
          : undefined;
      if (typed === undefined || !items) return pi.getSuggestions(lines, row, column, options);
      // Enter applies an open menu instead of submitting, so open none once the input can run as is.
      const complete = typed
        ? items.some((item) => item.value === typed)
        : given > 0 || argument?.required === false;
      const matches = items.filter((item) => item.value.startsWith(typed));
      return complete ? null : { items: matches, prefix: typed };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      // Keys that arrive together reach the editor before the menu updates.
      if (lines[cursorLine].slice(0, cursorCol) !== completed)
        return { lines, cursorLine, cursorCol };
      return pi.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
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
  const editor = new Editor(tui, transcript.theme.editor, { paddingX: 1 });
  let state: SessionStatus['state'] | undefined;
  let running = false;
  tui.addChild(transcript);
  tui.addChild(liveThinking);
  tui.addChild(editor);
  tui.addChild({
    render(width) {
      if (!state) return [''];
      const { failure, tool, user, markdown } = transcript.theme;
      const stateColor = { idle: tool.fg, running: markdown.code, error: failure.fg }[state];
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

  const showOutput = (output: string) => {
    if (!output) return;
    transcript.add(new Text(sanitizeText(output.trimEnd()), 1, 0));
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
  let sessionItems: AutocompleteItem[] | undefined;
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
        try {
          // Listing probes the locks of every running session, too slow for each key.
          sessionItems ??= slopq.ls().map((item) => ({
            value: item.id,
            label: item.id,
            description: sessionSubject(item.prompt),
          }));
          return sessionItems;
        } catch {
          return []; // Pi does not catch completion errors, so an unreadable session would end attach.
        }
    }
  };
  editor.setAutocompleteProvider(completion(menu, isCommand, argumentItems, cwd));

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
      } else transcript.error(`/${name} only works in the shell`);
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
    const task = Promise.resolve()
      .then(() => {
        installCommand(parser, name, registrar, { ...context, print });
        return parser.parseAsync(args, { from: 'user' });
      })
      .finally(() => showOutput(output))
      .catch((error: unknown) => {
        if (error instanceof CommanderError) return;
        const message = error instanceof Error ? error.message : String(error);
        transcript.error(extension ? `${extension.source}: ${message}` : message);
      });
    return { name, task };
  };

  const send = (text: string, history = text) => {
    editor.addToHistory(history);
    slopq.send(id, text).catch((error: unknown) => {
      transcript.error(error instanceof Error ? error.message : undefined);
      tui.requestRender();
    });
  };
  let activeTask: ReturnType<typeof runCommand>;
  editor.onSubmit = (text) => {
    sessionItems = undefined;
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
  try {
    running = true;
    tui.start();
    const apply = (colors: TerminalColors) => {
      if (signal.aborted || !transcript.theme.apply(colors)) return;
      transcript.invalidate();
      tui.requestRender();
    };
    tui.queryTerminalColors({ timeoutMs: 0, onLateReply: apply }).then(apply, () => {});
    while (!signal.aborted) {
      const changed = await transcript.refresh(dir, signal);
      const status = readStatus(dir);
      const current = status.state;
      const thinkingChanged = liveThinking.update(
        status.state === 'running' ? readLiveThinking(dir, status) : '',
      );
      if (changed || state !== current || thinkingChanged) {
        state = current;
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
