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

// Probe only sessions that claim to be running, and close the probe before releasing the gate.
function readState(dir: string): { state: SessionState; pending: boolean } {
  const initial = readStatus(dir);
  if (initial.state !== 'running') {
    const pending = inbox(dir).length > 0;
    return { state: deriveState(initial, pending), pending };
  }
  return withDirLock(dir, (lock): { state: SessionState; pending: boolean } => {
    const current = readStatus(dir);
    const pending = inbox(dir).length > 0;
    if (current.state !== 'running') return { state: deriveState(current, pending), pending };
    const fd = openLock(dir);
    try {
      if (fd === undefined || lock(fd, '-n')) return { state: 'error', pending };
      return { state: 'running', pending };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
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
      }
    }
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
    }
    const last = agent.state.messages.at(-1);
    if (!last) throw new Error('Missing final message');
    const stopReason = last.role === 'assistant' ? last.stopReason : undefined;
    emit({ type: 'run_end', runId, stopReason });
    // Only a committed delegation requests a report. Replies and ordinary sends don't.
    if (reportTo) {
      const reason = stopReason && stopReason !== 'toolUse' ? stopReason : 'error';
      const text = reason === 'stop' || reason === 'length' ? contentText(last.content) : '';
      const report = `[worker ${session.id} ${reason}] ${text.slice(0, 2000)}${text.length > 2000 ? '…' : ''}`;
      await send(reportTo, report.trimEnd());
    }
  }
  writeJsonAtomic(dir, 'status.json', { state: 'idle' });
}

export async function runAsOwner(
  session: Session,
  operation: 'run' | 'clear' | 'wake',
  request?: { requestId: string; data: InboxRequest },
) {
  const dir = sessionDir(session.id);
  const fd = operation === 'run' ? 3 : openSync(join(dir, 'lock'), 'a', 0o600);
  const busy = new Error('Session is busy');
  let failure: unknown;
  try {
    const acquired = withDirLock(dir, (lock) => {
      if (request) writeJsonAtomic(dir, join('inbox', request.requestId), request.data);
      if (operation === 'clear' && inbox(dir).length) throw busy;
      return lock(fd, '-n');
    });
    if (!acquired) {
      if (operation === 'clear') throw busy;
      return;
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
          emit({ type: 'clear' });
          writeJsonAtomic(dir, 'status.json', { state: 'idle' });
        } else if (inbox(dir).length) {
          await launch(session, dir, fd);
          transferred = true; // Close our copy without unlocking the runner's.
          break;
        }
      } catch (error) {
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
            const text = message.slice(0, 2000);
            const report = `[worker ${session.id} error] ${text}${message.length > 2000 ? '…' : ''}`;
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
}

export async function send(id: string, text: string, parentId?: string) {
  const session = loadSession(id, parentId);
  if (typeof text !== 'string') throw new TypeError('Expected prompt text');
  if (!text.trim()) return;
  if (!session.model) throw new Error('Select a model when creating the session');
  const requestId = `${Date.now()}-${randomUUID()}`;
  await runAsOwner(session, 'wake', { requestId, data: { text, parentId } });
  return requestId;
}

export function interrupt(id: string, parentId?: string) {
  const dir = sessionDir(loadSession(id, parentId).id);
  const current = readStatus(dir);
  if (current.state === 'running') writeJsonAtomic(dir, `interrupt-${current.runId}`, true);
}

export function clear(id: string, parentId?: string) {
  return runAsOwner(loadSession(id, parentId), 'clear');
}

export function listSessions(
  parentId?: string,
  {
    cwd: cwdFilter,
    state: stateFilter,
    parent: parentFilter,
  }: { cwd?: string; state?: readonly SessionState[]; parent?: string } = {},
): SessionSummary[] {
  const waiting = new Set<string>();
  return loadSessions()
    .flatMap((session): SessionSummary[] => {
      const { id, agent, cwd } = session;
      const dir = sessionDir(id);
      try {
        const { state: current, pending } = readState(dir);
        if (session.parentId && (current === 'running' || current === 'pending'))
          waiting.add(session.parentId);
        const state = current === 'idle' && waiting.has(id) ? 'waiting' : current;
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
  const dir = sessionDir(loadSession(id, parentId).id);
  try {
    while (observe(dir) === false) await sleep(50);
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
