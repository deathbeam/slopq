import { truncateSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AuthInteraction, Model, Models, TranscriptContext } from '@earendil-works/pi-ai';

import { type LoginOptions, login, logout } from './auth.ts';
import { requireDirectory } from './config.ts';
import { loadImage } from './image.ts';
import { createEventWriter, loadImages, parseRecords, readBatches } from './log.ts';
import type { ListModelsOptions, ProviderStatus } from './models.ts';
import { installPackages, uninstallPackages } from './packages.ts';
import { type AgentInfo, listAgents, readAgent } from './project.ts';
import { interrupt, last, listSessions, removeThinking, runAsOwner, send, wait } from './runner.ts';
import {
  clearExtensionData,
  createSession,
  type ExtensionData,
  loadSession,
  type Notice,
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

export interface SendOptions {
  /** Image paths relative to the session cwd when scoped, else the process cwd, or image bytes. */
  images?: (string | Uint8Array)[];
}

export interface EventsOptions {
  follow?: boolean;
  signal?: AbortSignal;
}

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
   * Appends a `notice` event to the running session's event log, which attach shows and `slopq events`
   * prints. Does nothing outside a runner, i.e. for one-off `run` and in `withSession`.
   */
  notify(notice: Notice): void;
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
      clearExtensionData(session.id);
      const emit = createEventWriter(dir);
      truncateSync(join(dir, 'messages.jsonl'));
      removeThinking(dir);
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
      return send(id, text, parentId, await loadPromptImages(text, images));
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
