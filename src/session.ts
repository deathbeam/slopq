import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  AssistantMessage,
  CacheRetention,
  ModelThinkingLevel,
  StopReason,
  TextContent,
  ToolResultMessage,
  Usage,
  UserMessage,
} from '@earendil-works/pi-ai';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';

import { isMissing, requireDirectory, stateDir } from './config.ts';
import { readAgentPrompt } from './project.ts';

const local = new Map<string, unknown>();

export const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface SessionOptions {
  agent?: string;
  model?: string;
  cwd?: string;
}

export interface SessionConfig {
  agent: string;
  model: string;
  thinking: ModelThinkingLevel;
  cacheRetention?: CacheRetention;
  tools: string[];
  systemPrompt: string;
  cwd: string;
}

export interface SessionMeta extends SessionConfig {
  parentId?: string;
  providerData?: Record<string, unknown>;
}

export interface Session extends SessionMeta {
  id: string;
}

export type SessionStatus =
  | { state: 'idle' }
  | { state: 'running'; runId: string; pid: number }
  | { state: 'error'; message?: string };

export type SessionState = 'idle' | 'running' | 'error' | 'pending' | 'waiting';

export interface SessionSummary {
  id: string;
  parentId?: string;
  agent: string;
  cwd: string;
  activity: number;
  state: SessionState;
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
  | (UserMessage & { requestId?: string; parentId?: string })
  | AssistantMessage
  | ToolResultMessage;

export type EventInput =
  | { type: 'user'; requestId: string; text: string }
  | { type: 'text_delta'; delta: string }
  | {
      type: 'assistant_end';
      stopReason: StopReason;
      usage?: Usage;
      contextWindow?: number;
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
  | { type: 'interrupt'; runId: string }
  | { type: 'error'; message?: string; runId?: string }
  | { type: 'clear' };

export type SessionEvent = { seq: number } & EventInput;

function parseSession(data: string, id: string, parentId?: string): Session {
  const meta: SessionMeta = JSON.parse(data);
  if (parentId && meta.parentId !== parentId) throw new Error(`Not a child session: ${id}`);
  return { ...meta, id };
}

function sessionError(error: unknown, id: string): never {
  if (isMissing(error)) throw new Error(`Unknown session: ${id}`);
  throw error;
}

function providerDataKey(provider: string, sessionId?: string) {
  return sessionId === undefined ? provider : `${sessionId}:${provider}`;
}

function readMeta(path: string) {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}

export function parseModel(value: unknown) {
  if (typeof value !== 'string') throw new Error('Expected model as provider/model');
  const slash = value.indexOf('/');
  const colon = value.lastIndexOf(':');
  const candidate = value.slice(colon + 1);
  const level = MODEL_THINKING_LEVELS.find((level) => level === candidate);
  const hasThinking = colon > slash && level !== undefined;
  const model = hasThinking ? value.slice(0, colon) : value;
  if (!/^[\w.-]+\/[^\s/][^\s]*$/.test(model)) {
    throw new Error('Expected model as provider/model');
  }
  return { model, thinking: hasThinking ? level : undefined };
}

export function sessionConfig(options: SessionOptions = {}, parent?: SessionConfig): SessionConfig {
  const { cwd: requestedCwd = parent?.cwd ?? '.', agent = 'default' } = options;
  const cwd = requireDirectory(requestedCwd);
  const { model: agentModel, cacheRetention, tools, systemPrompt } = readAgentPrompt(agent, cwd);
  const reference = options.model === undefined ? agentModel : options.model;
  const selected =
    reference === undefined
      ? parent && { model: parent.model, thinking: parent.thinking }
      : parseModel(reference);
  if (!selected)
    throw new Error('Select a model with --model provider/model or configure the agent');
  const { model, thinking = 'off' } = selected;
  return {
    agent,
    model,
    thinking,
    ...(cacheRetention === undefined ? {} : { cacheRetention }),
    tools,
    systemPrompt,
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

export function writeJsonAtomic(dir: string, name: string, value: object | true) {
  const tmp = join(dir, `.${randomUUID()}`);
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, join(dir, name));
}

export function createSession(options?: SessionOptions, parent?: Session): Session {
  const config: SessionMeta = sessionConfig(options, parent);
  if (parent) config.parentId = parent.id;
  const id = randomUUID();
  if (parent) {
    const workers = join(sessionDir(parent.id), 'workers');
    if (!existsSync(workers)) mkdirSync(workers, { mode: 0o700 });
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

export function providerData<T = string>(
  provider: string,
  sessionId: string | undefined,
  create: () => T,
): T {
  const cacheKey = providerDataKey(provider, sessionId);
  const cached = local.get(cacheKey);
  if (cached !== undefined) return cached as T;
  if (sessionId === undefined || !idPattern.test(sessionId)) {
    const value = create();
    local.set(cacheKey, value);
    return value;
  }
  const dir = sessionDir(sessionId);
  const meta = readMeta(join(dir, 'meta.json'));
  if (!meta) {
    // One-off runs pass a random session ID; keep them process-local without creating files.
    const value = create();
    local.set(cacheKey, value);
    return value;
  }
  const stored = meta.providerData;
  const values =
    stored && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {};
  if (
    Object.hasOwn(values, provider) &&
    values[provider] !== undefined &&
    values[provider] !== ''
  ) {
    const persisted = values[provider] as T;
    local.set(cacheKey, persisted);
    return persisted;
  }
  const value = create();
  values[provider] = value;
  meta.providerData = values;
  writeJsonAtomic(dir, 'meta.json', meta);
  local.set(cacheKey, value);
  return value;
}

export function clearProviderData(sessionId: string) {
  for (const cacheKey of local.keys()) {
    if (cacheKey.startsWith(`${sessionId}:`)) local.delete(cacheKey);
  }
  const dir = sessionDir(sessionId);
  const meta = readMeta(join(dir, 'meta.json'));
  if (!meta || !('providerData' in meta)) return;
  delete meta.providerData;
  writeJsonAtomic(dir, 'meta.json', meta);
}
