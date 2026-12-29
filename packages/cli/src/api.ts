import { type FSWatcher, statSync, truncateSync, watch } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AuthInteraction, Model, Models, TranscriptContext } from '@earendil-works/pi-ai';

import { type LoginOptions, login, logout } from './auth.ts';
import { isMissing, requireDirectory } from './config.ts';
import { loadImage } from './image.ts';
import { createEventWriter, loadImages, logPollMs, parseRecords, readBatches } from './log.ts';
import type { ListModelsOptions, ProviderStatus } from './models.ts';
import { installPackages, uninstallPackages } from './packages.ts';
import { type AgentInfo, listAgents, readAgent } from './project.ts';
import {
  interrupt,
  last,
  listSessions,
  readLive,
  readSessionState,
  removeLive,
  runAsOwner,
  send,
  wait,
} from './runner.ts';
import { type SearchResult, searchSessions } from './search.ts';
import {
  clearSessionData,
  createSession,
  type ExtensionData,
  loadSession,
  parseInboxRequest,
  type Notice,
  readStatus,
  type Sender,
  type Session,
  type SessionConfig,
  type SessionEvent,
  type SessionMeta,
  type SessionMessage,
  type SessionOptions,
  type SessionState,
  type SessionSummary,
  sessionConfig,
  sessionDir,
  writeJsonAtomic,
} from './session.ts';

const statePollMs = 500;

export type { ExtensionData };

export interface RunOptions extends SessionOptions, SendOptions {
  signal?: AbortSignal;
}

export interface InventoryOptions {
  cwd?: string;
}

export interface PromptOptions extends InventoryOptions {
  agent?: string;
}

export interface ListSessionsOptions {
  cwd?: string;
  state?: readonly SessionState[];
  parent?: string;
  after?: number;
  before?: number;
  signal?: AbortSignal;
}

export type { SearchMatch, SearchResult } from './search.ts';

export interface SendOptions {
  /** Image paths relative to the session cwd when scoped, else the process cwd, or image bytes. */
  images?: (string | Uint8Array)[];
}

export interface EventsOptions {
  follow?: boolean;
  signal?: AbortSignal;
}

/**
 * One update from `slopq.watch`, which replays the session log from the start and follows it live.
 *
 * - `event` and `message` are yielded in their log's file order. Before a batch of messages, events
 *   already written to the event log are yielded first, so events that explain a message precede it.
 *   After a `clear` event, no message from before the clear is yielded, and messages restart from the new log.
 * - Messages inline image data like `messages()` does; a stored image whose file is missing becomes an
 *   `[image no longer available]` text block.
 * - `state`, `queued` and `live` are yielded only when they change, not from every poll. `state` is
 *   yielded only at the end of a complete pass over events, messages, queued prompts and live blocks; a
 *   pass that sees a `clear` starts over before yielding state; a `clear` or `run_start` forgets the
 *   known state and starts a new state read immediately. `state` comes from the nonblocking session
 *   state read in the background, so watching never blocks a runner and a slow state read never delays
 *   events; if that read fails, `state` falls back to the session's status file. `queued` is the
 *   full current list of uncommitted prompts in inbox order, each with its request `id` (the ID `send`
 *   returns), raw `text`
 *   and optional `sender`; `live` is the non-empty thinking and text blocks `{ id, text }` of the
 *   assistant message being written, empty when idle. Block ids match `thinking_start`, `text_start`
 *   and the saved message.
 * - The iterator ends normally when the session is deleted, when a watched session file (event log, message
 *   log, inbox or status) is missing (`ENOENT`), or when `signal` aborts, matching `events({ follow })`.
 *   It rejects for an unknown session or one outside the client's parent scope. Breaking out of the loop
 *   closes its file watchers and cancels its reads and timers. A caller iterating by hand must cancel a
 *   pending `next()` with `signal`; `return()` cannot settle it while it waits (normal async generator
 *   behavior), and `for await` does not wait that way.
 */
export type SessionUpdate =
  | { type: 'event'; event: SessionEvent }
  | { type: 'message'; message: SessionMessage }
  | { type: 'state'; state: SessionState }
  | { type: 'queued'; prompts: { id: string; text: string; sender?: Sender }[] }
  | { type: 'live'; blocks: { id: string; text: string }[] };

export type Slopq = ReturnType<typeof createSlopq>;

export interface SlopqContext {
  /** Use ctx.slopq in extensions. In tools and other hooks that receive ctx, its session methods reach
   * only this session's direct workers and need a saved session.
   * The imported slopq is for standalone scripts; using it in a tool creates unrelated sessions. */
  readonly slopq: Slopq;
  readonly cwd: string;
  readonly signal: AbortSignal | undefined;
  readonly session?: SessionMeta & { id?: string };
}

export interface ExtensionContext extends SlopqContext {
  readonly session: SessionMeta & { id?: string };
  readonly registry: Models;
  readonly messages: readonly AgentMessage[];
  /**
   * Per-session JSON store; keys are shared across extensions, so use the extension name: the file name
   * without its suffix in a package's `extensions/` directory.
   */
  readonly data: ExtensionData;
  /**
   * Appends a `notice` event to the running session's event log, which a frontend shows and `slopq events`
   * prints. Returns the notice `id`; pass it as `id` in a later notice to update the same block. Without an
   * `id`, a new one is assigned. Does nothing outside a runner, i.e. for one-off `run` and in `withSession`.
   */
  notify(notice: Notice): string;
}

/** Next model request for the owned session. Valid only while a `SessionOperation` runs. */
export type NextRequest = () => Promise<{
  context: TranscriptContext;
  model: Model<Api>;
}>;

/**
 * Runs while `withSession` owns the session. `ctx` and `nextRequest` are valid only until the returned
 * promise settles; an error from `fn` reaches the caller without failing the session.
 */
export type SessionOperation<T> = (
  ctx: ExtensionContext,
  nextRequest: NextRequest,
) => T | Promise<T>;

type LogRecord = SessionEvent | SessionMessage;

async function* readRecords<T extends LogRecord>(file: string, { follow, signal }: EventsOptions) {
  for await (const { data } of readBatches(file, { follow, signal })) {
    for (const record of parseRecords<T>(data)) {
      if (signal?.aborted) return;
      yield record;
    }
  }
}

function samePrompts(left: readonly { id: string }[], right: readonly { id: string }[]) {
  return left.length === right.length && left.every((value, index) => value.id === right[index].id);
}

async function* watchSession(
  session: Session,
  signal?: AbortSignal,
): AsyncGenerator<SessionUpdate, void, void> {
  const dir = sessionDir(session.id);
  const controller = new AbortController();
  const stopSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const eventsPath = join(dir, 'events.jsonl');
  const messagesPath = join(dir, 'messages.jsonl');
  let eventOffset = 0;
  let messageOffset = 0;
  let generation = 0;
  let committed = new Set<string>();
  let inbox = new Map<string, { text: string; sender?: Sender } | undefined>();
  let state: SessionState | undefined;
  let lastState: SessionState | undefined;
  let queued: { id: string; text: string; sender?: Sender }[] = [];
  let live: { id: string; text: string }[] = [];
  let stateDue = 0;
  let stateRead: Promise<void> | undefined;

  function startStateRead() {
    if (stopSignal.aborted || stateRead || Date.now() < stateDue) return;
    stateDue = Date.now() + statePollMs;
    const read = readSessionState(session, { nonblocking: true, signal: stopSignal })
      .then((next) => {
        if (stateRead !== read) return;
        if (next !== undefined) state = next;
        else if (state === undefined) stateDue = Date.now() + logPollMs;
      })
      .catch(() => {
        if (stateRead !== read || stopSignal.aborted || state !== undefined) return;
        try {
          state = readStatus(dir).state;
        } catch {
          state = 'error';
        }
      })
      .finally(() => {
        if (stateRead === read) stateRead = undefined;
        wake?.();
      });
    stateRead = read;
  }

  async function* drainEvents(): AsyncGenerator<SessionUpdate, void, void> {
    if (statSync(eventsPath).size === eventOffset) return;
    for await (const { data, offset } of readBatches(eventsPath, {
      offset: eventOffset,
      signal: stopSignal,
    })) {
      for (const event of parseRecords<SessionEvent>(data)) {
        if (event.type === 'clear' || event.type === 'run_start') {
          state = stateRead = undefined;
          stateDue = 0;
          if (event.type === 'clear') {
            generation++;
            messageOffset = 0;
            committed = new Set();
          }
        }
        yield { type: 'event', event };
      }
      eventOffset = offset;
    }
  }

  async function* drainMessages(): AsyncGenerator<SessionUpdate, void, void> {
    if (statSync(messagesPath).size === messageOffset) return;
    const current = generation;
    for await (const { data, offset } of readBatches(messagesPath, {
      offset: messageOffset,
      signal: stopSignal,
    })) {
      yield* drainEvents();
      // A clear during the event drain may have replaced the bytes under our cursor.
      if (current !== generation) return;
      for (const message of parseRecords<SessionMessage>(data)) {
        if (stopSignal.aborted) return;
        if (message.role === 'user' && typeof message.requestId === 'string')
          committed.add(message.requestId);
        yield { type: 'message', message: loadImages(message) };
      }
      messageOffset = offset;
    }
  }

  async function readPrompts() {
    const ids = (await readdir(join(dir, 'inbox'))).sort();
    const cache = new Map<string, { text: string; sender?: Sender } | undefined>();
    // Publications are immutable until unlink, so each ID needs only one read.
    for (const id of ids) {
      if (inbox.has(id)) {
        cache.set(id, inbox.get(id));
        continue;
      }
      try {
        const path = join(dir, 'inbox', id);
        const { text, sender } = parseInboxRequest(
          JSON.parse(await readFile(path, { encoding: 'utf8', signal: stopSignal })),
        );
        cache.set(id, sender ? { text, sender } : { text });
      } catch {
        if (stopSignal.aborted) break;
        // A handoff can unlink a request between readdir and readFile.
      }
    }
    inbox = cache;
    if (stopSignal.aborted) return [];
    return ids.flatMap((id) => {
      const prompt = inbox.get(id);
      return committed.has(id) || prompt === undefined ? [] : [{ id, ...prompt }];
    });
  }

  let changed = false;
  let wake: (() => void) | undefined;
  const watchers: FSWatcher[] = [];
  function closeWatchers() {
    for (const watcher of watchers.splice(0)) watcher.close();
    wake?.();
  }
  function wakeLoop() {
    if (changed) return;
    changed = true;
    wake?.();
  }
  stopSignal.addEventListener('abort', closeWatchers, { once: true });
  async function waitWake(due?: number) {
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      wake = () => {
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      if (due !== undefined) timer = setTimeout(wake, due);
    });
  }
  async function pause() {
    // File events only wake the loop; with none, still poll state when it is due, at least logPollMs apart.
    const started = Date.now();
    while (!stopSignal.aborted && watchers.length) {
      if (state !== undefined && state !== lastState) return;
      const waiting = !changed;
      if (waiting && stateRead) {
        await waitWake();
        continue;
      }
      const due = Math.max(started + logPollMs, waiting ? stateDue : 0) - Date.now();
      if (due <= 0) return;
      await waitWake(due);
    }
    if (!watchers.length && !stopSignal.aborted)
      await sleep(logPollMs, undefined, { signal: stopSignal }).catch(() => {});
  }
  if (!stopSignal.aborted)
    for (const path of [dir, join(dir, 'inbox')]) {
      try {
        watchers.push(watch(path, wakeLoop).on('error', closeWatchers));
      } catch {
        closeWatchers();
        break;
      }
    }
  try {
    while (!stopSignal.aborted) {
      const passGeneration = generation;
      changed = false;
      yield* drainEvents();
      yield* drainMessages();
      const prompts = await readPrompts();
      if (!samePrompts(prompts, queued)) {
        queued = prompts;
        yield { type: 'queued', prompts };
      }
      const status = readStatus(dir);
      const nextLive = status.state === 'running' ? readLive(dir, status) : [];
      if (JSON.stringify(nextLive) !== JSON.stringify(live)) {
        live = nextLive;
        yield { type: 'live', blocks: live };
      }
      yield* drainEvents();
      if (generation !== passGeneration) continue;
      startStateRead();
      if (state !== undefined && state !== lastState) {
        lastState = state;
        yield { type: 'state', state };
      }
      await pause();
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  } finally {
    controller.abort();
    await stateRead;
  }
}

// Importing @slopq/cli must not load extensions.
async function loadRuntime() {
  const { getRuntime } = await import('./extensions.ts');
  return getRuntime();
}

function resolveDirectory(path: string) {
  try {
    return requireDirectory(path);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return resolve(path);
    throw error;
  }
}

async function ownSession<T>(
  session: Session,
  fn: SessionOperation<T>,
  signal?: AbortSignal,
  runtime?: Awaited<ReturnType<typeof loadRuntime>>,
): Promise<T> {
  signal?.throwIfAborted();
  const failures: unknown[] = [];
  let result!: T;
  try {
    await runAsOwner(
      session,
      async () => {
        try {
          const loaded = runtime ?? (await loadRuntime());
          const { createAgentContext } = await import('./agent.ts');
          const { ctx, nextRequest } = await createAgentContext(session, loaded, signal);
          result = await fn(ctx, nextRequest);
        } catch (error) {
          failures.push(error);
        }
      },
      undefined,
      signal,
    );
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 1) {
    const message = failures
      .map((error) => (error instanceof Error ? error.message : String(error)))
      .join('; ');
    throw new AggregateError(failures, message);
  }
  if (failures.length) throw failures[0];
  return result;
}

/** Do not use ctx or nextRequest after fn settles; the session lock is released then. */
export async function withSession<T>(
  id: string,
  parentId: string | undefined,
  fn: SessionOperation<T>,
  signal?: AbortSignal,
  runtime?: Awaited<ReturnType<typeof loadRuntime>>,
): Promise<T> {
  signal?.throwIfAborted();
  return ownSession(loadSession(id, parentId), fn, signal, runtime);
}

export async function clear(id: string, parentId?: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const session = loadSession(id, parentId);
  const dir = sessionDir(session.id);
  await runAsOwner(
    session,
    async () => {
      clearSessionData(session.id);
      const emit = createEventWriter(dir);
      truncateSync(join(dir, 'messages.jsonl'));
      removeLive(dir);
      emit({ type: 'clear' });
      writeJsonAtomic(dir, 'status.json', { state: 'idle' });
    },
    undefined,
    signal,
  );
}

export function createSlopq(session?: SessionConfig | Session) {
  const parent = session && { ...session };
  function persistentParent(): Session | undefined {
    if (!parent) return;
    if (!('id' in parent) || !parent.id) throw new Error('Workers need a saved session');
    return parent;
  }

  function resolveCwd({ cwd = parent?.cwd ?? process.cwd() }: InventoryOptions) {
    return requireDirectory(cwd);
  }

  async function loadPromptImages(
    text: string,
    images: SendOptions['images'],
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (images !== undefined && !Array.isArray(images))
      throw new TypeError('Expected images as an array');
    if (!images?.length) return;
    if (typeof text !== 'string' || !text.trim()) throw new Error('Images require prompt text');
    const cwd = parent?.cwd ?? process.cwd();
    return Promise.all(images.map((image) => loadImage(image, { cwd, signal })));
  }

  return {
    async login(
      provider: string,
      interaction: AuthInteraction,
      options: LoginOptions = {},
    ): Promise<void> {
      const { registry } = await loadRuntime();
      return login(registry, provider, interaction, options);
    },
    logout,
    install: installPackages,
    uninstall: uninstallPackages,
    async models(provider?: string, options: ListModelsOptions = {}): Promise<string[]> {
      const { listModels } = await import('./models.ts');
      const { registry } = await loadRuntime();
      return listModels(registry, provider, options);
    },
    async providers(options: { signal?: AbortSignal } = {}): Promise<ProviderStatus[]> {
      const { listProviders } = await import('./models.ts');
      const { registry } = await loadRuntime();
      return listProviders(registry, options);
    },
    async new(options: SessionOptions = {}): Promise<string> {
      return (await createSession(options, persistentParent())).id;
    },
    async ls({ cwd, state, parent, after, before, signal }: ListSessionsOptions = {}): Promise<
      SessionSummary[]
    > {
      return listSessions(persistentParent()?.id, {
        cwd: cwd === undefined ? undefined : resolveDirectory(cwd),
        state,
        parent,
        after,
        before,
        signal,
      });
    },
    async search(
      text: string,
      { cwd, ...options }: ListSessionsOptions = {},
    ): Promise<SearchResult[]> {
      return searchSessions(text, persistentParent()?.id, {
        ...options,
        cwd: cwd === undefined ? undefined : resolveDirectory(cwd),
      });
    },
    /** Reads a session's metadata, enforcing the client's parent scope. */
    session: (id: string): Session => loadSession(id, persistentParent()?.id),
    agents: (options: InventoryOptions = {}): AgentInfo[] => listAgents(resolveCwd(options)),
    async prompt({ agent = 'default', cwd }: PromptOptions = {}): Promise<string> {
      const directory = resolveCwd({ cwd });
      const parsed = readAgent(agent, directory);
      const { composeSystemPrompt } = await import('./extensions.ts');
      return composeSystemPrompt(parsed.agent, parsed.systemPrompt, directory);
    },
    async send(
      id: string,
      text: string,
      { images }: SendOptions = {},
    ): Promise<string | undefined> {
      const parentId = persistentParent()?.id;
      requireDirectory(loadSession(id, parentId).cwd);
      return send(
        id,
        text,
        parentId ? { id: parentId } : undefined,
        await loadPromptImages(text, images),
      );
    },
    async wait(id: string): Promise<void> {
      return wait(id, persistentParent()?.id);
    },
    async last(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<string> {
      return last(id, persistentParent()?.id, signal);
    },
    interrupt: (id: string): void => interrupt(id, persistentParent()?.id),
    async clear(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<void> {
      return clear(id, persistentParent()?.id, signal);
    },
    /**
     * Runs `fn` while owning the session, with the same parent scope, busy check and cancellation as other
     * session operations. `ctx` and `nextRequest` are valid only while `fn` runs; the session lock is released
     * when it settles. Messages that arrive meanwhile stay queued and hand off to a runner afterward. An error
     * from `fn` reaches the caller without failing the session; if the handoff also fails, the caller receives
     * both errors.
     */
    async withSession<T>(
      id: string,
      fn: SessionOperation<T>,
      { signal }: { signal?: AbortSignal } = {},
    ): Promise<T> {
      signal?.throwIfAborted();
      return withSession(id, persistentParent()?.id, fn, signal);
    },
    async *messages(
      id: string,
      options: EventsOptions = {},
    ): AsyncGenerator<SessionMessage, void, void> {
      const dir = sessionDir(loadSession(id, persistentParent()?.id).id);
      for await (const message of readRecords<SessionMessage>(join(dir, 'messages.jsonl'), options))
        yield loadImages(message);
    },
    async *events(
      id: string,
      options: EventsOptions = {},
    ): AsyncGenerator<SessionEvent, void, void> {
      const dir = sessionDir(loadSession(id, persistentParent()?.id).id);
      yield* readRecords<SessionEvent>(join(dir, 'events.jsonl'), options);
    },
    /**
     * Replays and follows a session. See `SessionUpdate` for ordering, clear handling and end conditions.
     */
    async *watch(
      id: string,
      { signal }: { signal?: AbortSignal } = {},
    ): AsyncGenerator<SessionUpdate, void, void> {
      for await (const update of watchSession(loadSession(id, persistentParent()?.id), signal)) {
        if (signal?.aborted) return;
        yield update;
      }
    },
    async run(text: string, options: RunOptions = {}): Promise<string> {
      const { signal } = options;
      signal?.throwIfAborted();
      const images = await loadPromptImages(text, options.images, signal);
      if (!text.trim()) throw new Error('Expected prompt text or piped stdin');
      const config = await sessionConfig(options, parent);
      const { run } = await import('./agent.ts');
      return run(config, text, await loadRuntime(), signal, images);
    },
  };
}
