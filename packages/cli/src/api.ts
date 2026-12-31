import { existsSync, type FSWatcher, readdirSync, rmSync, statSync, watch } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AuthInteraction, Model, Models, TranscriptContext } from '@earendil-works/pi-ai';

import { type LoginOptions, login, logout } from './auth.ts';
import { isMissing, requireDirectory, stateDir } from './config.ts';
import { loadImage } from './image.ts';
import { withDirLock } from './lock.ts';
import { createEventWriter, loadImages, logPollMs, parseRecords, readBatches } from './log.ts';
import type { ListModelsOptions, ProviderStatus } from './models.ts';
import { installPackages, uninstallPackages } from './packages.ts';
import { type AgentInfo, listAgents, readAgent } from './project.ts';
import {
  cancel,
  result,
  type ListSessionsOptions,
  listSessions,
  readLive,
  readSessionDetails,
  readSessionState,
  removeLive,
  runAsOwner,
  send,
  streamSessions,
  wait,
} from './runner.ts';
import { type SearchResult, searchSessions } from './search.ts';
import {
  clearSessionData,
  clearSessionTitle,
  createSession,
  cwdKey,
  type SetSessionOptions,
  setSession,
  type ExtensionData,
  loadSession,
  type LogType,
  type NewSessionOptions,
  parseInboxRequest,
  type Notice,
  readStatus,
  type Sender,
  type Session,
  type SessionConfig,
  type SessionDetails,
  type SessionEvent,
  type SessionMeta,
  type SessionMessage,
  type SessionListUpdate,
  type SessionOptions,
  type SessionState,
  type SessionSummary,
  type TranscriptUpdate,
  sessionConfig,
  sessionDir,
  writeFileAtomic,
  writeJsonAtomic,
} from './session.ts';

const statePollMs = 500;

export type { ExtensionData };
export type { ListSessionsOptions, SessionListUpdate };

export interface RunOptions extends SessionOptions, Pick<SendOptions, 'images'> {
  signal?: AbortSignal;
}

export interface InventoryOptions {
  cwd?: string;
}

export interface PromptOptions extends InventoryOptions {
  agent?: string;
}

export type { SearchMatch, SearchMessageMatch, SearchResult } from './search.ts';

export interface NewOptions extends NewSessionOptions {
  /**
   * Parent session ID; creates a direct worker of it and defaults `cwd` to the parent's directory.
   * A scoped client rejects a different parent.
   */
  parent?: string;
}

export interface SendOptions {
  /** Image paths relative to the session cwd when scoped, else the process cwd, or image bytes. */
  images?: (string | Uint8Array)[];
  /**
   * Send as this parent session ID and request a report; the target must be its direct worker.
   * A scoped client rejects a different parent.
   */
  parent?: string;
}

/** Options for `logs`. */
export interface LogOptions<T extends LogType = LogType> {
  /** Update types to yield; all types when omitted. */
  type?: readonly T[];
  /** Keep reading new records or updates after the current pass. */
  watch?: boolean;
  signal?: AbortSignal;
}

export type Slopq = ReturnType<typeof createSlopq>;

export interface SlopqContext {
  /** In tools and hooks, reaches only the session's direct workers, needs a saved session (its methods
   * fail in a one-off `run`), and `new` creates a worker; use the imported `slopq` to read or change the
   * session itself. In a command, reaches every session and `new` creates a top-level session unless
   * `parent` is set. */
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
   * Appends a `notice` event to the running session's event log, which a frontend shows. Returns the notice
   * `id`; pass it as `id` in a later notice to update the same block. Without an `id`, a new one is assigned.
   * Does nothing outside a runner, i.e. for one-off `run` and in `withSession`.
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

async function* readRecords<T extends LogRecord>(file: string, { watch, signal }: LogOptions) {
  for await (const { data } of readBatches(file, { watch, signal })) {
    for (const record of parseRecords<T>(data)) {
      if (signal?.aborted) return;
      yield record;
    }
  }
}

function samePrompts(left: readonly { id: string }[], right: readonly { id: string }[]) {
  return left.length === right.length && left.every((value, index) => value.id === right[index].id);
}

async function* readTranscript(
  session: Session,
  watching: boolean,
  signal?: AbortSignal,
): AsyncGenerator<TranscriptUpdate, void, void> {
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
    const read = readSessionState(
      session,
      watching ? { nonblocking: true, signal: stopSignal } : { signal: stopSignal },
    )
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

  async function* drainEvents(): AsyncGenerator<TranscriptUpdate, void, void> {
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

  async function* drainMessages(): AsyncGenerator<TranscriptUpdate, void, void> {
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
  if (watching && !stopSignal.aborted)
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
      if (!watching) await stateRead;
      if (state !== undefined && state !== lastState) {
        lastState = state;
        yield { type: 'state', state };
      }
      if (!watching) return;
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

/** Do not use ctx or nextRequest after fn settles; the session lock is released then. */
export async function withSession<T>(
  id: string,
  parentId: string | undefined,
  fn: SessionOperation<T>,
  signal?: AbortSignal,
  runtime?: Awaited<ReturnType<typeof loadRuntime>>,
): Promise<T> {
  signal?.throwIfAborted();
  const session = loadSession(id, parentId);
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

export async function clear(id: string, parentId?: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const session = loadSession(id, parentId);
  const dir = sessionDir(session.id);
  await runAsOwner(
    session,
    async () => {
      clearSessionData(session.id);
      await clearSessionTitle(session.id);
      const emit = createEventWriter(dir);
      writeFileAtomic(dir, 'messages.jsonl', '');
      removeLive(dir);
      emit({ type: 'clear' });
      writeJsonAtomic(dir, 'status.json', { state: 'idle' });
    },
    undefined,
    signal,
  );
}

export async function rm(ids: string | readonly string[], parentId?: string): Promise<void> {
  const requested = typeof ids === 'string' ? [ids] : [...ids];
  if (!requested.length) throw new Error('Expected at least one session ID');
  const pending = [...requested].sort().map((id) => loadSession(id, parentId));
  const locked: Session[] = [];
  async function lockNext(): Promise<void> {
    const session = pending.shift();
    if (!session) {
      for (const item of locked.toReversed()) {
        rmSync(join(stateDir(), 'by-cwd', cwdKey(item.cwd), item.id), {
          recursive: true,
          force: true,
        });
        if (item.parentId)
          rmSync(join(sessionDir(item.parentId), 'workers', item.id), {
            recursive: true,
            force: true,
          });
        rmSync(sessionDir(item.id), { recursive: true, force: true });
      }
      return;
    }
    if (locked.some((item) => item.id === session.id)) return lockNext();
    const dir = sessionDir(session.id);
    await withDirLock(
      dir,
      async (lock) => {
        const owner = await open(join(dir, 'lock'), 'a', 0o600);
        try {
          if (!(await lock(owner.fd, '-n')))
            throw new Error(`Cannot remove session ${session.id}: session is busy`);
          if (readdirSync(join(dir, 'inbox')).length && readStatus(dir).state === 'idle')
            throw new Error(`Cannot remove session ${session.id}: inbox has queued messages`);
          locked.push(session);
          if (existsSync(join(dir, 'workers')))
            for (const name of readdirSync(join(dir, 'workers'))) {
              if (existsSync(join(sessionDir(name), 'meta.json')))
                pending.push(loadSession(name, session.id));
            }
          await lockNext();
        } finally {
          await owner.close();
        }
      },
      { signal: AbortSignal.timeout(1000) },
    ).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'TimeoutError')
        throw new Error(`Cannot remove session ${session.id}: session is busy`);
      throw error;
    });
  }
  await lockNext();
}

export function createSlopq(session?: SessionConfig | Session) {
  const parent = session && { ...session };
  function persistentParent(): Session | undefined {
    if (!parent) return;
    if (!('id' in parent) || !parent.id) throw new Error('Workers need a saved session');
    return parent;
  }

  function resolveParent(requested?: string): Session | undefined {
    const scoped = persistentParent();
    if (requested === undefined) return scoped;
    if (scoped && requested !== scoped.id)
      throw new Error(`Client is scoped to session ${scoped.id}`);
    return scoped ?? loadSession(requested);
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

  /**
   * With `watch: true`, keeps polling and yields changed rows and removed ids. Updates carry no position,
   * so keep rows in a Map and sort by activity:
   *
   * ```ts
   * import { slopq } from '@slopq/cli';
   *
   * const rows = new Map<string, SessionSummary>();
   * let pending = false;
   * for await (const item of slopq.ls({ watch: true })) {
   *   if ('removed' in item) rows.delete(item.id);
   *   else rows.set(item.id, item);
   *   if (!pending) {
   *     pending = true;
   *     setImmediate(() => {
   *       pending = false;
   *       render([...rows.values()].sort((a, b) => b.activity - a.activity));
   *     });
   *   }
   * }
   * ```
   *
   * Use `await Array.fromAsync(slopq.ls())` for an array. The first listing failure rejects; while
   * watching, later failures are ignored and retried. Watch ends normally when `signal` aborts.
   */
  function ls(
    options?: ListSessionsOptions & { watch?: false },
  ): AsyncGenerator<SessionSummary, void, void>;
  function ls(
    options: ListSessionsOptions & { watch?: boolean },
  ): AsyncGenerator<SessionListUpdate, void, void>;
  async function* ls({
    watch = false,
    cwd,
    ...options
  }: ListSessionsOptions & { watch?: boolean } = {}) {
    const parentId = persistentParent()?.id;
    const listOptions = {
      ...options,
      cwd: cwd === undefined ? undefined : resolveDirectory(cwd),
    };
    if (!watch) {
      for (const row of await listSessions(parentId, listOptions)) yield row;
      return;
    }
    yield* streamSessions(parentId, listOptions);
  }

  return {
    ls,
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
    async new({ parent: requestedParent, ...options }: NewOptions = {}): Promise<string> {
      return (await createSession(options, resolveParent(requestedParent))).id;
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
    /** Reads a session's metadata, state and activity, enforcing the client's parent scope. */
    async get(id: string): Promise<SessionDetails> {
      return readSessionDetails(loadSession(id, persistentParent()?.id));
    },
    async agents(options: InventoryOptions = {}): Promise<AgentInfo[]> {
      const { resolveAgent } = await import('./extensions.ts');
      const runtime = await loadRuntime();
      return listAgents(resolveCwd(options)).map((agent) => resolveAgent(agent, runtime));
    },
    async prompt({ agent = 'default', cwd }: PromptOptions = {}): Promise<string> {
      const directory = resolveCwd({ cwd });
      const parsed = readAgent(agent, directory);
      const { composeSystemPrompt, resolveAgent } = await import('./extensions.ts');
      const runtime = await loadRuntime();
      return composeSystemPrompt(
        resolveAgent(parsed.agent, runtime),
        parsed.systemPrompt,
        directory,
        undefined,
        runtime,
      );
    },
    async send(
      id: string,
      text: string,
      { images, parent: requestedParent }: SendOptions = {},
    ): Promise<string | undefined> {
      const parentId = resolveParent(requestedParent)?.id;
      requireDirectory(loadSession(id, parentId).cwd);
      return send(
        id,
        text,
        parentId ? { id: parentId } : undefined,
        await loadPromptImages(text, images),
      );
    },
    async wait(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<void> {
      return wait(id, persistentParent()?.id, signal);
    },
    async result(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<string> {
      return result(id, persistentParent()?.id, signal);
    },
    cancel: (id: string): void => cancel(id, persistentParent()?.id),
    async clear(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<void> {
      return clear(id, persistentParent()?.id, signal);
    },
    async rm(ids: string | readonly string[]): Promise<void> {
      return rm(ids, persistentParent()?.id);
    },
    async set(id: string, options: SetSessionOptions = {}): Promise<void> {
      const session = loadSession(id, persistentParent()?.id);
      await setSession(session.id, options);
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
    /**
     * Replays a session, or follows it with `watch: true`. See `TranscriptUpdate` for ordering, clear
     * handling and end conditions. `type` selects update kinds; a non-watch read of only `message` reads
     * only messages.jsonl.
     */
    async *logs<T extends LogType = LogType>(
      id: string,
      { type, watch = false, signal }: LogOptions<T> = {},
    ): AsyncGenerator<Extract<TranscriptUpdate, { type: T }>, void, void> {
      const session = loadSession(id, persistentParent()?.id);
      const dir = sessionDir(session.id);
      if (type?.length === 0) return;
      if (type?.length === 1 && type[0] === 'message' && !watch) {
        for await (const message of readRecords<SessionMessage>(join(dir, 'messages.jsonl'), {
          signal,
        })) {
          yield { type: 'message', message: loadImages(message) } as Extract<
            TranscriptUpdate,
            { type: T }
          >;
        }
        return;
      }
      if (type?.length === 1 && type[0] === 'event') {
        for await (const event of readRecords<SessionEvent>(join(dir, 'events.jsonl'), {
          watch,
          signal,
        })) {
          yield { type: 'event', event } as Extract<TranscriptUpdate, { type: T }>;
        }
        return;
      }
      const wanted = type === undefined ? undefined : new Set<LogType>(type);
      for await (const update of readTranscript(session, watch, signal)) {
        if (signal?.aborted) return;
        if (wanted === undefined || wanted.has(update.type))
          yield update as Extract<TranscriptUpdate, { type: T }>;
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
