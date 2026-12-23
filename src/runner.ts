import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentEvent, AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { isMissing } from './config.ts';
import { type Lock, withDirLock } from './lock.ts';
import { createEventWriter, firstRecord, lastRecord } from './log.ts';
import {
  clearProviderData,
  type InboxRequest,
  idPattern,
  loadSession,
  type RequestMessage,
  readStatus,
  type Session,
  type SessionMessage,
  type SessionState,
  type SessionStatus,
  type SessionSummary,
  sessionDir,
  sessionsDir,
  writeJsonAtomic,
} from './session.ts';
import { capText } from './truncate.ts';

const thinkingFile = 'thinking.json';

function removeThinking(dir: string) {
  try {
    rmSync(join(dir, thinkingFile), { force: true });
  } catch {
    // This file is only a display hint.
  }
}

function inbox(dir: string) {
  return readdirSync(join(dir, 'inbox')).sort();
}

function openLock(dir: string) {
  try {
    return openSync(join(dir, 'lock'), 'r');
  } catch (error) {
    // Fresh sessions have no lock.
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function observe(dir: string) {
  return withDirLock(dir, (lock) => {
    const fd = openLock(dir);
    try {
      if (fd !== undefined && !lock(fd, '-n')) return false;
      const current = readStatus(dir);
      if (current.state === 'error') throw new Error(current.message || 'Runner failed');
      if (current.state === 'running') throw new Error('Runner stopped unexpectedly');
      if (inbox(dir).length) throw new Error('Pending requests without a runner');
      const { record, torn } = lastRecord<SessionMessage>(join(dir, 'messages.jsonl'));
      if (torn || (record && record.role !== 'assistant'))
        throw new Error('Incomplete conversation');
      if (!record) return;
      if (record.stopReason === 'error') throw new Error(record.errorMessage || 'Model failed');
      if (record.stopReason === 'aborted') throw new Error('Run interrupted');
      if (record.stopReason !== 'stop' && record.stopReason !== 'length')
        throw new Error('Incomplete answer');
      return record;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
}

function deriveState(current: SessionStatus, pending: boolean): SessionState {
  return pending && current.state === 'idle' ? 'pending' : current.state;
}

function deriveWaiting(state: SessionState, workersActive: boolean): SessionState {
  return state === 'idle' && workersActive ? 'waiting' : state;
}

type StateReading = { state: SessionState; pending: boolean; owned: boolean };
type StateOptions = { nonblocking?: boolean };

// Probe running sessions and non-empty inboxes, and close the probe before releasing the gate.
function readState(dir: string, options?: StateOptions): StateReading | undefined {
  const initial = readStatus(dir);
  const pending = initial.state !== 'running' && inbox(dir).length > 0;
  if (initial.state !== 'running' && (!pending || initial.state === 'error'))
    return { state: deriveState(initial, pending), pending, owned: false };
  return withDirLock(
    dir,
    (lock): StateReading => {
      const current = readStatus(dir);
      const pending = inbox(dir).length > 0;
      const state = deriveState(current, pending);
      if (state === 'idle' || state === 'error') return { state, pending, owned: false };
      const fd = openLock(dir);
      try {
        const owned = fd !== undefined && !lock(fd, '-n');
        return { state: current.state === 'running' && !owned ? 'error' : state, pending, owned };
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
    options ?? {},
  );
}

function disappeared(error: unknown, id: string) {
  return isMissing(error) || (error instanceof Error && error.message === `Unknown session: ${id}`);
}

function withSessionLock<T>(session: Session, action: (dir: string, fd: number, lock: Lock) => T) {
  const dir = sessionDir(session.id);
  return withDirLock(dir, (lock) => {
    const fd = openSync(join(dir, 'lock'), 'a', 0o600);
    try {
      return action(dir, fd, lock);
    } finally {
      closeSync(fd);
    }
  });
}

function loadSessions(root?: Session): Session[] {
  let names: string[];
  try {
    names = readdirSync(sessionsDir());
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const sessions = names
    .filter((name) => idPattern.test(name))
    .flatMap((id) => {
      try {
        return [loadSession(id)];
      } catch (error) {
        if (disappeared(error, id)) return [];
        throw error;
      }
    });
  const ids = new Set(sessions.map((session) => session.id));
  const children = new Map<string | undefined, Session[]>();
  for (const session of sessions) {
    const parent = session.parentId && ids.has(session.parentId) ? session.parentId : undefined;
    const siblings = children.get(parent) ?? [];
    siblings.push(session);
    children.set(parent, siblings);
  }

  // Read workers before parents so a report cannot arrive after a parent looks idle.
  const ordered: Session[] = [];
  const visit = (session: Session) => {
    for (const child of children.get(session.id) ?? []) visit(child);
    ordered.push(session);
  };
  for (const session of root ? [root] : (children.get(undefined) ?? [])) visit(session);
  return ordered;
}

type StateRow = { session: Session; state: SessionState; pending: boolean };
type StateSnapshot = { rows: StateRow[]; activeWorkers: Set<string> };

function readSessionStates(root?: Session): StateSnapshot;
function readSessionStates(
  root: Session | undefined,
  options: StateOptions | undefined,
): StateSnapshot | undefined;
function readSessionStates(root?: Session, options?: StateOptions): StateSnapshot | undefined {
  const rows: StateRow[] = [];
  const activeWorkers = new Set<string>();
  for (const session of loadSessions(root)) {
    try {
      const reading = readState(sessionDir(session.id), options);
      if (!reading) return undefined;
      const { state: current, pending, owned } = reading;
      const active = current !== 'error' && (owned || activeWorkers.has(session.id));
      const state = deriveWaiting(current, active);
      rows.push({ session, state, pending });
      if (session.parentId && active) activeWorkers.add(session.parentId);
    } catch (error) {
      if (!disappeared(error, session.id)) throw error;
    }
  }
  return { rows, activeWorkers };
}

export function readSessionState(session: Session): SessionState;
export function readSessionState(
  session: Session,
  options: StateOptions | undefined,
): SessionState | undefined;
export function readSessionState(
  session: Session,
  options?: StateOptions,
): SessionState | undefined {
  const dir = sessionDir(session.id);
  const reading = readState(dir, options);
  if (!reading) return undefined;
  const { state } = reading;
  if (state !== 'idle') return state;
  const snapshot = readSessionStates(session, options);
  if (!snapshot) return undefined;
  return snapshot.rows.find((row) => row.session.id === session.id)?.state ?? state;
}

function snapshot(root: Session) {
  try {
    const { rows } = readSessionStates(root);
    const byId = new Map(rows.map((row) => [row.session.id, row]));
    const markers = rows
      .flatMap((row) => {
        let current = row;
        while (current.session.id !== root.id) {
          const parent = current.session.parentId ? byId.get(current.session.parentId) : undefined;
          if (!parent || parent.state === 'error') return [];
          current = parent;
        }
        const dir = sessionDir(row.session.id);
        const events = statSync(join(dir, 'events.jsonl'));
        return [
          {
            id: row.session.id,
            // Runs and clear append events; inbox IDs mark queued requests; state marks crashes.
            marker: JSON.stringify([row.state, events.size, events.mtimeMs, inbox(dir)]),
          },
        ];
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    return { state: byId.get(root.id)?.state, markers };
  } catch (error) {
    // A disappeared worker invalidates this snapshot; the root is checked by observe on retry.
    if (isMissing(error)) return { state: undefined, markers: [] };
    throw error;
  }
}

// Launch, drain, ownership and delivery recurse through parent reports; keep this cluster together.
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
    closeSync(log);
  }
}

function requestIdOf(message: AgentMessage) {
  if (message.role === 'user' && 'requestId' in message && typeof message.requestId === 'string')
    return message.requestId;
}

async function drain(session: Session, dir: string) {
  removeThinking(dir);
  const { getRuntime } = await import('./extensions.ts');
  const runtime = await getRuntime();
  const emit = createEventWriter(dir);
  const previous = readStatus(dir);
  if (previous.state === 'running') {
    emit({
      type: 'error',
      runId: previous.runId,
      message: 'Runner stopped unexpectedly; previous effects are uncertain',
    });
  }
  const { createAgent } = await import('./agent.ts');
  let activeRunId: string | undefined;
  let currentThinking = '';
  let writtenThinking = '';
  const flushThinking = () => {
    if (activeRunId === undefined || currentThinking === writtenThinking) return;
    const text = currentThinking;
    writtenThinking = text;
    try {
      if (text) writeJsonAtomic(dir, thinkingFile, { runId: activeRunId, text });
      else rmSync(join(dir, thinkingFile), { force: true });
    } catch {
      // Display failures must not fail the run.
    }
  };
  let reportTo: string | undefined;
  const agent = await createAgent(session, runtime, onEvent);
  const path = (id: string) => join(dir, 'inbox', id);
  const committed = new Set(agent.state.messages.map(requestIdOf));
  for (const id of inbox(dir)) {
    if (committed.has(id)) unlinkSync(path(id));
  }

  function request(requestId: string): RequestMessage {
    const { text, parentId }: InboxRequest = JSON.parse(readFileSync(path(requestId), 'utf8'));
    if (typeof text !== 'string') throw new TypeError('Expected prompt text');
    const message: RequestMessage = {
      role: 'user',
      content: [{ type: 'text', text }],
      requestId,
      timestamp: Date.now(),
    };
    if (parentId && parentId === session.parentId) message.parentId = parentId;
    return message;
  }

  function onEvent(event: AgentEvent) {
    const { type } = event;
    if (type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (
        update.type === 'thinking_start' ||
        update.type === 'thinking_delta' ||
        update.type === 'thinking_end'
      ) {
        const block = update.partial.content[update.contentIndex];
        const redacted = block?.type === 'thinking' && block.redacted === true;
        if (update.type === 'thinking_start') {
          currentThinking = '';
        } else if (update.type === 'thinking_delta') {
          currentThinking = redacted ? '' : currentThinking + update.delta;
        } else {
          currentThinking = redacted ? '' : update.content;
        }
      } else if (
        update.type === 'text_start' ||
        update.type === 'text_delta' ||
        update.type === 'text_end'
      ) {
        currentThinking = '';
      }
    }
    if (type === 'message_end' && event.message.role === 'user') {
      const { message } = event;
      const requestId = requestIdOf(message);
      if (!requestId) throw new Error('Missing request ID');
      // createAgent's earlier listener has committed this exact ID to messages.jsonl.
      unlinkSync(path(requestId));
      if ('parentId' in message && message.parentId === session.parentId)
        reportTo ||= session.parentId;
      emit({ type: 'user', requestId, text: contentText(message.content) });
    } else if (type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      emit({ type: 'text_delta', delta: event.assistantMessageEvent.delta });
    } else if (type === 'message_end' && event.message.role === 'assistant') {
      const { message } = event;
      if (
        message.stopReason === 'error' ||
        message.stopReason === 'aborted' ||
        contentText(message.content)
      )
        currentThinking = '';
      emit({ type: 'assistant_end', stopReason: message.stopReason });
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
    const [first] = inbox(dir);
    if (!first) break;
    const runId = randomUUID();
    const cancel = join(dir, `interrupt-${runId}`);
    const queued = new Set([first]);
    let failure: unknown;
    function poll() {
      if (agent.signal?.aborted) return;
      try {
        if (existsSync(cancel)) {
          currentThinking = '';
          agent.clearAllQueues();
          agent.abort();
          emit({ type: 'interrupt', runId });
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
        flushThinking();
      }
    }
    activeRunId = runId;
    currentThinking = '';
    writtenThinking = '';
    removeThinking(dir);
    writeJsonAtomic(dir, 'status.json', { state: 'running', runId, pid: process.pid });
    emit({ type: 'run_start', runId });
    reportTo = undefined;
    const unsubscribe = agent.subscribe(({ type }) => {
      if (type === 'turn_end') poll();
    });
    const timer = setInterval(poll, 25);
    try {
      await agent.prompt(request(first));
      if (failure) throw failure;
      if (existsSync(path(first)))
        throw new Error(agent.state.errorMessage || 'Input was not committed');
    } finally {
      clearInterval(timer);
      unsubscribe();
      // Pi may have finished its last queue poll, or aborted without draining.
      agent.clearAllQueues();
      rmSync(cancel, { force: true });
      currentThinking = '';
      flushThinking();
      activeRunId = undefined;
    }
    const last = agent.state.messages.at(-1);
    if (!last) throw new Error('Missing final message');
    const stopReason = last.role === 'assistant' ? last.stopReason : undefined;
    emit({ type: 'run_end', runId, stopReason });
    // Only a committed delegation requests a report. Replies and ordinary sends don't.
    if (reportTo) {
      const reason = stopReason && stopReason !== 'toolUse' ? stopReason : 'error';
      const text = reason === 'stop' || reason === 'length' ? contentText(last.content) : '';
      const report = capText(`[worker ${session.id} ${reason}] ${text}`).trimEnd();
      await send(reportTo, report);
    }
  }
  writeJsonAtomic(dir, 'status.json', { state: 'idle' });
}

export async function runAsOwner(
  session: Session,
  operation: 'run' | 'clear' | 'wake',
  request?: { data: InboxRequest },
) {
  const dir = sessionDir(session.id);
  const fd = operation === 'run' ? 3 : openSync(join(dir, 'lock'), 'a', 0o600);
  const busy = new Error('Session is busy');
  let failure: unknown;
  let published: string | undefined;
  try {
    const acquired = withDirLock(dir, (lock) => {
      if (request) {
        const now = inbox(dir).reduce((latest, id) => {
          const prefix = /^(\d+)-/.exec(id)?.[1];
          return prefix ? Math.max(latest, Number(prefix) + 1) : latest;
        }, Date.now());
        published = `${String(now).padStart(13, '0')}-${randomUUID()}`;
        writeJsonAtomic(dir, join('inbox', published), request.data);
      }
      if (operation === 'clear' && inbox(dir).length) throw busy;
      return lock(fd, '-n');
    });
    if (!acquired) {
      if (operation === 'clear') throw busy;
      return published;
    }
    for (;;) {
      let transferred = false;
      let blocked: Set<string> | undefined;
      let retry = false;
      try {
        if (operation === 'run') {
          await drain(session, dir);
        } else if (operation === 'clear') {
          operation = 'wake';
          clearProviderData(session.id);
          const emit = createEventWriter(dir);
          truncateSync(join(dir, 'messages.jsonl'));
          rmSync(join(dir, 'compaction.json'), { force: true });
          removeThinking(dir);
          emit({ type: 'clear' });
          writeJsonAtomic(dir, 'status.json', { state: 'idle' });
        } else if (inbox(dir).length) {
          await launch(session, dir, fd);
          transferred = true; // Close our copy without unlocking the runner's.
          break;
        }
      } catch (error) {
        removeThinking(dir);
        failure = error;
        blocked = new Set(inbox(dir)); // Don't spin on a startup failure. A new send can retry.
        const message = error instanceof Error ? error.message : String(error);
        writeJsonAtomic(dir, 'status.json', { state: 'error', message });
        createEventWriter(dir)({ type: 'error', message });
        const parentId = session.parentId;
        // Only the sender that owns the wake sees the spawn error directly.
        if (parentId && !request?.data.parentId) {
          for (const id of blocked) {
            let queued: InboxRequest;
            try {
              queued = JSON.parse(readFileSync(join(dir, 'inbox', id), 'utf8')) as InboxRequest;
            } catch {
              continue;
            }
            if (queued.parentId !== parentId) continue;
            const report = capText(`[worker ${session.id} error] ${message}`);
            try {
              await send(parentId, report);
            } catch {
              // Keep the worker's startup error if its parent cannot be reached.
            }
            break;
          }
        }
      } finally {
        // A sender may still hold a copy of this open description. Close alone isn't release.
        if (!transferred)
          retry = withDirLock(dir, (lock) => {
            lock(fd, '-u');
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

export async function send(id: string, text: string, parentId?: string) {
  const session = loadSession(id, parentId);
  if (typeof text !== 'string') throw new TypeError('Expected prompt text');
  if (!text.trim()) return;
  if (!session.model) throw new Error('Select a model when creating the session');
  return runAsOwner(session, 'wake', { data: { text, parentId } });
}

export function interrupt(id: string, parentId?: string) {
  const dir = sessionDir(loadSession(id, parentId).id);
  const current = readStatus(dir);
  if (current.state === 'running') writeJsonAtomic(dir, `interrupt-${current.runId}`, true);
}

export async function clear(id: string, parentId?: string): Promise<void> {
  await runAsOwner(loadSession(id, parentId), 'clear');
}

export function listSessions(
  parentId?: string,
  {
    cwd: cwdFilter,
    state: stateFilter,
    parent: parentFilter,
  }: { cwd?: string; state?: readonly SessionState[]; parent?: string } = {},
): SessionSummary[] {
  return readSessionStates()
    .rows.flatMap(({ session, state, pending }): SessionSummary[] => {
      const { id, agent, cwd } = session;
      const dir = sessionDir(id);
      try {
        if (
          (parentId && session.parentId !== parentId) ||
          (parentFilter !== undefined && session.parentId !== parentFilter) ||
          (cwdFilter !== undefined && cwd !== cwdFilter) ||
          (stateFilter !== undefined && !stateFilter.includes(state))
        )
          return [];

        const mtime = (name: string) => statSync(join(dir, name)).mtimeMs;
        const activity = Math.max(
          mtime('status.json'),
          mtime('events.jsonl'),
          pending ? mtime('inbox') : 0,
        );
        // The agent omits system messages, so each conversation starts with the user.
        const first = firstRecord(join(dir, 'messages.jsonl'));
        const prompt = first?.role === 'user' ? contentText(first.content) : '';
        return [
          {
            id,
            ...(session.parentId === undefined ? {} : { parentId: session.parentId }),
            agent,
            cwd,
            activity,
            state,
            prompt,
          },
        ];
      } catch (error) {
        if (disappeared(error, session.id)) return [];
        throw error;
      }
    })
    .sort((a, b) => b.activity - a.activity || a.id.localeCompare(b.id));
}

export function rm(id: string, parentId?: string): void {
  const ordered = loadSessions(loadSession(id, parentId));
  for (const session of ordered) {
    const busy = withSessionLock(session, (_dir, fd, lock) => !lock(fd, '-n'));
    if (busy) throw new Error(`Session is busy: ${session.id}`);
  }
  // Workers already deleted stay deleted if a later session turns out to be busy.
  for (const session of ordered) {
    const hidden = join(sessionsDir(), `.${session.id}`);
    withSessionLock(session, (dir, fd, lock) => {
      if (!lock(fd, '-n')) throw new Error(`Session is busy: ${session.id}`);
      renameSync(dir, hidden);
    });
    rmSync(hidden, { recursive: true, force: true });
    clearProviderData(session.id);
  }
}

export async function wait(id: string, parentId?: string) {
  const session = loadSession(id, parentId);
  const dir = sessionDir(session.id);
  try {
    for (;;) {
      while (observe(dir) === false) await sleep(50);
      const first = snapshot(session);
      const second = first.state === 'idle' ? snapshot(session) : undefined;
      const quiet =
        second?.state === 'idle' &&
        JSON.stringify(first.markers) === JSON.stringify(second.markers);
      if (quiet && observe(dir) !== false) return;
      await sleep(quiet ? 50 : 500);
    }
  } catch (error) {
    if (isMissing(error)) throw new Error(`Unknown session: ${id}`);
    throw error;
  }
}

export function last(id: string, parentId?: string) {
  const record = observe(sessionDir(loadSession(id, parentId).id));
  if (record === false) throw new Error('Session is busy');
  const text = contentText(record?.content ?? []);
  if (!text.trim()) throw new Error('No final answer');
  return text;
}
