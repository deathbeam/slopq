import { type SpawnSyncOptions, type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { truncateSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { AuthInteraction } from '@earendil-works/pi-ai';

import { type LoginOptions, login, logout } from './auth.ts';
import { createCompaction, removeCompaction } from './compaction.ts';
import { readSettings, requireDirectory } from './config.ts';
import { createEventWriter, loadImages, parseRecords, readBatches } from './log.ts';
import type { ListModelsOptions, ProviderStatus } from './models.ts';
import {
  type AgentInfo,
  listAgents,
  listInstructions,
  listSkills,
  readAgentPrompt,
  type SkillInfo,
} from './project.ts';
import { readRetrySettings } from './retry.ts';
import { interrupt, last, listSessions, removeThinking, runAsOwner, send, wait } from './runner.ts';
import {
  clearProviderData,
  createSession,
  loadSession,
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

export interface RunOptions extends SessionOptions {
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

export interface EventsOptions {
  follow?: boolean;
  signal?: AbortSignal;
}

export type Slopq = ReturnType<typeof createSlopq>;

export interface SlopqContext {
  /** Use ctx.slopq in extensions. In tools and hooks, its session methods reach only this session's
   * direct workers and need a saved session.
   * The imported slopq is for standalone scripts; using it in a tool creates unrelated sessions. */
  readonly slopq: Slopq;
  readonly cwd: string;
  readonly signal: AbortSignal | undefined;
  readonly session?: SessionMeta & { id?: string };
}

// Importing slopq must not load extensions.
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

export async function clear(id: string, parentId?: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const session = loadSession(id, parentId);
  const dir = sessionDir(session.id);
  await runAsOwner(
    session,
    async () => {
      clearProviderData(session.id);
      const emit = createEventWriter(dir);
      truncateSync(join(dir, 'messages.jsonl'));
      removeCompaction(dir);
      removeThinking(dir);
      emit({ type: 'clear' });
      writeJsonAtomic(dir, 'status.json', { state: 'idle' });
    },
    undefined,
    signal,
  );
}

export async function compact(
  id: string,
  parentId?: string,
  signal?: AbortSignal,
  runtime?: Awaited<ReturnType<typeof loadRuntime>>,
): Promise<boolean> {
  signal?.throwIfAborted();
  const session = loadSession(id, parentId);
  const failures: unknown[] = [];
  let compacted = false;
  try {
    await runAsOwner(
      session,
      async () => {
        try {
          const loaded = runtime ?? (await loadRuntime());
          const { createAgent, nextRequest } = await import('./agent.ts');
          const agent = await createAgent(session, loaded, undefined, undefined, signal);
          const request = await nextRequest(agent, signal);
          compacted = await createCompaction(
            loaded.registry,
            session.id,
            sessionDir(session.id),
            readRetrySettings(readSettings()),
          ).compact(request.context, request.model, signal);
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
  return compacted;
}

export function createSlopq(session?: SessionConfig | Session) {
  const parent = session && { ...session };
  function persistentParent(): Session | undefined {
    if (!parent) return;
    if (!('id' in parent) || !parent.id)
      throw new Error('Delegation requires a persistent session');
    return parent;
  }

  function resolveCwd({ cwd = parent?.cwd ?? process.cwd() }: InventoryOptions) {
    return requireDirectory(cwd);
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
    new(options: SessionOptions = {}): string {
      return createSession(options, persistentParent()).id;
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
    skills: (options: InventoryOptions = {}): SkillInfo[] => listSkills(resolveCwd(options)),
    instructions: (options: InventoryOptions = {}): string[] =>
      listInstructions(resolveCwd(options)),
    prompt: ({ agent = 'default', cwd }: PromptOptions = {}): string =>
      readAgentPrompt(agent, resolveCwd({ cwd })).systemPrompt,
    async send(id: string, text: string): Promise<string | undefined> {
      return send(id, text, persistentParent()?.id);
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
    async compact(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<boolean> {
      return compact(id, persistentParent()?.id, signal);
    },
    async *messages(
      id: string,
      { signal }: { signal?: AbortSignal } = {},
    ): AsyncGenerator<SessionMessage, void, void> {
      const dir = sessionDir(loadSession(id, persistentParent()?.id).id);
      for await (const { data } of readBatches(join(dir, 'messages.jsonl'), { signal })) {
        for (const message of parseRecords<SessionMessage>(data)) {
          if (signal?.aborted) return;
          yield loadImages(message);
        }
      }
    },
    async *events(
      id: string,
      options: EventsOptions = {},
    ): AsyncGenerator<SessionEvent, void, void> {
      const dir = sessionDir(loadSession(id, persistentParent()?.id).id);
      const { follow, signal } = options;
      for await (const { data } of readBatches(join(dir, 'events.jsonl'), { follow, signal })) {
        for (const event of parseRecords<SessionEvent>(data)) {
          if (signal?.aborted) return;
          yield event;
        }
      }
    },
    exec(
      id: string,
      argv: readonly string[],
      options: Omit<SpawnSyncOptions, 'encoding'> = {},
    ): SpawnSyncReturns<string | null | undefined> {
      const { cwd } = loadSession(id, persistentParent()?.id);
      return spawnSync(argv[0], argv.slice(1), {
        ...options,
        cwd,
        shell: false,
        encoding: 'utf8',
      });
    },
    async run(text: string, options: RunOptions = {}): Promise<string> {
      if (!text.trim()) throw new Error('Expected prompt text or piped stdin');
      const { signal } = options;
      signal?.throwIfAborted();
      const config = sessionConfig(options, parent);
      const { run } = await import('./agent.ts');
      return run(config, text, await loadRuntime(), signal);
    },
  };
}
