import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  AssistantMessage,
  CacheRetention,
  ImageContent,
  JsonObject,
  StopReason,
  TextContent,
  ToolResultMessage,
  Usage,
  UserMessage,
} from '@earendil-works/pi-ai';

import { readAgent } from './agents.ts';
import { isMissing, parseModel, readModelsSetting, requireDirectory, stateDir } from './config.ts';
import { withDirLock } from './lock.ts';

const memory = new Map<string | undefined, Map<string, unknown>>();
const dataKey = /^[\w-]+$/;
const dataDir = 'extension-data';

export const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface SessionOptions {
  agent?: string;
  model?: string;
  cwd?: string;
}

export interface NewSessionOptions extends SessionOptions {
  title?: string;
}

export interface SetSessionOptions {
  title?: string;
  model?: string;
  agent?: string;
  cwd?: string;
}

export interface SessionConfig {
  agent: string;
  model: string;
  cacheRetention?: CacheRetention;
  tools: string[];
  systemPrompt: string;
  cwd: string;
}

export type SessionSnapshot = Pick<SessionConfig, 'agent' | 'tools' | 'cwd'>;

export interface SessionMeta extends SessionConfig {
  parentId?: string;
  title?: string;
  settled?: number;
}

/** Saved per session and shared by all extensions, so start each key with your extension's name. */
export interface ExtensionData {
  /** Missing or malformed JSON returns undefined. */
  get<T = unknown>(key: string): T | undefined;
  /** Atomic per key; a read followed by a set is not. */
  set(key: string, value: unknown): void;
}

export interface Session extends SessionMeta {
  id: string;
}

/** `owesReport` is set while a worker still owes its parent a report. */
export type SessionStatus = (
  | { state: 'idle' }
  | { state: 'running'; runId: string; pid: number }
  | { state: 'error'; message?: string }
) & { owesReport?: true };

export const sessionStates = ['running', 'pending', 'waiting', 'idle', 'error', 'killed'] as const;

export type SessionState = (typeof sessionStates)[number];

export interface SessionSummary {
  id: string;
  parentId?: string;
  agent: string;
  model: string;
  cwd: string;
  activity: number;
  state: SessionState;
  prompt: string;
  title?: string;
  active: boolean;
}

export interface SessionDetails extends Session {
  activity: number;
  state: SessionState;
  prompt: string;
  /** Current status error message when `state` is `error`. */
  error?: string;
}

export interface RemovedSession {
  id: string;
  removed: true;
}

/** One item from `slopq.ls({ watch: true })`: a full session row or a removed id. */
export type SessionListUpdate = SessionSummary | RemovedSession;

/** A message sender: without `reason` it is the parent session; with `reason` it is a worker report. */
export interface Sender {
  id: string;
  reason?: string;
}

export interface InboxRequest {
  text: string;
  sender?: Sender;
  images?: ImageContent[];
}

export interface RequestMessage extends UserMessage {
  requestId: string;
  sender?: Sender;
  meta?: SessionSnapshot;
  content: [TextContent, ...(TextContent | ImageContent)[]];
}

/** An assistant message saved in messages.jsonl. `id` and `timing` are optional; old logs omit them. */
export type StoredAssistantMessage = AssistantMessage & { id?: string; timing?: ResponseTiming };

/** A message saved in messages.jsonl. Old logs omit the optional fields added later. */
export type SessionMessage =
  | (UserMessage & { requestId?: string; sender?: Sender; meta?: SessionSnapshot })
  | StoredAssistantMessage
  | ToolResultMessage;

/** Timing of one successful model response. Absent for failed responses and responses with no output. */
export interface ResponseTiming {
  /** Milliseconds from request dispatch to first output, excluding retries and backoff. */
  firstTokenMs: number;
  /** Milliseconds from first output to stream end, or request to stream end for hidden reasoning.
   * Omitted when the rate is unknown or above 3000 tok/s, so bursts count in neither tokens nor time. */
  generationMs?: number;
}

/** Answer of a one-off `run` or a session run. */
export interface RunResult {
  text: string;
  stopReason: StopReason;
  /** Answer model as `provider/model`. */
  model: string;
  /** Sums token counts and costs of the run's saved model calls; omits the optional breakdown fields of `Usage`.
   * Missing when the last completed run cannot be determined or any of its `assistant_end` events has no usage. */
  usage?: Usage;
}

/** Answer of the latest run of a session, which must have ended successfully. */
export interface SessionResult extends RunResult {
  id: string;
}

/** A notice block. A later notice with the same `id` updates the block, and a block still running is shown as
 * failed once an error, cancel, clear or new run is logged. Old logs have no `id`, so each notice stands alone. */
export interface Notice {
  id?: string;
  title: string;
  text: string;
  state: 'running' | 'done' | 'failed';
}

/** Start and end events pair with live and saved blocks by content block id; execution events and tool results use the tool call id. */
export type EventInput =
  | { type: 'user'; requestId: string }
  | { type: 'thinking_start'; id: string }
  | { type: 'thinking_end'; id: string }
  | { type: 'text_start'; id: string }
  | { type: 'toolcall_start'; id: string; toolCallId: string; toolName: string }
  | {
      type: 'assistant_end';
      stopReason: StopReason;
      usage?: Usage;
      contextWindow?: number;
      /** Copy of the saved message's timing, which is the source of truth. Kept on the event because replay yields events before messages, so only the event log places a response in its run_start turn. */
      timing?: ResponseTiming;
    }
  | { type: 'tool_execution_start'; toolName: string; toolCallId: string }
  | {
      type: 'tool_execution_end';
      toolName: string;
      toolCallId: string;
      isError: boolean;
      error?: string;
    }
  | { type: 'run_start'; runId: string }
  | { type: 'run_end'; runId: string; stopReason?: StopReason }
  | { type: 'cancel'; runId: string }
  | { type: 'error'; message?: string; runId?: string }
  | ({ type: 'notice' } & Notice)
  | { type: 'clear' };

/** An event saved in events.jsonl. `time` is Unix time in milliseconds when it was written; old logs omit it. */
export type SessionEvent = { seq: number; time?: number } & EventInput;

export const logTypes = ['message', 'event', 'state', 'queued', 'live'] as const;

export type LogType = (typeof logTypes)[number];

/** A live block keyed by content block id: text or thinking text, or a partial tool call with its name and arguments. */
export type LiveBlock =
  | { id: string; text: string }
  | { id: string; name: string; arguments: JsonObject };

/** `state`, `queued` and `live` are yielded only when they change. */
export type TranscriptUpdate =
  /** In log file order; events that explain a message come before it. */
  | { type: 'event'; event: SessionEvent }
  /**
   * In log file order, after its events; no message from before a `clear` follows it. Stored images are
   * inline, and a missing image becomes a text block.
   */
  | { type: 'message'; message: SessionMessage }
  /** Arrives only after the events and messages read before it. */
  | { type: 'state'; state: SessionState }
  /** The full list in inbox order; `id` is the one `send` returned. */
  | { type: 'queued'; prompts: { id: string; text: string; sender?: Sender }[] }
  /**
   * The unfinished answer's blocks; empty when nothing is being written; ids match the start events and
   * saved message.
   */
  | { type: 'live'; blocks: LiveBlock[] };

function parseSession(data: string, id: string, parentId?: string): Session {
  const meta: SessionMeta = JSON.parse(data);
  if (parentId && meta.parentId !== parentId)
    throw new Error(`Not a worker of this session: ${id}`);
  return { ...meta, id };
}

function sessionError(error: unknown, id: string): never {
  if (isMissing(error)) throw unknownSession(id);
  throw error;
}

async function validateModel(reference: string) {
  const { model } = parseModel(reference);
  const { getRuntime } = await import('./extensions.ts');
  const { loadCachedModels } = await import('./models.ts');
  const runtime = await getRuntime();
  if (runtime.errors[0]) throw runtime.errors[0];
  const slash = model.indexOf('/');
  const provider = model.slice(0, slash);
  if (!runtime.registry.getProvider(provider)) throw new Error(`Unknown model: ${reference}`);
  await loadCachedModels(runtime.registry);
  if (!runtime.registry.getModel(provider, model.slice(slash + 1)))
    throw new Error(`Unknown model: ${reference}`);
}

function normalizeTitle(title: unknown) {
  if (typeof title !== 'string') throw new TypeError('Expected title text');
  const text = title.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('Title must not be blank');
  return text;
}

function cwdLink(id: string, cwd: string) {
  return join(stateDir(), 'by-cwd', cwdKey(cwd), id);
}

function linkCwd(id: string, cwd: string) {
  mkdirSync(join(stateDir(), 'by-cwd', cwdKey(cwd)), { recursive: true, mode: 0o700 });
  try {
    symlinkSync(`../../sessions/${id}`, cwdLink(id, cwd));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
}

function createSessionDir(id: string, config: SessionMeta, files: (tmp: string) => void): Session {
  linkCwd(id, config.cwd);
  const tmp = join(sessionsDir(), `.${id}`);
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  writeFileSync(join(tmp, 'meta.json'), JSON.stringify(config), { mode: 0o600 });
  mkdirSync(join(tmp, 'inbox'), { mode: 0o700 });
  files(tmp);
  writeJsonAtomic(tmp, 'status.json', { state: 'idle' });
  renameSync(tmp, sessionDir(id));
  return { ...config, id };
}

export async function updateSessionMeta(id: string, update: (meta: SessionMeta) => void) {
  const dir = sessionDir(id);
  try {
    // Use the directory gate, not the runner's owner lock, so a running session stays editable.
    await withDirLock(dir, async () => {
      const meta: SessionMeta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
      const oldLink = cwdLink(id, meta.cwd);
      update(meta);
      const newLink = cwdLink(id, meta.cwd);
      // Link the new cwd before the meta write, so a crash cannot leave the session unlisted.
      if (oldLink !== newLink) linkCwd(id, meta.cwd);
      writeJsonAtomic(dir, 'meta.json', meta);
      if (oldLink !== newLink) rmSync(oldLink, { recursive: true, force: true });
    });
  } catch (error) {
    sessionError(error, id);
  }
}

/** Sort sessions as `ls` does: parent filter first, activity descending, then id. */
export function compareSessions(parent?: string) {
  return (a: SessionSummary, b: SessionSummary) =>
    Number(b.id === parent) - Number(a.id === parent) ||
    b.activity - a.activity ||
    a.id.localeCompare(b.id);
}

export function parseInboxRequest(value: unknown): InboxRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Invalid inbox request');
  const request = value as {
    text?: unknown;
    sender?: unknown;
    images?: unknown;
  };
  if (typeof request.text !== 'string') throw new TypeError('Expected prompt text');
  let sender: Sender | undefined;
  if (request.sender !== undefined) {
    const candidate = request.sender as { id?: unknown; reason?: unknown };
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      typeof candidate.id !== 'string' ||
      !candidate.id ||
      (candidate.reason !== undefined && typeof candidate.reason !== 'string')
    )
      throw new TypeError('Invalid sender');
    sender = candidate as Sender;
  }
  return {
    text: request.text,
    sender,
    images: request.images as ImageContent[] | undefined,
  };
}

export function reportLabel(sender: Sender) {
  return `[worker ${sender.id} ${sender.reason}]`;
}

export function sumUsage(usages: Iterable<Usage>): Usage {
  const total: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  for (const usage of usages) {
    total.input += usage.input;
    total.output += usage.output;
    total.cacheRead += usage.cacheRead;
    total.cacheWrite += usage.cacheWrite;
    total.totalTokens += usage.totalTokens;
    total.cost.input += usage.cost.input;
    total.cost.output += usage.cost.output;
    total.cost.cacheRead += usage.cost.cacheRead;
    total.cost.cacheWrite += usage.cost.cacheWrite;
    total.cost.total += usage.cost.total;
  }
  return total;
}

export function unknownSession(id: string) {
  return Object.assign(new Error(`Unknown session: ${id}`), { code: 'ENOENT' });
}

export async function sessionConfig(
  options: SessionOptions = {},
  parent?: SessionConfig,
  parentId?: string,
  runtime?: Awaited<ReturnType<typeof import('./extensions.ts').loadRuntime>>,
): Promise<SessionConfig> {
  const { cwd: requestedCwd = parent?.cwd ?? '.', agent = 'default' } = options;
  const cwd = requireDirectory(requestedCwd);
  const parsed = readAgent(agent, cwd);
  const { model: agentModel, cacheRetention, systemPrompt } = parsed;
  const models = readModelsSetting();
  const reference = options.model ?? models[agent] ?? agentModel ?? parent?.model ?? models.default;
  if (reference === undefined)
    throw new Error('Select a model with --model provider/model or configure the models setting');
  parseModel(reference);
  const { composeSystemPrompt, getRuntime, resolveAgent } = await import('./extensions.ts');
  runtime ??= await getRuntime();
  const resolved = resolveAgent(parsed.agent, runtime);
  return {
    agent,
    model: reference,
    ...(cacheRetention === undefined ? {} : { cacheRetention }),
    tools: [...resolved.tools],
    systemPrompt: await composeSystemPrompt(resolved, systemPrompt, cwd, runtime, parentId),
    cwd,
  };
}

export function cwdKey(cwd: string) {
  return encodeURIComponent(cwd.replaceAll('/', '-')).slice(0, 200);
}

export function sameSnapshot(a: SessionSnapshot, b: SessionSnapshot) {
  const tools = new Set(b.tools);
  return (
    a.agent === b.agent &&
    a.cwd === b.cwd &&
    a.tools.length === b.tools.length &&
    a.tools.every((tool) => tools.has(tool))
  );
}

export function sessionsDir() {
  return join(stateDir(), 'sessions');
}

export function sessionDir(id: string) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Invalid session ID');
  return join(sessionsDir(), id);
}

export function writeFileAtomic(dir: string, name: string, data: string | Uint8Array) {
  const tmp = join(dir, `.${randomUUID()}`);
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, join(dir, name));
}

export function writeJsonAtomic(dir: string, name: string, value: unknown) {
  const data = JSON.stringify(value);
  if (data === undefined) throw new Error('Expected a JSON value');
  writeFileAtomic(dir, name, data);
}

export async function setSession(id: string, options: SetSessionOptions = {}) {
  if (
    options.title === undefined &&
    options.model === undefined &&
    options.agent === undefined &&
    options.cwd === undefined
  )
    throw new Error(
      'Nothing to set; available: --title <title>, --model <provider/model[:thinking]>, --agent <name>, --cwd <path>',
    );
  const title = options.title === undefined ? undefined : normalizeTitle(options.title);
  if (options.model !== undefined) await validateModel(options.model);
  let pending: { existing: Session; config: SessionConfig } | undefined;
  if (options.agent !== undefined || options.cwd !== undefined) {
    const existing = loadSession(id);
    pending = {
      existing,
      config: await sessionConfig(
        {
          agent: options.agent ?? existing.agent,
          model: options.model ?? existing.model,
          cwd: options.cwd ?? existing.cwd,
        },
        existing,
        existing.parentId,
      ),
    };
  }
  await updateSessionMeta(id, (meta) => {
    if (pending && (meta.agent !== pending.existing.agent || meta.cwd !== pending.existing.cwd))
      throw new Error('Session changed meanwhile; run set again');
    if (title !== undefined) meta.title = title;
    if (options.model !== undefined) meta.model = options.model;
    if (pending) {
      meta.agent = pending.config.agent;
      meta.tools = pending.config.tools;
      meta.systemPrompt = pending.config.systemPrompt;
      meta.cwd = pending.config.cwd;
      if (pending.config.cacheRetention === undefined) delete meta.cacheRetention;
      else meta.cacheRetention = pending.config.cacheRetention;
    }
  });
}

/** Values without a saved session directory stay in memory; `clear` removes them. */
export function sessionData(sessionId?: string): ExtensionData {
  const saved =
    sessionId !== undefined && idPattern.test(sessionId) ? sessionDir(sessionId) : undefined;
  const directory = saved !== undefined && existsSync(saved) ? join(saved, dataDir) : undefined;
  return {
    get<T = unknown>(key: string): T | undefined {
      if (typeof key !== 'string' || !dataKey.test(key))
        throw new Error('Invalid extension data key');
      if (!directory) return memory.get(sessionId)?.get(key) as T | undefined;
      try {
        return JSON.parse(readFileSync(join(directory, `${key}.json`), 'utf8')) as T;
      } catch (error) {
        if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
        return undefined;
      }
    },
    set(key: string, value: unknown): void {
      if (typeof key !== 'string' || !dataKey.test(key))
        throw new Error('Invalid extension data key');
      const data = JSON.stringify(value);
      if (data === undefined) throw new Error('Expected a JSON value');
      if (!directory) {
        let values = memory.get(sessionId);
        if (!values) {
          values = new Map();
          memory.set(sessionId, values);
        }
        values.set(key, JSON.parse(data));
        return;
      }
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeJsonAtomic(directory, `${key}.json`, value);
    },
  };
}

export function clearSessionData(sessionId: string) {
  memory.delete(sessionId);
  rmSync(join(sessionDir(sessionId), dataDir), { recursive: true, force: true });
}

export async function createSession(
  options?: NewSessionOptions,
  parent?: Session,
  runtime?: Awaited<ReturnType<typeof import('./extensions.ts').loadRuntime>>,
): Promise<Session> {
  const title = options?.title === undefined ? undefined : normalizeTitle(options.title);
  const config: SessionMeta = await sessionConfig(options, parent, parent?.id, runtime);
  if (parent) config.parentId = parent.id;
  if (title !== undefined) config.title = title;
  const id = randomUUID();
  if (parent) {
    const workers = join(sessionDir(parent.id), 'workers');
    try {
      mkdirSync(workers, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    symlinkSync(`../../${id}`, join(workers, id));
  }
  return createSessionDir(id, config, (tmp) => {
    writeFileSync(join(tmp, 'messages.jsonl'), '', { mode: 0o600 });
    writeFileSync(join(tmp, 'events.jsonl'), '', { mode: 0o600 });
  });
}

/** Copies config and history into a new top-level session; the caller must hold the source owner lock. */
export function cloneSession(source: Session): Session {
  const { id: sourceId, parentId: _, settled: _settled, ...config } = source;
  const sourceDir = sessionDir(sourceId);
  return createSessionDir(randomUUID(), config, (tmp) => {
    copyFileSync(join(sourceDir, 'messages.jsonl'), join(tmp, 'messages.jsonl'));
    copyFileSync(join(sourceDir, 'events.jsonl'), join(tmp, 'events.jsonl'));
    const data = join(sourceDir, dataDir);
    if (existsSync(data)) cpSync(data, join(tmp, dataDir), { recursive: true });
  });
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
        rmSync(cwdLink(item.id, item.cwd), { recursive: true, force: true });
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
          const current = loadSession(session.id);
          locked.push(current);
          if (existsSync(join(dir, 'workers')))
            for (const name of readdirSync(join(dir, 'workers'))) {
              if (existsSync(join(sessionDir(name), 'meta.json')))
                pending.push(loadSession(name, current.id));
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

export function loadSession(id: string, parentId?: string): Session {
  try {
    return parseSession(readFileSync(join(sessionDir(id), 'meta.json'), 'utf8'), id, parentId);
  } catch (error) {
    sessionError(error, id);
  }
}

export async function readSession(
  id: string,
  parentId?: string,
  signal?: AbortSignal,
): Promise<Session> {
  try {
    const data = await readFile(join(sessionDir(id), 'meta.json'), { encoding: 'utf8', signal });
    return parseSession(data, id, parentId);
  } catch (error) {
    sessionError(error, id);
  }
}

export function readStatus(dir: string): SessionStatus {
  return JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
}
