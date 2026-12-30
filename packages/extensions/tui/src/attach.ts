import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import type { Models } from '@earendil-works/pi-ai';
import {
  type Component,
  getNativeClipboard,
  isKeyRelease,
  matchesKey,
  ProcessTerminal,
  type TerminalColors,
  TuiMainScreen,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import {
  displayPath,
  formatTokens,
  installCommand,
  isMissing,
  loadImage,
  mergeCommands,
  sanitizeText,
  tokenize,
  withCompletion,
  type CommandContext,
  type CommandRegistrar,
  type LoginOptions,
  type Session,
  type SessionState,
  type SessionUpdate,
} from '@slopq/cli';
import { addImage, imagesInText } from '@slopq/cli/transcript';
import { Command } from 'commander';

import { CompletionEditor, createCompletion } from './completion.ts';
import { Transcript } from './transcript.ts';

const clipboardTimeoutMs = 2000;
const maxClipboardBytes = 4.5 * 1024 * 1024;
const execFileAsync = promisify(execFile);

type FooterOptions = {
  width: number;
  state: SessionState;
  agent: string;
  model: string;
  cwd: string;
  usage: Transcript['usageStats'];
  theme: Transcript['theme'];
};

function isCommanderError(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('commander.')
  );
}

async function readWlPaste(
  signal: AbortSignal,
  args: string[],
): Promise<Buffer | null | undefined> {
  try {
    const { stdout } = await execFileAsync('wl-paste', args, {
      encoding: 'buffer',
      timeout: clipboardTimeoutMs,
      maxBuffer: maxClipboardBytes,
      signal,
    });
    return stdout.length ? stdout : null;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean };
    if (failure.code === 'ENOENT') return undefined;
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw new Error('Clipboard content is too large');
    if (failure.killed) throw new Error('Reading the clipboard timed out');
    if (typeof failure.code === 'number') return null;
    throw error;
  }
}

// shortcut: Wayland paste tries image/png then text only, add other clipboard formats if they matter.
async function readClipboard(signal: AbortSignal): Promise<Uint8Array | string | null> {
  signal.throwIfAborted();
  if (process.env.WAYLAND_DISPLAY) {
    const image = await readWlPaste(signal, ['--type', 'image/png']);
    if (image) return image;
    if (image === null)
      return (await readWlPaste(signal, ['--no-newline', '--type', 'text']))?.toString() ?? null;
  }
  const clipboard = getNativeClipboard();
  if (!clipboard) throw new Error('Clipboard access is not available');
  const image = await clipboard.getImage();
  signal.throwIfAborted();
  if (image === undefined) throw new Error('Clipboard access is not available');
  if (image) return image;
  const text = await clipboard.getText();
  signal.throwIfAborted();
  if (text === undefined) throw new Error('Clipboard access is not available');
  return text || null;
}

export function renderFooter({ width, state, agent, model, cwd, usage, theme }: FooterOptions) {
  const { failure, success, input, pending, quiet } = theme;
  const stateColor = {
    idle: success.fg,
    running: pending.fg,
    pending: pending.fg,
    waiting: pending.fg,
    error: failure.fg,
    killed: failure.fg,
  }[state];
  function clean(text: string) {
    return sanitizeText(text).replace(/\s/g, ' ');
  }
  const { context, cache, cacheTokens } = usage;
  const usageParts: string[] = [];
  if (context) {
    const percent = Math.round((context.tokens / context.window) * 100);
    const color = percent > 90 ? failure.fg : percent > 70 ? pending.fg : success.fg;
    usageParts.push(
      `${formatTokens(context.tokens)}/${formatTokens(context.window)} ${color(`${percent}%`)}`,
    );
  }
  if (cache !== undefined) {
    const percent = Math.round(cache * 100);
    const color = percent >= 90 ? success.fg : percent >= 75 ? pending.fg : failure.fg;
    const cacheText = `${formatTokens(cacheTokens)} ${color(`${percent}%`)} cached`;
    usageParts.push(context ? `(${cacheText})` : cacheText);
  }
  const separator = quiet(' · ');
  const left = [
    stateColor(clean(state)),
    usageParts.length ? usageParts.join(' ') : undefined,
    agent && clean(agent),
    model && input.fg(clean(model)),
    clean(displayPath(cwd)),
  ]
    .filter((text): text is string => Boolean(text))
    .join(separator);
  const hints = [quiet('Ctrl+C detach'), quiet('Ctrl+O details')].join(separator);
  const gap = width - visibleWidth(left) - visibleWidth(hints);
  if (gap >= 0) return `${left}${' '.repeat(gap)}${hints}`;
  return truncateToWidth(left, width);
}

export function renderAttachFrame({
  transcript,
  editor,
  footer,
  ready,
  width,
  rows,
}: {
  transcript: Transcript;
  editor: Component;
  footer: Component;
  ready: boolean;
  width: number;
  rows: number;
}) {
  const editorLines = editor.render(width);
  const footerLines = footer.render(width);
  const below = editorLines.length + footerLines.length + (ready ? 1 : 0);
  transcript.setTerminalRows(Math.max(1, rows - below));
  const content = ready ? transcript.render(width) : [];
  const lines = [...content];
  if (content.length) lines.push('');
  lines.push(...editorLines, ...footerLines);
  if (ready) transcript.setViewport(lines.length, rows);
  return lines;
}

/** Runs until the user detaches or the session is deleted. Returns the session to attach next, if any. */
export async function attach(
  session: Session,
  base: CommandContext,
  registry: Models,
): Promise<Session | undefined> {
  const { id, cwd } = session;
  const controller = new AbortController();
  const { signal } = controller;
  let next: Session | undefined;
  let deleted = false;
  function switchTo(target: string) {
    signal.throwIfAborted();
    next = base.slopq.session(target);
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
  function throwAbortReason() {
    const reason: unknown = signal.reason;
    if (signal.aborted && !(reason instanceof Error && reason.name === 'AbortError')) throw reason;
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
  const transcript = new Transcript((senderId) => {
    try {
      return base.slopq.session(senderId).agent;
    } catch {
      return undefined;
    }
  }, session.agent);
  const theme = transcript.theme;
  transcript.onChange = () => tui.requestRender();
  const editor = new CompletionEditor(tui, theme.editor, { paddingX: 1 });
  const pastedImages = new Map<number, Uint8Array>();
  let pasting = false;
  let activeTask: ReturnType<typeof runCommand> | undefined;
  let state: SessionState | undefined;
  let ready = false;
  let running = false;
  const footer: Component = {
    render(width) {
      if (!state) return [''];
      return [
        renderFooter({
          width,
          state,
          agent: session.agent,
          model: session.model,
          cwd,
          usage: transcript.usageStats,
          theme,
        }),
      ];
    },
    invalidate() {},
  };
  const root: Component = {
    render(width) {
      return renderAttachFrame({
        transcript,
        editor,
        footer,
        ready,
        width,
        rows: tui.terminal.rows,
      });
    },
    invalidate() {
      transcript.invalidate();
      editor.invalidate();
      footer.invalidate?.();
    },
  };
  tui.addChild(root);
  tui.setFocus(editor);
  function clearOutput() {
    if (!transcript.clearCommand()) return;
    tui.requestRender();
  }
  function showPending(command: string) {
    if (!running || signal.aborted) return;
    transcript.commandPending(command);
    tui.requestRender();
  }
  function showOutput(command: string, output: string, error?: string) {
    if (!running || signal.aborted) return;
    transcript.commandOutput(command, output, error);
    tui.requestRender();
  }
  async function login(provider: string, options: LoginOptions & { signal?: AbortSignal }) {
    const stop = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
    stop.throwIfAborted();
    try {
      // The auth prompt owns stdin and stdout until the editor resumes.
      transcript.stop();
      tui.stop();
      running = false;
      transcript.clearCommand();
      await base.login(provider, { ...options, signal: stop });
    } finally {
      if (!running && !signal.aborted) {
        running = true;
        tui.start();
        // Auth wrote a new scrollback region, so append a fresh frame without clearing it.
        tui.restoreRenderState(blankFrame);
        tui.renderNow();
      }
    }
  }

  const attachRegistrar: CommandRegistrar = (command) => {
    command
      .helpGroup('Extensions:')
      .description('Attach to a session')
      .addArgument(withCompletion(command.createArgument('<id>', 'session ID'), 'related-session'))
      .action((target: string) => switchTo(target));
  };
  const definitions = new Command('slopq');
  const helpCommand: CommandRegistrar = (command, ctx) => {
    command
      .description('List commands')
      .addArgument(
        withCompletion(command.createArgument('[command]', 'command name'), () =>
          definitions.commands.map((item) => ({
            value: item.name(),
            description: item.summary() || item.description(),
          })),
        ),
      )
      .action((name?: string) => {
        const target = name
          ? definitions.commands.find((item) => item.name() === name)
          : definitions;
        if (!target) throw new Error(`Unknown command '${name}'`);
        target.configureOutput({ writeOut: ctx.print }).outputHelp();
      });
  };
  const registrations = mergeCommands(base.commands, [
    { name: 'attach', source: '', registrar: attachRegistrar },
    { name: 'help', source: '', registrar: helpCommand },
  ]);
  function refreshSession() {
    try {
      session = base.slopq.session(id);
    } catch {
      return;
    }
    transcript.setAgent(session.agent);
  }
  const context: CommandContext = {
    ...base,
    cwd,
    get session() {
      return session;
    },
    signal,
    commands: registrations,
    print() {},
    open: (target) => switchTo(target),
    login,
  };
  function getOutHelpWidth() {
    return Math.max(1, tui.terminal.columns - 2);
  }
  definitions.configureOutput({ getOutHelpWidth });
  for (const command of registrations) {
    try {
      installCommand(definitions, command, context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      transcript.error(command.source ? `${command.source}: ${message}` : message);
    }
  }
  definitions.configureHelp({
    subcommandTerm: (command) => `/${command.createHelp().subcommandTerm(command)}`,
    visibleOptions: () => [],
    commandUsage: () => '/<command> [arguments]',
  });
  const { autocomplete, resetCache } = createCompletion(
    editor,
    definitions.commands,
    context,
    registry,
  );
  editor.setAutocompleteProvider(autocomplete);

  function runCommand(text: string) {
    const parsed = tokenize(text.slice(1));
    const args = parsed.words.map((word, index) => (index === 0 ? word.raw : word.value));
    const name = args[0];
    if (parsed.open && registrations.some((command) => command.name === name)) {
      showOutput(text, '', 'Unmatched quote');
      return Promise.resolve();
    }
    const registered = registrations.find((command) => command.name === name);
    if (!registered) return;
    let output = '';
    function print(value: string) {
      output += `${value}\n`;
    }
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
        getOutHelpWidth,
      })
      .exitOverride();
    let failure: string | undefined;
    // Let a command that settles at once replace the pending panel before it renders.
    queueMicrotask(() => showPending(text));
    const task = (async () => {
      try {
        installCommand(parser, registered, { ...context, print });
        await parser.parseAsync(args, { from: 'user' });
        refreshSession();
      } catch (error: unknown) {
        if (isCommanderError(error)) return;
        const message = error instanceof Error ? error.message : String(error);
        failure = registered.source ? `${registered.source}: ${message}` : message;
      }
    })().finally(() => showOutput(text, output, failure));
    return task;
  }

  function send(text: string) {
    clearOutput();
    const images = imagesInText(text, pastedImages);
    context.slopq.send(id, text, images.length ? { images } : undefined).catch((error: unknown) => {
      if (signal.aborted) return;
      transcript.error(error instanceof Error ? error.message : undefined);
      tui.requestRender();
    });
  }
  function syncSubmit() {
    editor.disableSubmit = pasting || activeTask !== undefined;
  }
  async function pasteClipboard() {
    if (pasting) return;
    pasting = true;
    syncSubmit();
    try {
      const content = await readClipboard(signal);
      if (!running || signal.aborted) return;
      if (!content) {
        showOutput('Ctrl+V', '', 'Nothing to paste');
        return;
      }
      if (typeof content === 'string') {
        const text = sanitizeText(content.replaceAll('\r\n', '\n').replaceAll('\r', '\n'));
        editor.handleInput(`\x1b[200~${text}\x1b[201~`);
      } else {
        await loadImage(content, { name: 'on the clipboard', signal });
        if (!running || signal.aborted) return;
        editor.insertTextAtCursor(addImage(pastedImages, content));
      }
      tui.requestRender();
    } catch (error) {
      if (!running || signal.aborted) return;
      showOutput('Ctrl+V', '', error instanceof Error ? error.message : String(error));
    } finally {
      pasting = false;
      syncSubmit();
    }
  }
  editor.onSubmit = (text) => {
    resetCache();
    if (!text) return;
    editor.addToHistory(text);
    if (text.startsWith('//')) return send(text.slice(1));
    const task = text.startsWith('/') && runCommand(text);
    if (!task) return send(text);
    editor.disableSubmit = true;
    activeTask = task
      .finally(() => {
        activeTask = undefined;
        syncSubmit();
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
    if (matchesKey(data, 'ctrl+v')) {
      void pasteClipboard();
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
  function applyUpdate(update: SessionUpdate) {
    const changed = transcript.apply(update);
    state = transcript.state.state;
    if (state) ready = true;
    return changed;
  }
  try {
    running = true;
    tui.start();
    function apply(colors: TerminalColors) {
      if (signal.aborted || !theme.apply(colors)) return;
      transcript.invalidate();
      tui.requestRender();
    }
    tui.queryTerminalColors({ timeoutMs: 0, onLateReply: apply }).then(apply, () => {});
    try {
      for await (const update of base.slopq.watch(id, { signal })) {
        if (applyUpdate(update) && ready) tui.requestRender();
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (signal.aborted) throwAbortReason();
    else deleted = true;
  } finally {
    editor.setAutocompleteProvider(autocomplete);
    if (running && !signal.aborted) {
      ready = true;
      tui.renderNow();
    }
    controller.abort();
    if (activeTask) await Promise.race([activeTask, sleep(100)]);
    transcript.stop();
    if (running) tui.stop();
    running = false;
    for (const name of signals) process.off(name, detach);
    process.stdin.off('end', detach).off('close', detach).off('error', fail);
    process.stdout.off('error', fail);
  }
  throwAbortReason();
  if (deleted) console.log(`Session deleted: ${id}`);
  return next;
}
