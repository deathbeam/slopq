import { join, resolve } from 'node:path';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AuthInteraction, Model, Models, TranscriptContext } from '@earendil-works/pi-ai';

import { type AgentInfo, listAgents, readAgent } from './agents.ts';
import { type LoginOptions, login, logout } from './auth.ts';
import { requireDirectory } from './config.ts';
import { loadImage, loadImages } from './image.ts';
import { createEventWriter, parseRecords, readBatches } from './log.ts';
import type { ListModelsOptions, ProviderStatus } from './models.ts';
import { installPackages, uninstallPackages } from './packages.ts';
import {
  cancel,
  fork,
  result,
  type ListSessionsOptions,
  listSessions,
  readSessionDetails,
  readTranscript,
  removeLive,
  runAsOwner,
  send,
  settle,
  streamSessions,
  wait,
} from './runner.ts';
import { type SearchResult, searchSessions } from './search.ts';
import {
  clearSessionData,
  createSession,
  type SetSessionOptions,
  setSession,
  type ExtensionData,
  loadSession,
  type LogType,
  type NewSessionOptions,
  type Notice,
  rm,
  type Session,
  type SessionConfig,
  type RunResult,
  type SessionDetails,
  type SessionEvent,
  type SessionMeta,
  type SessionMessage,
  type SessionListUpdate,
  type SessionOptions,
  type SessionResult,
  type SessionSummary,
  type TranscriptUpdate,
  sessionConfig,
  sessionDir,
  updateSessionMeta,
  writeFileAtomic,
  writeJsonAtomic,
} from './session.ts';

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
  /** Parent session ID; creates a direct worker of it and defaults `cwd` to the parent's directory. */
  parent?: string;
}

export interface SendOptions {
  /** Image paths relative to the session cwd when scoped, else the process cwd, or image bytes. */
  images?: (string | Uint8Array)[];
  /** Send as this parent session ID and request a report; the target must be its direct worker. */
  parent?: string;
}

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
   * fail in a one-off `run`), and `new` creates a worker; use the imported `slopq` for the session itself.
   * In a command, reaches every session and `new` creates a top-level session unless `parent` is set. */
  readonly slopq: Slopq;
  readonly cwd: string;
  readonly signal: AbortSignal | undefined;
  readonly session?: SessionMeta & { id?: string };
}

export interface ExtensionContext extends SlopqContext {
  readonly session: SessionMeta & { id?: string };
  readonly registry: Models;
  readonly messages: readonly AgentMessage[];
  readonly data: ExtensionData;
  /**
   * Appends a `notice` event for a frontend and returns its `id`, assigning one when omitted; pass it as
   * `id` later to update the block. Does nothing outside a runner, i.e. for one-off `run` and in
   * `withSession`.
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
      await updateSessionMeta(session.id, (meta) => {
        delete meta.title;
      });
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
   * With `watch: true`, yields new or changed rows and removed ids; updates carry no position, so keep
   * rows in a Map and sort by activity. The first listing failure rejects; later failures are ignored and
   * retried. Watch ends normally when `signal` aborts.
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
    async fork(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<string> {
      return fork(id, persistentParent()?.id, signal);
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
    async result(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<SessionResult> {
      return result(id, persistentParent()?.id, signal);
    },
    cancel: (id: string): void => cancel(id, persistentParent()?.id),
    async settle(ids: string | readonly string[]): Promise<void> {
      return settle(ids, persistentParent()?.id);
    },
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
     * Runs `fn` while owning the session, with the same parent scope, busy check and cancellation as
     * other session operations. Messages that arrive meanwhile stay queued and hand off to a runner
     * afterward; if the handoff also fails, the caller receives both errors.
     */
    async withSession<T>(
      id: string,
      fn: SessionOperation<T>,
      { signal }: { signal?: AbortSignal } = {},
    ): Promise<T> {
      return withSession(id, persistentParent()?.id, fn, signal);
    },
    /**
     * Without `watch`, yields one pass that ends with `state`. With `watch: true`, continues until
     * `signal` aborts or the session is deleted.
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
    async run(text: string, options: RunOptions = {}): Promise<RunResult> {
      const { signal } = options;
      const images = await loadPromptImages(text, options.images, signal);
      if (!text.trim()) throw new Error('Expected prompt text or piped stdin');
      const config = await sessionConfig(options, parent);
      const { run } = await import('./agent.ts');
      return run(config, text, await loadRuntime(), signal, images);
    },
  };
}
