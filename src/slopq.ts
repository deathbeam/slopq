import { type SpawnSyncOptions, type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import {
  type AgentInfo,
  directory,
  listAgents,
  listInstructions,
  listSkills,
  type SkillInfo,
} from './context.ts';
import { clear, interrupt, last, listSessions, rm, send, wait } from './runner.ts';
import {
  createSession,
  loadSession,
  readBatches,
  records,
  type Session,
  type SessionConfig,
  type SessionEvent,
  type SessionOptions,
  type SessionState,
  type SessionSummary,
  sessionConfig,
  sessionDir,
} from './session.ts';

export interface RunOptions extends SessionOptions {
  signal?: AbortSignal;
}

export interface ContextOptions {
  cwd?: string;
}

export interface ListOptions {
  cwd?: string;
  state?: readonly SessionState[];
  parentId?: string;
}

export interface EventsOptions {
  follow?: boolean;
  signal?: AbortSignal;
}

export type ExecResult = Omit<SpawnSyncReturns<string>, 'stdout' | 'stderr'> & {
  stdout: string | null | undefined;
  stderr: string | null | undefined;
};

export type Slopq = ReturnType<typeof createSlopq>;

function checkOptions(options: unknown) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Expected options object');
  if (
    'signal' in options &&
    options.signal !== undefined &&
    !(options.signal instanceof AbortSignal)
  )
    throw new TypeError('Expected AbortSignal');
}

const sessionStates: readonly SessionState[] = ['running', 'pending', 'waiting', 'idle', 'error'];

function listDirectory(path: unknown) {
  try {
    return directory(path);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return resolve(path as string);
    throw error;
  }
}

function listFilter(options: ListOptions) {
  checkOptions(options);
  const { cwd, state, parentId } = options;
  if (state !== undefined) {
    if (!Array.isArray(state)) throw new TypeError('Expected state array');
    for (const value of state) {
      if (!sessionStates.includes(value))
        throw new Error(`Expected session state: ${sessionStates.join(', ')}`);
    }
  }
  if (parentId !== undefined && typeof parentId !== 'string')
    throw new TypeError('Expected parent ID');
  return { cwd: cwd === undefined ? undefined : listDirectory(cwd), state, parentId };
}

export function createSlopq(session?: SessionConfig | Session, onPrompt?: () => void) {
  const parent = session && { ...session };
  function persistentParent(): Session | undefined {
    if (!parent) return;
    if (!('id' in parent) || !parent.id)
      throw new Error('Delegation requires a persistent session');
    return parent;
  }

  function resolveCwd(options: ContextOptions = {}) {
    checkOptions(options);
    const requested = options.cwd === undefined ? (parent?.cwd ?? process.cwd()) : options.cwd;
    return directory(requested);
  }

  return {
    new(options: SessionOptions = {}): string {
      const owner = persistentParent();
      checkOptions(options);
      return createSession(options, owner).id;
    },
    ls: (options: ListOptions = {}): SessionSummary[] => {
      const filter = listFilter(options);
      return listSessions(persistentParent()?.id, filter);
    },
    agents: (options: ContextOptions = {}): AgentInfo[] => listAgents(resolveCwd(options)),
    skills: (options: ContextOptions = {}): SkillInfo[] => listSkills(resolveCwd(options)),
    instructions: (options: ContextOptions = {}): string[] => listInstructions(resolveCwd(options)),
    async send(id: string, text: string): Promise<string | undefined> {
      return send(id, text, { parentId: persistentParent()?.id });
    },
    async wait(id: string): Promise<void> {
      return wait(id, persistentParent()?.id);
    },
    last: (id: string): string => last(id, persistentParent()?.id),
    interrupt: (id: string): void => interrupt(id, persistentParent()?.id),
    async clear(id: string): Promise<void> {
      return clear(id, persistentParent()?.id);
    },
    async rm(id: string): Promise<void> {
      return rm(id, persistentParent()?.id);
    },
    async *events(
      id: string,
      options: EventsOptions = {},
    ): AsyncGenerator<SessionEvent, void, void> {
      const dir = sessionDir(loadSession(id, persistentParent()?.id).id);
      checkOptions(options);
      const { follow = false, signal } = options;
      if (typeof follow !== 'boolean') throw new TypeError('Expected boolean follow');
      for await (const { data } of readBatches(join(dir, 'events.jsonl'), { follow, signal })) {
        for (const event of records<SessionEvent>(data)) {
          if (signal?.aborted) return;
          yield event;
        }
      }
    },
    exec(
      id: string,
      argv: readonly string[],
      options: Omit<SpawnSyncOptions, 'encoding'> = {},
    ): ExecResult {
      const { cwd } = loadSession(id, persistentParent()?.id);
      checkOptions(options);
      if (!Array.isArray(argv) || !argv[0] || [...argv].some((arg) => typeof arg !== 'string')) {
        throw new TypeError('Expected argv with a command and string arguments');
      }
      return spawnSync(argv[0], argv.slice(1), {
        ...options,
        cwd,
        shell: false,
        encoding: 'utf8',
      });
    },
    async run(text: string, options: RunOptions = {}): Promise<string> {
      if (typeof text !== 'string' || !text.trim())
        throw new Error('Expected prompt text or piped stdin');
      checkOptions(options);
      const { signal } = options;
      signal?.throwIfAborted();
      const config = sessionConfig(options, parent);
      const { run } = await import('./agent.ts');
      return run(config, text, signal, onPrompt);
    },
  };
}
