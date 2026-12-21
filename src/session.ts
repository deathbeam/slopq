import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  AssistantMessage,
  ModelThinkingLevel,
  StopReason,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from '@earendil-works/pi-ai';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import { composeCatalog, composePrompt, directory, readAgent } from './context.ts';

export interface SessionOptions {
  agent?: string;
  model?: string;
  thinking?: ModelThinkingLevel;
  cwd?: string;
  dir?: readonly string[];
}

export interface SessionConfig {
  agent: string;
  model?: string;
  thinking?: ModelThinkingLevel;
  tools: string[];
  systemPrompt: string;
  cwd: string;
  dirs: string[];
}

export interface SessionMeta extends SessionConfig {
  parentId?: string;
}

export interface Session extends SessionMeta {
  id: string;
}

export type SessionStatus =
  | { state: 'idle' }
  | { state: 'running'; runId: string; pid: number }
  | { state: 'error'; message?: string };

export interface SessionSummary {
  id: string;
  agent: string;
  cwd: string;
  activity: number;
  state: SessionStatus['state'] | 'pending';
  prompt: string;
}

export interface InboxRequest {
  text: string;
  parentId?: string;
}

export interface RequestMessage extends UserMessage {
  requestId: string;
  parentId?: string;
  content: [TextContent];
}

export type SessionMessage =
  (UserMessage & { requestId?: string; parentId?: string }) | AssistantMessage | ToolResultMessage;

export type SessionEvent = { seq: number } & (
  | { type: 'user'; requestId: string; text: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'assistant_end'; stopReason: StopReason }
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
  | { type: 'clear' }
);

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function xdg(variable: string, fallback: string) {
  const path = process.env[variable];
  return join(path && isAbsolute(path) ? path : join(homedir(), fallback), 'slopq');
}

export function configDir() {
  return xdg('XDG_CONFIG_HOME', '.config');
}

export function thinkingLevel(value: unknown): ModelThinkingLevel | undefined {
  if (value === undefined) return;
  const level = MODEL_THINKING_LEVELS.find((level) => level === value);
  if (!level) throw new Error(`Expected thinking level: ${MODEL_THINKING_LEVELS.join(', ')}`);
  return level;
}

export function sessionConfig(options: SessionOptions = {}, parent?: SessionConfig): SessionConfig {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Expected options object');
  const requestedCwd = options.cwd === undefined ? (parent?.cwd ?? '.') : options.cwd;
  const cwd = directory(requestedCwd);
  const agent = options.agent ?? 'default';
  const {
    model: agentModel = parent?.model ?? process.env.SLOPQ_MODEL,
    thinking: agentThinking = parent?.thinking ?? process.env.SLOPQ_THINKING,
    tools,
    systemPrompt: agentPrompt,
  } = readAgent(agent, cwd);
  const { model = agentModel, thinking: level = agentThinking, dir = parent?.dirs ?? [] } = options;
  if (!Array.isArray(dir)) throw new TypeError('Expected dir to be an array of paths');
  const thinking = thinkingLevel(level);
  if (
    model !== undefined &&
    (typeof model !== 'string' || !/^[\w.-]+\/[^\s/][^\s]*$/.test(model))
  ) {
    throw new Error('Expected model as provider/model');
  }
  return {
    agent,
    model,
    thinking,
    tools,
    systemPrompt: [composePrompt(agentPrompt, cwd), composeCatalog(agent, tools, cwd)]
      .filter(Boolean)
      .join('\n\n'),
    cwd,
    dirs: Array.from(dir, directory),
  };
}

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function sessions() {
  return join(xdg('XDG_STATE_HOME', '.local/state'), 'sessions');
}

export function sessionDir(id: string) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Invalid session ID');
  return join(sessions(), id);
}

export function createSession(options?: SessionOptions, parent?: Session): Session {
  const config: SessionMeta = sessionConfig(options, parent);
  if (parent) config.parentId = parent.id;
  const id = randomUUID();
  const tmp = join(sessions(), `.${id}`);
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  writeFileSync(join(tmp, 'meta.json'), JSON.stringify(config), { mode: 0o600 });
  mkdirSync(join(tmp, 'inbox'), { mode: 0o700 });
  writeFileSync(join(tmp, 'messages.jsonl'), '', { mode: 0o600 });
  writeFileSync(join(tmp, 'events.jsonl'), '', { mode: 0o600 });
  publish(tmp, 'status.json', { state: 'idle' });
  renameSync(tmp, sessionDir(id));
  return { ...config, id };
}

export function loadSession(id: string, parentId?: string): Session {
  try {
    const meta: SessionMeta = JSON.parse(readFileSync(join(sessionDir(id), 'meta.json'), 'utf8'));
    if (parentId && meta.parentId !== parentId) throw new Error(`Not a child session: ${id}`);
    return { ...meta, id };
  } catch (error) {
    if (missing(error)) throw new Error(`Unknown session: ${id}`);
    throw error;
  }
}

export function status(dir: string): SessionStatus {
  return JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
}

export function listSessions(parentId?: string): SessionSummary[] {
  let names: string[];
  try {
    names = readdirSync(sessions());
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  return names
    .filter((name) => idPattern.test(name))
    .flatMap<SessionSummary>((id) => {
      const { agent, cwd, parentId: owner } = loadSession(id);
      if (parentId && owner !== parentId) return [];
      const dir = sessionDir(id);
      const { state } = status(dir);
      const pending = readdirSync(join(dir, 'inbox')).length > 0;
      const mtime = (name: string) => statSync(join(dir, name)).mtimeMs;
      const activity = Math.max(
        mtime('status.json'),
        mtime('events.jsonl'),
        pending ? mtime('inbox') : 0,
      );
      // The agent omits system messages, so each conversation starts with the user.
      const first = firstRecord(join(dir, 'messages.jsonl'));
      const content = first?.role === 'user' ? first.content : undefined;
      const block = typeof content === 'string' ? content : content?.[0];
      const prompt =
        typeof block === 'string' ? block : block && 'text' in block ? (block.text ?? '') : '';
      return {
        id,
        agent,
        cwd,
        activity,
        state: pending && state === 'idle' ? 'pending' : state,
        prompt,
      };
    })
    .sort((a, b) => b.activity - a.activity || a.id.localeCompare(b.id));
}

export function publish(dir: string, name: string, value: SessionStatus | InboxRequest | true) {
  const tmp = join(dir, `.${randomUUID()}`);
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, join(dir, name));
}

export const logPollMs = 50;
const blockSize = 64 * 1024;

interface BatchOptions {
  offset?: number;
  follow?: boolean | (() => boolean);
  signal?: AbortSignal;
}

// Resume at the last committed byte, never a torn tail the owner may replace.
export async function* readBatches(
  path: string,
  { offset = 0, follow = false, signal }: BatchOptions = {},
) {
  if (signal?.aborted) return;
  const file = await open(path, 'r');
  try {
    while (!signal?.aborted) {
      const { size } = await file.stat();
      let length = blockSize;
      while (offset < size && !signal?.aborted) {
        const buffer = Buffer.allocUnsafe(Math.min(length, size - offset));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
        if (!end) {
          if (bytesRead < length || offset + bytesRead === size) break;
          length *= 2;
          continue;
        }
        offset += end;
        length = blockSize;
        if (signal?.aborted) return;
        yield { data: buffer.subarray(0, end), offset };
      }
      if (signal?.aborted || !(typeof follow === 'function' ? follow() : follow)) return;
      await sleep(logPollMs);
    }
  } finally {
    await file.close();
  }
}

export function records<T extends SessionEvent | SessionMessage>(data: Buffer): T[] {
  return data
    .toString('utf8', 0, data.length - 1)
    .split('\n')
    .map((line) => JSON.parse(line));
}

function firstRecord(path: string): SessionMessage | undefined {
  const fd = openSync(path, 'r');
  try {
    const chunks = [];
    for (;;) {
      const buffer = Buffer.allocUnsafe(blockSize);
      const chunk = buffer.subarray(0, readSync(fd, buffer));
      if (!chunk.length) return;
      const lf = chunk.indexOf(10);
      if (lf !== -1)
        return JSON.parse(Buffer.concat([...chunks, chunk.subarray(0, lf)]).toString('utf8'));
      chunks.push(chunk);
    }
  } finally {
    closeSync(fd);
  }
}

// Scan backward to the last two LFs. Only decode the complete record, never the torn suffix.
export function lastRecord<T extends SessionMessage | SessionEvent>(path: string) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const chunks = [];
    let end = 0;
    for (let offset = size; offset > 0; ) {
      const length = Math.min(blockSize, offset);
      offset -= length;
      let chunk = Buffer.allocUnsafe(length);
      if (readSync(fd, chunk, 0, length, offset) !== length) throw new Error(`Short read: ${path}`);
      if (!end) {
        const lf = chunk.lastIndexOf(10);
        if (lf === -1) continue;
        end = offset + lf + 1;
        chunk = chunk.subarray(0, lf);
      }
      const start = chunk.lastIndexOf(10) + 1;
      chunks.push(chunk.subarray(start));
      if (start) break;
    }
    const record: T | undefined = end
      ? JSON.parse(Buffer.concat(chunks.reverse()).toString('utf8'))
      : undefined;
    return { record, end, torn: end !== size };
  } finally {
    closeSync(fd);
  }
}

// Only the owner repairs a torn final record, before appending again.
export function readLog(path: string) {
  const data = readFileSync(path);
  const end = data.lastIndexOf(10) + 1;
  if (end < data.length) truncateSync(path, end);
  return data.toString('utf8', 0, end);
}

type EventArgs = {
  [E in SessionEvent as E['type']]: E['type'] extends 'clear'
    ? ['clear']
    : [E['type'], Omit<E, 'seq' | 'type'>];
}[SessionEvent['type']];

export function eventLog(dir: string) {
  const path = join(dir, 'events.jsonl');
  const { record, end, torn } = lastRecord<SessionEvent>(path);
  if (torn) truncateSync(path, end);
  let seq = record?.seq ?? 0;
  return (...[type, fields]: EventArgs) =>
    appendFileSync(path, `${JSON.stringify({ seq: ++seq, type, ...fields })}\n`);
}
