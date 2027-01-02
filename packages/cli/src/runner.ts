import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  type FSWatcher,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
} from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import type { AgentEvent, AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ImageContent, Usage } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';

import { isMissing, stateDir } from './config.ts';
import { loadImages, saveImages } from './image.ts';
import { type DirLockOptions, type Lock, withDirLock } from './lock.ts';
import {
  createEventWriter,
  firstRecord,
  lastRecord,
  logPollMs,
  parseRecords,
  readBatches,
} from './log.ts';
import {
  cloneSession,
  compareSessions,
  cwdKey,
  type InboxRequest,
  idPattern,
  type LiveBlock,
  loadSession,
  parseInboxRequest,
  type RequestMessage,
  readSession,
  readStatus,
  sameSnapshot,
  type Sender,
  type Session,
  type SessionDetails,
  type SessionEvent,
  type SessionListUpdate,
  type SessionMessage,
  type SessionResult,
  type SessionSnapshot,
  type SessionState,
  type SessionStatus,
  type SessionSummary,
  sessionDir,
  type StoredAssistantMessage,
  sumUsage,
  type TranscriptUpdate,
  sessionsDir,
  unknownSession,
  updateSessionMeta,
  writeJsonAtomic,
} from './session.ts';
import { blockId } from './transcript.ts';
import { capText } from './truncate.ts';

const liveFile = 'live.json';
const ownerGates = new Map<string, Promise<void>>();
const watchPollMs = 1000;
const cacheMtimeMarginMs = 2000;
const statePollMs = 500;

type StateReading = { state: SessionState; pending: boolean; owned: boolean };

interface CachedSession {
  mtimeMs: number;
  session: Session;
  reading?: StateReading;
  activity?: number;
  hasEvents?: boolean;
  prompt?: string;
}

type StateRow = { session: Session; state: SessionState; pending: boolean };
type SessionScope = { root?: string; cwd?: string };
type OwnerOperation = 'run' | 'wake' | (() => void | Promise<void>);

export interface ListSessionsOptions {
  cwd?: string;
  state?: readonly SessionState[];
  parent?: string;
  active?: boolean;
  after?: number;
  before?: number;
  signal?: AbortSignal;
}

function cacheable(reading: StateReading | undefined) {
  // Killed changes when a send or runner writes a temp file into the session directory.
  return reading !== undefined && !reading.pending && reading.state !== 'running';
}

function isWorking(state: SessionState | undefined) {
  return state === 'running' || state === 'pending' || state === 'waiting';
}

function inbox(dir: string) {
  return readdirSync(join(dir, 'inbox')).sort();
}

// Close the probe while the caller still holds the gate.
async function ownerHeld(dir: string, lock: Lock) {
  const probe = await open(join(dir, 'lock'), 'r').catch((error: unknown) => {
    // Fresh sessions have no lock.
    if (isMissing(error)) return undefined;
    throw error;
  });
  try {
    return probe !== undefined && !(await lock(probe.fd, '-n'));
  } finally {
    await probe?.close();
  }
}

async function marker(dir: string, state: SessionState, pending: string[]) {
  const events = await stat(join(dir, 'events.jsonl'));
  // Runs and clear append events; inbox IDs mark queued requests; state marks killed runs.
  return JSON.stringify([state, events.size, events.mtimeMs, pending]);
}

function observe(dir: string, signal?: AbortSignal, expected?: string) {
  return withDirLock(
    dir,
    async (lock) => {
      if (await ownerHeld(dir, lock)) return false;
      signal?.throwIfAborted();
      const current = readStatus(dir);
      if (current.state === 'error') throw new Error(current.message || 'Runner failed');
      if (current.state === 'running') throw new Error('Previous run was killed');
      if (inbox(dir).length) throw new Error('Queued messages are not being processed');
      if (expected && (await marker(dir, current.state, [])) !== expected) return false;
      const { record, torn } = await lastRecord<SessionMessage>(
        join(dir, 'messages.jsonl'),
        signal,
      );
      if (torn || (record && record.role !== 'assistant'))
        throw new Error('Last run did not finish');
      if (!record) return;
      if (record.stopReason === 'error') throw new Error(record.errorMessage || 'Model failed');
      if (record.stopReason === 'aborted') throw new Error('Run cancelled');
      if (record.stopReason !== 'stop' && record.stopReason !== 'length')
        throw new Error('Last answer is incomplete');
      return record;
    },
    { signal },
  );
}

function deriveState(current: SessionStatus, pending: boolean): SessionState {
  return pending && current.state === 'idle' ? 'pending' : current.state;
}

async function readState(dir: string, options: DirLockOptions): Promise<StateReading | undefined> {
  // Inbox before status, here and below: a run marks itself running before it consumes a request.
  const pending = inbox(dir).length > 0;
  options.signal?.throwIfAborted();
  const initial = readStatus(dir);
  if (initial.state !== 'running' && (!pending || initial.state === 'error'))
    return { state: deriveState(initial, pending), pending, owned: false };
  return withDirLock(
    dir,
    async (lock): Promise<StateReading> => {
      const pending = inbox(dir).length > 0;
      options.signal?.throwIfAborted();
      const current = readStatus(dir);
      const state = deriveState(current, pending);
      if (state === 'idle' || state === 'error') return { state, pending, owned: false };
      const owned = await ownerHeld(dir, lock);
      return { state: current.state === 'running' && !owned ? 'killed' : state, pending, owned };
    },
    options,
  );
}

async function readNames(path: string) {
  try {
    return await readdir(path);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

async function loadSessions(
  { root, cwd }: SessionScope,
  signal?: AbortSignal,
  cache?: Map<string, CachedSession>,
): Promise<Session[]> {
  signal?.throwIfAborted();
  const fullScan = root === undefined && cwd === undefined;
  const names =
    root !== undefined
      ? [root]
      : await readNames(
          cwd === undefined ? sessionsDir() : join(stateDir(), 'by-cwd', cwdKey(cwd)),
        );
  const sessions = new Map<string, Session>();
  for (const id of names) {
    if (!idPattern.test(id) || sessions.has(id)) continue;
    try {
      const dir = sessionDir(id);
      // Read the folder mtime before its files so a write during the read forces a reread.
      const mtimeMs = cache ? (await stat(dir)).mtimeMs : undefined;
      const cached = cache?.get(id);
      let session: Session;
      if (cached && cached.mtimeMs === mtimeMs && cacheable(cached.reading)) {
        session = cached.session;
      } else {
        cache?.delete(id);
        session = loadSession(id);
        if (mtimeMs !== undefined && Date.now() - mtimeMs >= cacheMtimeMarginMs)
          cache?.set(id, { mtimeMs, session });
      }
      sessions.set(id, session);
      if (!fullScan) names.push(...(await readNames(join(dir, 'workers'))));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  if (cache) for (const id of cache.keys()) if (!sessions.has(id)) cache.delete(id);
  const children = Map.groupBy(sessions.values(), (session) =>
    session.parentId && sessions.has(session.parentId) ? session.parentId : undefined,
  );

  // Read workers before parents so a report cannot arrive after a parent looks idle.
  const ordered: Session[] = [];
  function visit(session: Session) {
    for (const child of children.get(session.id) ?? []) visit(child);
    ordered.push(session);
  }
  for (const session of children.get(undefined) ?? []) visit(session);
  return ordered;
}

function readSessionStates(
  scope: SessionScope,
  options?: { signal?: AbortSignal; nonblocking?: false },
  cache?: Map<string, CachedSession>,
): Promise<StateRow[]>;
function readSessionStates(
  scope: SessionScope,
  options: DirLockOptions,
): Promise<StateRow[] | undefined>;
async function readSessionStates(
  scope: SessionScope,
  options: DirLockOptions = {},
  cache?: Map<string, CachedSession>,
): Promise<StateRow[] | undefined> {
  const rows: StateRow[] = [];
  const activeWorkers = new Set<string>();
  for (const session of await loadSessions(scope, options.signal, cache)) {
    const entry = cache?.get(session.id);
    try {
      let reading = entry?.reading;
      if (!reading) {
        reading = await readState(sessionDir(session.id), options);
        if (!reading) return undefined;
        if (entry) entry.reading = reading;
      }
      const { state: current, pending, owned } = reading;
      const active =
        current !== 'error' && current !== 'killed' && (owned || activeWorkers.has(session.id));
      const state = current === 'idle' && active ? 'waiting' : current;
      rows.push({ session, state, pending });
      if (session.parentId && active) activeWorkers.add(session.parentId);
    } catch (error) {
      if (isMissing(error)) continue;
      if (!(error instanceof SyntaxError)) throw error;
      rows.push({ session, state: 'error', pending: false });
    }
  }
  return rows;
}

async function snapshot(root: Session, signal?: AbortSignal) {
  try {
    const rows = await readSessionStates({ root: root.id }, { signal });
    const byId = new Map(rows.map((row) => [row.session.id, row]));
    const markers = [];
    workers: for (const row of rows) {
      let current = row;
      while (current.session.id !== root.id) {
        const parent = current.session.parentId ? byId.get(current.session.parentId) : undefined;
        if (!parent || parent.state === 'error' || parent.state === 'killed') continue workers;
        current = parent;
      }
      const dir = sessionDir(row.session.id);
      markers.push({
        id: row.session.id,
        marker: await marker(dir, row.state, inbox(dir)),
      });
    }
    markers.sort((a, b) => a.id.localeCompare(b.id));
    return { state: byId.get(root.id)?.state, markers };
  } catch (error) {
    // A disappeared worker invalidates this snapshot; the root is checked by observe on retry.
    if (isMissing(error)) return { state: undefined, markers: [] };
    throw error;
  }
}

// Concurrent helpers can acquire out of order; queue only local publication and handoff, not runs.
async function ownerGate(
  dir: string,
  check: (lock: Lock) => Promise<boolean>,
  signal?: AbortSignal,
) {
  const previous = ownerGates.get(dir);
  const { promise, resolve } = Promise.withResolvers<void>();
  ownerGates.set(dir, promise);
  try {
    await previous;
    return await withDirLock(dir, check, { signal });
  } finally {
    resolve();
    if (ownerGates.get(dir) === promise) ownerGates.delete(dir);
  }
}

async function launch(session: Session, dir: string, fd: number) {
  const executable = join(
    import.meta.dirname,
    '..',
    'bin',
    `runner${extname(import.meta.filename)}`,
  );
  const log = openSync(join(dir, 'runner.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [executable, session.id], {
      cwd: session.cwd,
      detached: true,
      stdio: ['ignore', 'ignore', log, fd],
    });
    await once(child, 'spawn');
    child.unref();
  } finally {
    // The runner has its own copy, so a close error must not fail the launch.
    try {
      closeSync(log);
    } catch {}
  }
}

function requestIdOf(message: AgentMessage) {
  if (message.role === 'user' && 'requestId' in message && typeof message.requestId === 'string')
    return message.requestId;
}

function liveBlocks(messageId: string, content: AssistantMessage['content']): LiveBlock[] {
  return content.flatMap((block, index): LiveBlock[] => {
    if (block.type === 'toolCall')
      return block.id && block.name
        ? [{ id: blockId(messageId, index), name: block.name, arguments: block.arguments }]
        : [];
    const text =
      block.type === 'text'
        ? block.text
        : block.type === 'thinking' && !block.redacted
          ? block.thinking
          : '';
    return text.trim() ? [{ id: blockId(messageId, index), text }] : [];
  });
}

function fromParent(parentId: string | undefined, sender?: Sender) {
  return sender !== undefined && sender.id === parentId && sender.reason === undefined;
}

async function sendReport(session: Session, text: string, reason: string) {
  const parentId = session.parentId;
  if (parentId && existsSync(join(sessionDir(parentId), 'meta.json')))
    await send(parentId, capText(text).trimEnd(), { id: session.id, reason });
}

function inboxSenders(dir: string) {
  return inbox(dir).map(
    (id) => parseInboxRequest(JSON.parse(readFileSync(join(dir, 'inbox', id), 'utf8'))).sender,
  );
}

async function workerReportPending({ id }: Session, dir: string) {
  // No early return: skipping the own inbox lets a malformed request there replace this session's answer with an error.
  let pending = false;
  try {
    // Workers before the own inbox: a finishing worker writes its report before it turns idle.
    const rows = existsSync(join(dir, 'workers')) ? await readSessionStates({ root: id }) : [];
    for (const { session, state } of rows) {
      if (session.parentId !== id) continue;
      const worker = sessionDir(session.id);
      // Inbox before status: a worker writes the debt before it removes a committed request.
      const owes =
        inboxSenders(worker).some((sender) => fromParent(id, sender)) ||
        readStatus(worker).owesReport;
      if (
        owes &&
        (state === 'waiting' || (await withDirLock(worker, (lock) => ownerHeld(worker, lock))))
      )
        pending = true;
    }
    return inboxSenders(dir).some((sender) => sender?.reason !== undefined) || pending;
  } catch {
    return false; // Send the answer now rather than risk a debt nobody wakes.
  }
}

function writeStatus(dir: string, status: SessionStatus, owesReport: boolean) {
  writeJsonAtomic(dir, 'status.json', owesReport ? { ...status, owesReport: true } : status);
}

async function drain(session: Session, dir: string) {
  removeLive(dir);
  const { getRuntime } = await import('./extensions.ts');
  const runtime = await getRuntime();
  const emit = await createEventWriter(dir);
  const previous = readStatus(dir);
  let owesReport = previous.owesReport === true;
  function oweReport(status: SessionStatus) {
    if (owesReport) return;
    owesReport = true;
    writeStatus(dir, status, true);
  }
  if (previous.state === 'running') {
    emit({
      type: 'error',
      runId: previous.runId,
      message: 'Previous run was killed',
    });
  }
  const { createAgent } = await import('./agent.ts');
  let thinkingOpen: string | undefined;
  let live: LiveBlock[] = [];
  let writtenLive = '';
  let assistant = { id: '', started: new Set<number>() };
  function closeThinking() {
    if (!thinkingOpen) return;
    emit({ type: 'thinking_end', id: thinkingOpen });
    thinkingOpen = undefined;
  }
  function flushLive(runId: string) {
    try {
      const key = JSON.stringify(live);
      if (key === writtenLive) return;
      writtenLive = key;
      if (live.length) writeJsonAtomic(dir, liveFile, { runId, blocks: live });
      else removeLive(dir);
    } catch {
      // Display failures must not fail the run.
    }
  }
  let contextWindow: number | undefined;
  function createRunnerAgent(target: Session) {
    return createAgent(
      target,
      runtime,
      onEvent,
      (window) => {
        contextWindow = Number.isFinite(window) ? window : undefined;
      },
      (notice) => emit({ type: 'notice', ...notice }),
    );
  }
  let agent = await createRunnerAgent(session);
  let loaded = session;
  function path(id: string) {
    return join(dir, 'inbox', id);
  }
  for (const id of inbox(dir)) {
    const message = agent.state.messages.find((message) => requestIdOf(message) === id);
    if (message && 'sender' in message && fromParent(session.parentId, message.sender as Sender))
      oweReport(previous);
    if (message) unlinkSync(path(id));
  }

  function request(requestId: string, meta?: SessionSnapshot): RequestMessage {
    const { text, sender, images } = parseInboxRequest(
      JSON.parse(readFileSync(path(requestId), 'utf8')),
    );
    const content: RequestMessage['content'] = [{ type: 'text', text }, ...(images ?? [])];
    return loadImages({
      role: 'user',
      content,
      requestId,
      timestamp: Date.now(),
      sender,
      ...(meta === undefined ? {} : { meta }),
    });
  }

  function onEvent(event: AgentEvent) {
    const { type } = event;
    if (type === 'message_start' && event.message.role === 'assistant') {
      assistant = {
        id: (event.message as StoredAssistantMessage).id ?? '',
        started: new Set(),
      };
    }
    if (type === 'message_update') {
      const update = event.assistantMessageEvent;
      if ('contentIndex' in update) {
        const index = update.contentIndex;
        const block = update.partial.content[index];
        const id = blockId(assistant.id, index);
        if (block?.type === 'thinking') {
          const text = block.redacted ? '' : block.thinking;
          if (update.type === 'thinking_start') closeThinking();
          if (text.trim() && thinkingOpen !== id) {
            closeThinking();
            emit({ type: 'thinking_start', id });
            thinkingOpen = id;
          }
          if (update.type === 'thinking_end' && thinkingOpen === id) closeThinking();
        } else {
          closeThinking();
          if (!assistant.started.has(index)) {
            if (block?.type === 'text' && block.text.trim()) {
              assistant.started.add(index);
              emit({ type: 'text_start', id });
            } else if (block?.type === 'toolCall' && block.id && block.name) {
              assistant.started.add(index);
              emit({
                type: 'toolcall_start',
                id,
                toolCallId: block.id,
                toolName: block.name,
              });
            }
          }
        }
        live = liveBlocks(assistant.id, update.partial.content);
      }
    }
    if (type === 'message_end' && event.message.role === 'user') {
      const { message } = event;
      const requestId = requestIdOf(message);
      if (!requestId) throw new Error('Missing request ID');
      const sender = 'sender' in message ? (message.sender as Sender | undefined) : undefined;
      // createAgent's earlier listener has committed this exact ID to messages.jsonl.
      if (fromParent(session.parentId, sender)) oweReport(readStatus(dir));
      unlinkSync(path(requestId));
      emit({ type: 'user', requestId });
    } else if (type === 'message_end' && event.message.role === 'assistant') {
      const { message } = event;
      closeThinking();
      live = [];
      removeLive(dir);
      const window = contextWindow;
      contextWindow = undefined;
      emit({
        type: 'assistant_end',
        stopReason: message.stopReason,
        usage: message.usage,
        contextWindow: window,
        timing: (message as StoredAssistantMessage).timing,
      });
      if (message.stopReason === 'error')
        emit({ type: 'error', message: message.errorMessage || 'Model failed' });
    } else if (type === 'tool_execution_start') {
      emit({ type, toolName: event.toolName, toolCallId: event.toolCallId });
    } else if (type === 'tool_execution_end') {
      const { toolName, toolCallId, isError } = event;
      const result: AgentToolResult<unknown> = event.result;
      const error = isError
        ? result.content?.find((c) => c.type === 'text')?.text.slice(0, 500)
        : undefined;
      emit({ type, toolName, toolCallId, isError, error });
    }
  }

  for (;;) {
    const pending = inbox(dir);
    const [first] = pending;
    if (!first) break;
    const latest = loadSession(session.id);
    if (!isDeepStrictEqual(latest, loaded)) {
      agent = await createRunnerAgent(latest);
      loaded = latest;
    }
    const snapshot: SessionSnapshot = {
      agent: latest.agent,
      tools: latest.tools.filter((name) => runtime.tools.has(name)),
      cwd: latest.cwd,
    };
    const previous = agent.state.messages.findLast(
      (message): message is AgentMessage & { meta: SessionSnapshot } =>
        message.role === 'user' && 'meta' in message && message.meta !== undefined,
    );
    const firstMeta = previous && sameSnapshot(previous.meta, snapshot) ? undefined : snapshot;
    const runId = randomUUID();
    const cancelFile = join(dir, `cancel-${runId}`);
    const queued = new Set(pending);
    let failure: unknown;
    function poll() {
      if (agent.signal?.aborted) return;
      try {
        if (existsSync(cancelFile)) {
          thinkingOpen = undefined;
          live = [];
          agent.clearAllQueues();
          agent.abort();
          emit({ type: 'cancel', runId });
          return;
        }
        for (const id of inbox(dir)) {
          if (queued.has(id)) continue;
          agent.steer(request(id));
          queued.add(id);
        }
      } catch (error) {
        failure = error;
        agent.clearAllQueues();
        agent.abort();
      } finally {
        flushLive(runId);
      }
    }
    writeStatus(dir, { state: 'running', runId, pid: process.pid }, owesReport);
    for (const name of readdirSync(dir)) {
      if (name.startsWith('cancel-') && name !== `cancel-${runId}`)
        rmSync(join(dir, name), { force: true });
    }
    emit({ type: 'run_start', runId });
    const unsubscribe = agent.subscribe(({ type }) => {
      if (type === 'turn_end') poll();
    });
    const timer = setInterval(poll, 25);
    try {
      await agent.prompt(
        pending.map((id, index) => request(id, index === 0 ? firstMeta : undefined)),
      );
      if (failure) throw failure;
      if (pending.some((id) => existsSync(path(id))))
        throw new Error(agent.state.errorMessage || 'Input was not committed');
    } finally {
      clearInterval(timer);
      unsubscribe();
      // Pi may have finished its last queue poll, or aborted without draining.
      agent.clearAllQueues();
      rmSync(cancelFile, { force: true });
      thinkingOpen = undefined;
      live = [];
      flushLive(runId);
    }
    const last = agent.state.messages.at(-1);
    if (!last) throw new Error('Missing final message');
    const stopReason = last.role === 'assistant' ? last.stopReason : undefined;
    emit({ type: 'run_end', runId, stopReason });
    // Only a committed delegation or an unpaid debt requests a report. Replies and ordinary sends don't.
    if (owesReport && session.parentId) {
      const reason = stopReason && stopReason !== 'toolUse' ? stopReason : 'error';
      const errorMessage =
        last.role === 'assistant' && last.stopReason === 'error' ? last.errorMessage : '';
      const text =
        reason === 'stop' || reason === 'length'
          ? contentText(last.content)
          : reason === 'error'
            ? errorMessage || 'Model failed'
            : '';
      // Keep the debt while a worker still owes its report or its report is already queued.
      // shortcut: a worker killed, cleared or stalled after this check, or waiting on one that owes nothing, delays this report until the next run; track report ids if that happens.
      if ((reason === 'stop' || reason === 'length') && (await workerReportPending(session, dir)))
        continue;
      await sendReport(session, text, reason);
      owesReport = false;
    }
  }
  writeStatus(dir, { state: 'idle' }, owesReport);
}

async function sessionActivity(dir: string, pending: boolean, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted();
    const [statusStat, events, inboxStat] = await Promise.all([
      stat(join(dir, 'status.json')),
      stat(join(dir, 'events.jsonl')),
      pending ? stat(join(dir, 'inbox')) : Promise.resolve(undefined),
    ]);
    return {
      activity: Math.max(statusStat.mtimeMs, events.mtimeMs, inboxStat?.mtimeMs ?? 0),
      hasEvents: events.size !== 0,
    };
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function sessionPrompt(dir: string, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted();
    // The agent omits system messages, so each conversation starts with the user.
    const first = await firstRecord(join(dir, 'messages.jsonl'), signal);
    return first?.role === 'user' ? contentText(first.content) : '';
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function readLive(dir: string, { runId, pid }: { runId: string; pid: number }): LiveBlock[] {
  try {
    const value = JSON.parse(readFileSync(join(dir, liveFile), 'utf8')) as {
      runId?: unknown;
      blocks?: unknown;
    };
    process.kill(pid, 0); // Throws when the runner is gone and left the file behind.
    if (!value || value.runId !== runId || !Array.isArray(value.blocks)) return [];
    return value.blocks as LiveBlock[];
  } catch {
    return [];
  }
}

async function lastRunUsage(dir: string, signal?: AbortSignal): Promise<Usage | undefined> {
  let usages: Usage[] = [];
  let missingUsage = false;
  let usage: Usage | undefined;
  for await (const { data } of readBatches(join(dir, 'events.jsonl'), { signal })) {
    for (const event of parseRecords<SessionEvent>(data)) {
      if (event.type === 'clear') {
        usages = [];
        missingUsage = false;
        usage = undefined;
      } else if (event.type === 'run_start') {
        usages = [];
        missingUsage = false;
      } else if (event.type === 'assistant_end') {
        if (event.usage === undefined) missingUsage = true;
        else usages.push(event.usage);
      } else if (event.type === 'run_end') {
        usage = missingUsage || usages.length === 0 ? undefined : sumUsage(usages);
      }
    }
  }
  return usage;
}

export function removeLive(dir: string) {
  try {
    rmSync(join(dir, liveFile), { force: true });
  } catch {
    // This file is only a display hint.
  }
}

export async function runAsOwner(
  session: Session,
  operation: OwnerOperation,
  request?: InboxRequest,
  signal?: AbortSignal,
  handover?: { message: string; blocked: string[] },
) {
  const dir = sessionDir(session.id);
  const fd = operation === 'run' ? 3 : openSync(join(dir, 'lock'), 'a', 0o600);
  const busy = new Error('Session is busy');
  let failure: unknown;
  let published: string | undefined;
  try {
    const acquired = await ownerGate(
      dir,
      (lock) => {
        if (request) {
          const now = inbox(dir).reduce((latest, id) => {
            const prefix = /^(\d+)-/.exec(id)?.[1];
            return prefix ? Math.max(latest, Number(prefix) + 1) : latest;
          }, Date.now());
          published = `${String(now).padStart(13, '0')}-${randomUUID()}`;
          writeJsonAtomic(dir, join('inbox', published), request);
        }
        if (typeof operation === 'function' && inbox(dir).length) throw busy;
        return lock(fd, '-n');
      },
      signal,
    );
    if (!acquired) {
      if (typeof operation === 'function') throw busy;
      return published;
    }
    for (;;) {
      let transferred = false;
      let blocked: Set<string> | undefined;
      let retry = false;
      try {
        if (operation === 'run') {
          if (handover !== undefined) {
            operation = 'wake';
            throw new Error(handover.message);
          }
          await drain(session, dir);
        } else if (typeof operation === 'function') {
          const exclusive = operation;
          operation = 'wake';
          await exclusive();
        } else if (inbox(dir).length) {
          await launch(session, dir, fd);
          transferred = true; // Close our copy without unlocking the runner's.
          break;
        }
      } catch (error) {
        failure = error;
        let runId: string | undefined;
        let owesReport = false;
        try {
          const current = readStatus(dir);
          if (current.state === 'running') runId = current.runId;
          owesReport = current.owesReport === true;
        } catch {}
        removeLive(dir);
        // Include local publications already queued behind this wake in the same failure.
        if (operation === 'wake') await ownerGates.get(dir);
        blocked = new Set(handover?.blocked ?? inbox(dir)); // Don't spin on a startup failure. A new send can retry.
        handover = undefined;
        const message = (error instanceof Error ? error.message : String(error)) || 'Runner failed';
        const parentId = session.parentId;
        // Only the sender that owns the wake sees the spawn error directly.
        const canReport = parentId !== undefined && !fromParent(parentId, request?.sender);
        if (canReport && !owesReport)
          for (const id of blocked)
            try {
              const queued = parseInboxRequest(
                JSON.parse(readFileSync(join(dir, 'inbox', id), 'utf8')),
              );
              if (fromParent(parentId, queued.sender)) owesReport = true;
            } catch {}
        // Keep status and event in one synchronous stretch, and still write status if the writer fails.
        let emit: Awaited<ReturnType<typeof createEventWriter>>;
        try {
          emit = await createEventWriter(dir);
        } finally {
          writeStatus(dir, { state: 'error', message }, owesReport);
        }
        emit({ type: 'error', runId, message });
        if (canReport && owesReport) {
          try {
            await sendReport(session, message, 'error');
            writeStatus(dir, { state: 'error', message }, false);
          } catch {
            // Keep the first error and the debt in the error status if its parent cannot be reached.
          }
        }
      } finally {
        // A sender may still hold a copy of this open description. Close alone isn't release.
        if (!transferred)
          retry = await ownerGate(dir, async (lock) => {
            await lock(fd, '-u');
            return inbox(dir).some((id) => !blocked?.has(id)) && lock(fd, '-n');
          });
      }
      if (!retry) break;
    }
  } finally {
    closeSync(fd);
  }
  if (failure) throw failure;
  return published;
}

export async function fork(id: string, parentId?: string, signal?: AbortSignal): Promise<string> {
  const session = loadSession(id, parentId);
  let newId = '';
  let failure: unknown;
  await runAsOwner(
    session,
    async () => {
      try {
        const current = loadSession(session.id);
        const dir = sessionDir(current.id);
        if (readStatus(dir).state === 'running')
          throw new Error(`Cannot fork session ${current.id}: previous run was killed`);
        const { torn } = await lastRecord<SessionMessage>(join(dir, 'messages.jsonl'), signal);
        if (torn) throw new Error(`Cannot fork session ${current.id}: log is incomplete`);
        const eventsPath = join(dir, 'events.jsonl');
        if (existsSync(eventsPath) && (await lastRecord<SessionEvent>(eventsPath, signal)).torn)
          throw new Error(`Cannot fork session ${current.id}: log is incomplete`);
        newId = cloneSession(current).id;
      } catch (error) {
        // Refusals must not mark the source failed through runAsOwner's error path.
        failure = error;
      }
    },
    undefined,
    signal,
  );
  if (failure) throw failure;
  return newId;
}

export async function send(id: string, text: string, sender?: Sender, images?: ImageContent[]) {
  // A parent sender is also the scope check; a worker report has no scope.
  const session = loadSession(id, sender && sender.reason === undefined ? sender.id : undefined);
  if (typeof text !== 'string') throw new TypeError('Expected prompt text');
  if (!text.trim() && sender?.reason === undefined) {
    if (sender) throw new Error('Expected prompt text');
    return;
  }
  if (!session.model) throw new Error('Session has no model');
  const saved = images?.length
    ? saveImages({ role: 'user', content: images, timestamp: Date.now() }).content
    : undefined;
  return runAsOwner(session, 'wake', { text, sender, images: saved });
}

export async function readSessionState(
  session: Session,
  options: DirLockOptions = {},
): Promise<SessionState | undefined> {
  const dir = sessionDir(session.id);
  const reading = await readState(dir, options);
  if (!reading) return undefined;
  const { state } = reading;
  if (state !== 'idle') return state;
  const rows = await readSessionStates({ root: session.id }, options);
  if (!rows) return undefined;
  return rows.find((row) => row.session.id === session.id)?.state ?? state;
}

export async function readSessionDetails(session: Session): Promise<SessionDetails> {
  const dir = sessionDir(session.id);
  const rows = await readSessionStates({ root: session.id });
  const row = rows.find((item) => item.session.id === session.id);
  if (!row) throw unknownSession(session.id);
  const [stats, promptValue] = await Promise.all([
    sessionActivity(dir, row.pending),
    sessionPrompt(dir),
  ]);
  const status = row.state === 'error' ? readStatus(dir) : undefined;
  const error = status?.state === 'error' ? status.message : undefined;
  return {
    ...session,
    activity: stats?.activity ?? 0,
    state: row.state,
    prompt: promptValue ?? '',
    ...(error === undefined ? {} : { error }),
  };
}

export function cancel(id: string, parentId?: string) {
  const dir = sessionDir(loadSession(id, parentId).id);
  const current = readStatus(dir);
  if (current.state === 'running') writeJsonAtomic(dir, `cancel-${current.runId}`, true);
}

export async function settle(ids: string | readonly string[], parentId?: string): Promise<void> {
  const requested = typeof ids === 'string' ? [ids] : [...ids];
  if (!requested.length) throw new Error('Expected at least one session ID');
  const pending = [];
  for (const id of [...new Set(requested)].sort()) {
    const session = loadSession(id, parentId);
    if (session.parentId !== undefined)
      throw new Error(`Cannot settle worker session ${session.id}`);
    const state = await readSessionState(session);
    if (isWorking(state))
      throw new Error(`Cannot settle session ${session.id}: session is ${state}`);
    const dir = sessionDir(session.id);
    const activity = await sessionActivity(dir, inbox(dir).length > 0);
    pending.push({ id: session.id, activity: activity?.activity ?? 0 });
  }
  for (const { id, activity } of pending)
    await updateSessionMeta(id, (meta) => {
      meta.settled = activity;
    });
}

export async function listSessions(
  parentId?: string,
  {
    cwd: cwdFilter,
    state: stateFilter,
    parent: parentFilter,
    active,
    after,
    before,
    signal,
  }: ListSessionsOptions = {},
  cache?: Map<string, CachedSession>,
): Promise<SessionSummary[]> {
  const dateFiltered = after !== undefined || before !== undefined;
  const rows = await readSessionStates(
    dateFiltered ? {} : { root: parentId || parentFilter, cwd: cwdFilter },
    { signal },
    cache,
  );
  const ids = new Set(rows.map((row) => row.session.id));
  const now = Date.now();
  const activities = new Map<string, number>();
  const eventful = new Set<string>();
  const newest = new Map<string, number>();
  const summaries: SessionSummary[] = [];

  function matches({ session, state }: StateRow) {
    const { id, cwd } = session;
    return !(
      (parentId && session.parentId !== parentId) ||
      (parentFilter !== undefined && id !== parentFilter && session.parentId !== parentFilter) ||
      (cwdFilter !== undefined && cwd !== cwdFilter) ||
      (stateFilter !== undefined && !stateFilter.includes(state))
    );
  }

  for (const row of rows) {
    const { session, state, pending } = row;
    const { id } = session;
    if (!dateFiltered && !matches(row)) continue;
    const entry = cache?.get(id);
    const dir = sessionDir(id);
    let activity = entry?.activity;
    let hasEvents = entry?.hasEvents;
    if (activity === undefined || hasEvents === undefined) {
      const current = await sessionActivity(dir, pending, signal);
      if (!current) continue;
      activity = current.activity;
      hasEvents = current.hasEvents;
      if (entry) {
        entry.activity = activity;
        entry.hasEvents = hasEvents;
      }
    }
    if (hasEvents) eventful.add(id);
    const listed = hasEvents || pending || state !== 'idle' || session.title !== undefined;
    if (listed) activities.set(id, activity);
    const value = Math.max(
      newest.get(id) ?? 0,
      pending || (state !== 'idle' && state !== 'error' && state !== 'killed') ? now : activity,
    );
    newest.set(id, value);
    if (session.parentId !== undefined && ids.has(session.parentId))
      newest.set(session.parentId, Math.max(newest.get(session.parentId) ?? 0, value));
  }

  const ordered = dateFiltered ? rows.toReversed() : rows;
  for (const row of ordered) {
    const { session, state } = row;
    const { id, agent, model, cwd, title } = session;
    if (dateFiltered) {
      if (session.parentId !== undefined && ids.has(session.parentId)) {
        const inherited = newest.get(session.parentId);
        if (inherited !== undefined) newest.set(id, inherited);
      }
      const activity = newest.get(id) ?? 0;
      if ((after !== undefined && activity < after) || (before !== undefined && activity >= before))
        continue;
    }
    if (!matches(row)) continue;
    const activity = activities.get(id);
    if (activity === undefined) continue;
    const activeState = isWorking(state);
    const rowActive =
      (eventful.has(id) || state !== 'idle') &&
      (activeState || (session.parentId === undefined && session.settled !== activity));
    if (active && !rowActive) continue;
    const entry = cache?.get(id);
    let prompt = entry?.prompt;
    if (prompt === undefined) {
      prompt = await sessionPrompt(sessionDir(id), signal);
      if (prompt === undefined) continue;
      if (entry) entry.prompt = prompt;
    }
    summaries.push({
      id,
      ...(session.parentId === undefined ? {} : { parentId: session.parentId }),
      agent,
      model,
      cwd,
      activity,
      state,
      prompt,
      active: rowActive,
      ...(title === undefined ? {} : { title }),
    });
  }
  return summaries.sort(compareSessions(parentFilter));
}

/** Yields all items of a round without I/O between them, so the whole round can be applied together. */
export async function* streamSessions(
  parentId: string | undefined,
  options: ListSessionsOptions,
): AsyncGenerator<SessionListUpdate, void, void> {
  const { signal } = options;
  const cache = new Map<string, CachedSession>();
  let last: Map<string, SessionSummary> | undefined;
  while (!signal?.aborted) {
    try {
      const sessions = await listSessions(parentId, options, cache);
      const current = new Map(sessions.map((row) => [row.id, row]));
      const changed = sessions.filter((row) => !isDeepStrictEqual(last?.get(row.id), row));
      const removed = last ? [...last.keys()].filter((id) => !current.has(id)) : [];
      last = current;
      for (const row of changed) yield row;
      for (const id of removed) yield { id, removed: true };
    } catch (error) {
      if (signal?.aborted) return;
      if (last === undefined) throw error;
    }
    await sleep(watchPollMs, undefined, { signal }).catch(() => {});
  }
}

export async function wait(id: string, parentId?: string, signal?: AbortSignal) {
  const session = await readSession(id, parentId, signal);
  const dir = sessionDir(session.id);
  try {
    for (;;) {
      while ((await observe(dir, signal)) === false) await sleep(50, undefined, { signal });
      const first = await snapshot(session, signal);
      const second = first.state === 'idle' ? await snapshot(session, signal) : undefined;
      const quiet =
        second?.state === 'idle' &&
        JSON.stringify(first.markers) === JSON.stringify(second.markers);
      if (quiet) {
        const expected = second.markers.find((entry) => entry.id === id)?.marker;
        if ((await observe(dir, signal, expected)) !== false) return;
      }
      await sleep(quiet ? 50 : 500, undefined, { signal });
    }
  } catch (error) {
    if (isMissing(error)) throw unknownSession(id);
    throw error;
  }
}

export async function result(
  id: string,
  parentId?: string,
  signal?: AbortSignal,
): Promise<SessionResult> {
  const session = await readSession(id, parentId, signal);
  const dir = sessionDir(session.id);
  const record = await observe(dir, signal);
  if (record === false) throw new Error('Session is busy');
  const text = record ? contentText(record.content) : '';
  if (!record || !text.trim()) throw new Error('No final answer');
  const usage = await lastRunUsage(dir, signal);
  return {
    text,
    stopReason: record.stopReason,
    model: `${record.provider}/${record.model}`,
    ...(usage === undefined ? {} : { usage }),
    id: session.id,
  };
}

export async function* readTranscript(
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
  let live: LiveBlock[] = [];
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
      if (prompts.map(({ id }) => id).join() !== queued.map(({ id }) => id).join()) {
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
