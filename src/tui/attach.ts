import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import {
  Container,
  getNativeClipboard,
  isKeyRelease,
  matchesKey,
  ProcessTerminal,
  Spacer,
  type TerminalColors,
  Text,
  TuiMainScreen,
  truncateToWidth,
} from '@earendil-works/pi-tui';
import { Command, CommanderError } from 'commander';

import { createSlopq } from '../api.ts';
import {
  builtinCommands,
  type CommandRouter,
  installCommand,
  withCompletion,
} from '../commands.ts';
import { isMissing } from '../config.ts';
import type { CommandContext, CommandRegistrar } from '../extensions.ts';
import { loadImage } from '../image.ts';
import { logPollMs } from '../log.ts';
import { readSessionState } from '../runner.ts';
import {
  type InboxRequest,
  loadSession,
  readStatus,
  type Session,
  type SessionState,
  sessionDir,
} from '../session.ts';
import { errorText, formatTokens, oneLine, sanitizeText, sessionSubject } from '../text.ts';
import { createTerminalInteraction } from './auth-prompt.ts';
import { CompletionEditor, createCompletion, tokenize, visibleCommands } from './completion.ts';
import { dim, Panel, Transcript } from './transcript.ts';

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

export class PendingInputs extends Container {
  private cache = new Map<string, string | undefined>();
  private rows: string[] = [];

  async refresh(
    dir: string,
    ids: readonly string[],
    committed: ReadonlySet<string>,
    theme: Transcript['theme'],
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
      return text !== undefined && !committed.has(id) ? [text] : [];
    });
    const changed = JSON.stringify(rows) !== JSON.stringify(this.rows);
    this.rows = rows;
    if (changed) {
      this.clear();
      for (const text of rows)
        this.children.push(new Panel(theme.pending, '…', text), new Spacer());
    }
    return changed;
  }
}

export function renderFooter({ width, state, agent, model, cwd, usage, theme }: FooterOptions) {
  const { failure, success, input, pending } = theme;
  const stateColor = {
    idle: success.fg,
    running: pending.fg,
    pending: pending.fg,
    waiting: pending.fg,
    error: failure.fg,
  }[state];
  function clean(text: string) {
    return sanitizeText(text).replace(/\s/g, ' ');
  }
  const { context, cache, cacheTokens } = usage;
  let contextField: string | undefined;
  if (context) {
    const percent = Math.round((context.tokens / context.window) * 100);
    const color = percent > 90 ? failure.fg : percent > 70 ? pending.fg : success.fg;
    contextField = `ctx ${formatTokens(context.tokens)}/${formatTokens(context.window)} ${color(`${percent}%`)}`;
  }
  let cacheField: string | undefined;
  if (cache !== undefined) {
    const percent = Math.round(cache * 100);
    const color = percent >= 90 ? success.fg : percent >= 75 ? pending.fg : failure.fg;
    cacheField = `cache ${formatTokens(cacheTokens)} ${color(`${percent}%`)}`;
  }
  const fields: (string | undefined)[] = [
    state && stateColor(clean(state)),
    agent && clean(agent),
    model && input.fg(clean(model)),
    contextField,
    cacheField,
    dim('Ctrl+C detach'),
    dim('Ctrl+O details'),
    clean(cwd),
  ];
  const footer = fields.flatMap((text) => (text ? [text] : [])).join(dim(' · '));
  return truncateToWidth(footer, width);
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
  const theme = transcript.theme;
  const pinned = new Container();
  const liveThinking = new Text('', 1, 0, dim);
  const thinkingGap = new Spacer(0);
  let liveThinkingText = '';
  const pending = new PendingInputs();
  const commandOutput = new Container();
  pinned.children.push(liveThinking, thinkingGap, pending, commandOutput);
  const editor = new CompletionEditor(tui, theme.editor, { paddingX: 1 });
  const pastedImages = new Map<number, Uint8Array>();
  let pasting = false;
  let activeTask: ReturnType<typeof runCommand> | undefined;
  let state: SessionState | undefined;
  let stateLoop: Promise<void> | undefined;
  let running = false;
  let interaction: ReturnType<typeof createTerminalInteraction> | undefined;
  tui.addChild(transcript);
  tui.addChild(pinned);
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
          theme,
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
  function showPending(command: string) {
    if (!running || signal.aborted) return;
    commandOutput.clear();
    commandOutput.addChild(new Panel(theme.pending, '…', sanitizeText(oneLine(command))));
    commandOutput.addChild(new Spacer());
    tui.requestRender();
  }
  function showOutput(command: string, output: string, error?: string) {
    if (!running || signal.aborted) return;
    const text = sanitizeText(output).trimEnd();
    const title = sanitizeText(oneLine(command));
    commandOutput.clear();
    if (text.trim()) commandOutput.addChild(new Panel(theme.report, title, `\n\n${text}`));
    if (error !== undefined)
      commandOutput.addChild(new Panel(theme.failure, 'Error:', errorText(error)));
    if (commandOutput.children.length) commandOutput.addChild(new Spacer());
    tui.requestRender();
  }
  async function login(provider: string, options: { apiKey?: boolean }) {
    signal.throwIfAborted();
    try {
      // The auth prompt owns stdin and stdout until the editor resumes.
      tui.stop();
      running = false;
      commandOutput.clear();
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
  function getOutHelpWidth() {
    return Math.max(1, tui.terminal.columns - 2);
  }
  const definitions = new Command('slopq').configureOutput({ getOutHelpWidth });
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
        if (!target)
          throw new Error(
            isCommand(name!) ? `/${name} only works in the shell` : `Unknown command '${name}'`,
          );
        target.configureOutput({ writeOut: ctx.print }).outputHelp();
      });
  };
  const commands = [
    ...Object.entries(builtinCommands).map(([name, registrar]) => ({
      name,
      registrar,
      source: '',
    })),
    ...router.commands.values(),
    { name: 'help', registrar: helpCommand, source: '' },
  ];
  for (const command of commands) {
    try {
      installCommand(definitions, command.name, command.registrar, context, command.source);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      transcript.error(command.source ? `${command.source}: ${message}` : message);
    }
  }
  definitions.configureHelp({
    sortSubcommands: true,
    subcommandTerm: (command) => `/${command.createHelp().subcommandTerm(command)}`,
    visibleOptions: () => [],
    commandUsage: () => '/<command> [arguments]',
  });
  function isCommand(name: string) {
    return visibleCommands(router.program).some((command) => command.name() === name);
  }
  const { autocomplete, resetCache } = createCompletion(
    editor,
    definitions.commands,
    isCommand,
    context,
    router.runtime.registry,
  );
  editor.setAutocompleteProvider(autocomplete);

  for (const error of router.runtime.errors) transcript.error(error.message);

  function runCommand(text: string) {
    const parsed = tokenize(text.slice(1));
    const args = parsed.words.map((word, index) => (index === 0 ? word.raw : word.value));
    const name = args[0];
    if (parsed.open && (commands.some((command) => command.name === name) || isCommand(name))) {
      showOutput(text, '', 'Unmatched quote');
      return Promise.resolve();
    }
    const registered = commands.find((command) => command.name === name);
    if (!registered) {
      if (!isCommand(name)) return;
      showOutput(text, '', `/${name} only works in the shell`);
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
        getOutHelpWidth,
      })
      .exitOverride();
    let failure: string | undefined;
    // Let a command that settles at once replace the pending panel before it renders.
    queueMicrotask(() => showPending(text));
    const task = (async () => {
      installCommand(parser, name, registered.registrar, { ...context, print }, registered.source);
      return parser.parseAsync(args, { from: 'user' });
    })()
      .catch((error: unknown) => {
        if (error instanceof CommanderError) return;
        const message = error instanceof Error ? error.message : String(error);
        failure = registered.source ? `${registered.source}: ${message}` : message;
      })
      .finally(() => showOutput(text, output, failure));
    return task;
  }

  function send(text: string) {
    clearOutput();
    const images = [...pastedImages]
      .filter(([number]) => text.includes(`[image ${number}]`))
      .map(([, image]) => image);
    slopq.send(id, text, images.length ? { images } : undefined).catch((error: unknown) => {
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
        const number = pastedImages.size + 1;
        pastedImages.set(number, content);
        editor.insertTextAtCursor(`[image ${number}]`);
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
      if (signal.aborted || !theme.apply(colors)) return;
      transcript.invalidate();
      pinned.invalidate();
      tui.requestRender();
    }
    tui.queryTerminalColors({ timeoutMs: 0, onLateReply: apply }).then(apply, () => {});
    while (!signal.aborted) {
      const ids = (await readdir(join(dir, 'inbox'))).sort();
      const readMessages = ids.some((id) => !transcript.committed.has(id));
      const changed = await transcript.refresh(dir, signal, readMessages);
      const pendingChanged = await pending.refresh(dir, ids, transcript.committed, theme, signal);
      const status = readStatus(dir);
      const thinking = sanitizeText(
        status.state === 'running' ? readLiveThinking(dir, status) : '',
      ).trimEnd();
      const thinkingChanged = thinking !== liveThinkingText;
      liveThinkingText = thinking;
      liveThinking.setText(thinking);
      thinkingGap.setLines(thinking.trim() ? 1 : 0);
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
