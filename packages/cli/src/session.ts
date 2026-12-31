import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  AssistantMessage,
  CacheRetention,
  ImageContent,
  StopReason,
  TextContent,
  ToolResultMessage,
  Usage,
  UserMessage,
} from '@earendil-works/pi-ai';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';

import { isMissing, requireDirectory, stateDir } from './config.ts';
import { withDirLock } from './lock.ts';
import { readAgent } from './project.ts';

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

export interface EditSessionOptions {
  title?: string;
  model?: string;
  agent?: string;
}

export interface SessionConfig {
  agent: string;
  model: string;
  cacheRetention?: CacheRetention;
  tools: string[];
  systemPrompt: string;
  cwd: string;
}

export interface SessionMeta extends SessionConfig {
  parentId?: string;
  title?: string;
}

/**
 * Per-session JSON store, exposed as `ctx.data`. Keys match `^[\w-]+$` and share one namespace across
 * extensions, so use the extension name as the key: the file name without its suffix in a package's
 * `extensions/` directory. `set` is atomic per key, but get-then-set is not, so code outside the session's
 * owner can overwrite a concurrent write. Missing data and malformed JSON count as missing.
 */
export interface ExtensionData {
  get<T = unknown>(key: string): T | undefined;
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
}

/** A session that left the list from `slopq.ls({ watch: true })`. */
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
  content: [TextContent, ...(TextContent | ImageContent)[]];
}

/** An assistant message saved in messages.jsonl. `id` is shared with its events; old logs omit it. */
export type StoredAssistantMessage = AssistantMessage & { id?: string };

/** A message saved in messages.jsonl. Old logs omit the optional fields added later. */
export type SessionMessage =
  | (UserMessage & { requestId?: string; sender?: Sender })
  | StoredAssistantMessage
  | ToolResultMessage;

/** A notice block. A later notice with the same `id` updates the block, and a block still running is shown as
 * failed once an error, interrupt, clear or new run is logged. Old logs have no `id`, so each notice stands alone. */
export interface Notice {
  id?: string;
  title: string;
  text: string;
  state: 'running' | 'done' | 'failed';
}

/** Block event ids pair start, end and live blocks. `text_delta` is only in old logs, with `messageId` only on its first event. */
export type EventInput =
  | { type: 'user'; requestId: string }
  | { type: 'thinking_start'; id: string }
  | { type: 'thinking_end'; id: string }
  | { type: 'text_start'; id: string }
  | { type: 'text_delta'; delta: string; messageId?: string }
  | { type: 'assistant_end'; stopReason: StopReason; usage?: Usage; contextWindow?: number }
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
  | { type: 'interrupt'; runId: string }
  | { type: 'error'; message?: string; runId?: string }
  | ({ type: 'notice' } & Notice)
  | { type: 'clear' };

/** An event saved in events.jsonl. `time` is Unix time in milliseconds when it was written; old logs omit it. */
export type SessionEvent = { seq: number; time?: number } & EventInput;

/**
 * One update from `slopq.transcript`, which replays the session log from the start. With `watch: true` it
 * follows the session live; without it, it yields one complete pass and ends.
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
 *   returns), raw `text` and optional `sender`; `live` is the non-empty thinking and text blocks
 *   `{ id, text }` of the assistant message being written, empty when idle. Block ids match
 *   `thinking_start`, `text_start` and the saved message.
 * - Without `watch`, it yields one complete pass over messages and events, then queued prompts and live
 *   text when present, then the state exactly once, and ends. With `watch: true`, it keeps going and ends
 *   normally when the session is deleted, when a watched session file (event log, message log, inbox or
 *   status) is missing (`ENOENT`), or when `signal` aborts, matching `events({ watch: true })`. It rejects
 *   for an unknown session or one outside the client's parent scope. Breaking out of the loop closes its
 *   file watchers and cancels its reads and timers. A caller iterating by hand must cancel a pending
 *   `next()` with `signal`; `return()` cannot settle it while it waits (normal async generator behavior),
 *   and `for await` does not wait that way.
 */
export type TranscriptUpdate =
  | { type: 'event'; event: SessionEvent }
  | { type: 'message'; message: SessionMessage }
  | { type: 'state'; state: SessionState }
  | { type: 'queued'; prompts: { id: string; text: string; sender?: Sender }[] }
  | { type: 'live'; blocks: { id: string; text: string }[] };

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

async function updateSessionMeta(id: string, update: (meta: SessionMeta) => void) {
  const dir = sessionDir(id);
  try {
    // Use the directory gate, not the runner's owner lock, so a running session stays editable.
    await withDirLock(dir, async () => {
      const meta: SessionMeta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
      update(meta);
      writeJsonAtomic(dir, 'meta.json', meta);
    });
  } catch (error) {
    sessionError(error, id);
  }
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

export function modelText(text: string, sender?: Sender) {
  if (sender?.reason === undefined) return text;
  const prefix = reportLabel(sender);
  return text ? `${prefix} ${text}` : prefix;
}

/** Pairs the start, end and live blocks of one assistant content block with its saved block. */
export function blockId(messageId: string, contentIndex: number) {
  return `${messageId}:${contentIndex}`;
}

export function unknownSession(id: string) {
  return Object.assign(new Error(`Unknown session: ${id}`), { code: 'ENOENT' });
}

export function parseModel(value: unknown) {
  if (typeof value !== 'string')
    throw new Error(`Invalid model ${JSON.stringify(value)}, expected provider/model`);
  const slash = value.indexOf('/');
  const colon = value.lastIndexOf(':');
  const candidate = value.slice(colon + 1);
  const level = MODEL_THINKING_LEVELS.find((level) => level === candidate);
  const hasThinking = colon > slash && level !== undefined;
  const model = hasThinking ? value.slice(0, colon) : value;
  if (!/^[\w.-]+\/[^\s/][^\s]*$/.test(model)) {
    throw new Error(`Invalid model ${JSON.stringify(value)}, expected provider/model`);
  }
  return { model, thinking: hasThinking ? level : undefined };
}

export async function sessionConfig(
  options: SessionOptions = {},
  parent?: SessionConfig,
  parentId?: string,
  runtime?: Awaited<ReturnType<typeof import('./extensions.ts').createRuntime>>,
): Promise<SessionConfig> {
  const { cwd: requestedCwd = parent?.cwd ?? '.', agent = 'default' } = options;
  const cwd = requireDirectory(requestedCwd);
  const parsed = readAgent(agent, cwd);
  const { model: agentModel, cacheRetention, systemPrompt } = parsed;
  const reference = options.model === undefined ? agentModel : options.model;
  const model = reference === undefined ? parent?.model : reference;
  if (model === undefined)
    throw new Error('Select a model with --model provider/model or configure the agent');
  parseModel(model);
  const { composeSystemPrompt, getRuntime } = await import('./extensions.ts');
  runtime ??= await getRuntime();
  const tools = [...parsed.agent.tools];
  return {
    agent,
    model,
    ...(cacheRetention === undefined ? {} : { cacheRetention }),
    tools,
    systemPrompt: await composeSystemPrompt(parsed.agent, systemPrompt, cwd, parentId, runtime),
    cwd,
  };
}

export function cwdKey(cwd: string) {
  return encodeURIComponent(cwd.replaceAll('/', '-')).slice(0, 200);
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

export function normalizeTitle(title: unknown) {
  if (typeof title !== 'string') throw new TypeError('Expected title text');
  const text = title.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('Title must not be blank');
  return text;
}

export async function editSession(id: string, options: EditSessionOptions = {}) {
  if (options.title === undefined && options.model === undefined && options.agent === undefined)
    throw new Error(
      'No edit options given; available: --title <title>, --model <provider/model[:thinking]>, --agent <name>',
    );
  const title = options.title === undefined ? undefined : normalizeTitle(options.title);
  if (options.model !== undefined) await validateModel(options.model);
  let config: SessionConfig | undefined;
  if (options.agent !== undefined) {
    const existing = loadSession(id);
    config = await sessionConfig(
      { agent: options.agent, model: options.model ?? existing.model },
      existing,
      existing.parentId,
    );
  }
  await updateSessionMeta(id, (meta) => {
    if (title !== undefined) meta.title = title;
    if (options.model !== undefined) meta.model = options.model;
    if (config !== undefined) {
      meta.agent = config.agent;
      meta.tools = config.tools;
      meta.systemPrompt = config.systemPrompt;
      if (config.cacheRetention === undefined) delete meta.cacheRetention;
      else meta.cacheRetention = config.cacheRetention;
    }
  });
}

export async function clearSessionTitle(id: string) {
  await updateSessionMeta(id, (meta) => {
    delete meta.title;
  });
}

/**
 * Returns the JSON store for a session ID. A saved session keeps one file per key under
 * `<session>/extension-data/<key>.json`, written atomically. One-off runs, non-UUID IDs and IDs without a
 * saved session directory keep values in process memory per ID and never touch disk. `clear` removes the store.
 */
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
  runtime?: Awaited<ReturnType<typeof import('./extensions.ts').createRuntime>>,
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
  const index = join(stateDir(), 'by-cwd', cwdKey(config.cwd));
  mkdirSync(index, { recursive: true, mode: 0o700 });
  symlinkSync(`../../sessions/${id}`, join(index, id));

  const tmp = join(sessionsDir(), `.${id}`);
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  writeFileSync(join(tmp, 'meta.json'), JSON.stringify(config), { mode: 0o600 });
  mkdirSync(join(tmp, 'inbox'), { mode: 0o700 });
  writeFileSync(join(tmp, 'messages.jsonl'), '', { mode: 0o600 });
  writeFileSync(join(tmp, 'events.jsonl'), '', { mode: 0o600 });
  writeJsonAtomic(tmp, 'status.json', { state: 'idle' });
  renameSync(tmp, sessionDir(id));
  return { ...config, id };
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
