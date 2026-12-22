import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentEvent, AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  eventLog,
  firstRecord,
  type InboxRequest,
  idPattern,
  lastRecord,
  loadSession,
  missing,
  publish,
  type RequestMessage,
  type Session,
  type SessionMessage,
  type SessionState,
  type SessionStatus,
  type SessionSummary,
  sessionDir,
  sessions,
  status,
} from './session.ts';

function inbox(dir: string) {
  return readdirSync(join(dir, 'inbox')).sort();
}

export async function send(
  id: string,
  text: string,
  { parentId }: Pick<InboxRequest, 'parentId'> = {},
) {
  const session = loadSession(id, parentId);
  if (typeof text !== 'string') throw new TypeError('Expected prompt text');
  if (!text.trim()) return;
  if (!session.model) throw new Error('Select a model when creating the session');
  const requestId = `${Date.now()}-${randomUUID()}`;
  await own(session, 'wake', { requestId, data: { text, parentId } });
  return requestId;
}

export function interrupt(id: string, parentId?: string) {
  const dir = sessionDir(loadSession(id, parentId).id);
  const current = status(dir);
  if (current.state === 'running') publish(dir, `interrupt-${current.runId}`, true);
}

export function clear(id: string, parentId?: string) {
  return own(loadSession(id, parentId), 'clear');
}

type Lock = (fd: number, flag: '-n' | '-u') => boolean;

function flock(flag: '-x' | '-n' | '-u', ...fds: number[]) {
  const child = spawnSync('flock', [flag, '3'], { stdio: ['ignore', 'ignore', 'pipe', ...fds] });
  if (child.error) throw new Error(`flock ${flag}: ${child.error.message}`, { cause: child.error });
  if (child.status === 1 && flag === '-n') return false;
  if (child.status !== 0)
    throw new Error(`flock: ${child.stderr.toString().trim() || child.signal || child.status}`);
  return true;
}

// Keep this synchronous: a probe must never look like a runner to a sender.
function gated<T>(dir: string, check: (lock: Lock) => T) {
  const gate = openSync(dir, 'r');
  try {
    flock('-x', gate);
    // A helper surviving its parent must keep the gate for as long as it holds the probe.
    return check((fd, flag) => flock(flag, fd, gate));
  } finally {
    closeSync(gate);
  }
}

function observe(dir: string) {
  return gated(dir, (lock) => {
    let fd: number | undefined;
    try {
      fd = openSync(join(dir, 'lock'), 'r');
    } catch (error) {
      // Fresh sessions have no lock.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    try {
      if (fd !== undefined && !lock(fd, '-n')) return false;
      const current = status(dir);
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
  const initial = status(dir);
  if (initial.state !== 'running') {
    const pending = inbox(dir).length > 0;
    return { state: deriveState(initial, pending), pending };
  }
  return gated(dir, (lock): { state: SessionState; pending: boolean } => {
    const current = status(dir);
    const pending = inbox(dir).length > 0;
    if (current.state !== 'running') return { state: deriveState(current, pending), pending };
    let fd: number | undefined;
    try {
      try {
        fd = openSync(join(dir, 'lock'), 'r');
      } catch (error) {
        // Fresh sessions have no lock.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
      if (fd === undefined || lock(fd, '-n')) return { state: 'error', pending };
      return { state: 'running', pending };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
}

function disappeared(error: unknown, id: string) {
  return missing(error) || (error instanceof Error && error.message === `Unknown session: ${id}`);
}

function withSessionLock<T>(session: Session, action: (dir: string, fd: number, lock: Lock) => T) {
  const dir = sessionDir(session.id);
  return gated(dir, (lock) => {
    const fd = openSync(join(dir, 'lock'), 'a', 0o600);
    try {
      return action(dir, fd, lock);
    } finally {
      closeSync(fd);
    }
  });
}

function loadSessions(): Session[] {
  let names: string[];
  try {
    names = readdirSync(sessions());
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  return names
    .filter((name) => idPattern.test(name))
    .flatMap((id) => {
      try {
        return [loadSession(id)];
      } catch (error) {
        if (disappeared(error, id)) return [];
        throw error;
      }
    });
}

export function listSessions(
  parentId?: string,
  {
    cwd: cwdFilter,
    state: stateFilter,
    parentId: parentFilter,
  }: { cwd?: string; state?: readonly SessionState[]; parentId?: string } = {},
): SessionSummary[] {
  const loaded = loadSessions();
  const byId = new Map(loaded.map((session) => [session.id, session]));
  const depth = (session: Session) => {
    let depth = 0;
    const seen = new Set<string>();
    let owner = session.parentId;
    while (owner !== undefined && !seen.has(owner)) {
      seen.add(owner);
      depth++;
      owner = byId.get(owner)?.parentId;
    }
    return depth;
  };
  const ordered = loaded
    .map((session) => ({ session, depth: depth(session) }))
    .sort((a, b) => b.depth - a.depth);
  // Read workers before parents so a report cannot arrive after a parent looks idle.
  const states = ordered.flatMap(({ session }) => {
    const dir = sessionDir(session.id);
    try {
      return [{ session, dir, ...readState(dir) }];
    } catch (error) {
      if (disappeared(error, session.id)) return [];
      throw error;
    }
  });
  const waiting = new Set<string>();
  for (const { session, state } of states) {
    if (session.parentId && (state === 'running' || state === 'pending'))
      waiting.add(session.parentId);
  }
  const derived = states.map(({ session, dir, state, pending }) => ({
    session,
    dir,
    pending,
    state: state === 'idle' && waiting.has(session.id) ? ('waiting' as const) : state,
  }));
  return derived
    .filter(
      ({ session, state }) =>
        (!parentId || session.parentId === parentId) &&
        (parentFilter === undefined || session.parentId === parentFilter) &&
        (cwdFilter === undefined || session.cwd === cwdFilter) &&
        (stateFilter === undefined || stateFilter.includes(state)),
    )
    .flatMap(({ session, dir, state, pending }) => {
      try {
        const { id, agent, cwd, parentId } = session;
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
        return [
          {
            id,
            ...(parentId === undefined ? {} : { parentId }),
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

export async function rm(id: string, parentId?: string) {
  const target = loadSession(id, parentId);
  const byId = new Map(loadSessions().map((session) => [session.id, session]));
  const root = byId.get(target.id);
  if (!root) throw new Error(`Unknown session: ${id}`);
  const children = new Map<string, Session[]>();
  for (const session of byId.values()) {
    if (!session.parentId || session.parentId === session.id) continue;
    const list = children.get(session.parentId);
    if (list) list.push(session);
    else children.set(session.parentId, [session]);
  }
  const ordered: Session[] = [];
  const seen = new Set<string>();
  const visit = (session: Session) => {
    if (seen.has(session.id)) return;
    seen.add(session.id);
    for (const child of children.get(session.id) ?? []) visit(child);
    ordered.push(session);
  };
  visit(root);
  const step = (session: Session, action: () => void) => {
    try {
      action();
    } catch (error) {
      if (!disappeared(error, session.id)) throw error;
      if (session.id === target.id) throw new Error(`Unknown session: ${id}`);
    }
  };
  for (const session of ordered) {
    step(session, () => {
      const busy = withSessionLock(session, (_dir, fd, lock) => !lock(fd, '-n'));
      if (busy) throw new Error(`Session is busy: ${session.id}`);
    });
  }
  // Workers already deleted stay deleted if a later session turns out to be busy.
  for (const session of ordered) {
    step(session, () => {
      const hidden = join(sessions(), `.${session.id}`);
      withSessionLock(session, (dir, fd, lock) => {
        if (!lock(fd, '-n')) throw new Error(`Session is busy: ${session.id}`);
        renameSync(dir, hidden);
      });
      rmSync(hidden, { recursive: true, force: true });
    });
  }
}

export async function wait(id: string, parentId?: string) {
  const dir = sessionDir(loadSession(id, parentId).id);
  try {
    while (observe(dir) === false) await sleep(50);
  } catch (error) {
    if (missing(error)) throw new Error(`Unknown session: ${id}`);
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

async function launch(session: Session, dir: string, fd: number) {
  const log = openSync(join(dir, 'runner.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [import.meta.filename, session.id], {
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

async function own(
  session: Session,
  operation: 'run' | 'clear' | 'wake',
  request?: { requestId: string; data: InboxRequest },
) {
  const dir = sessionDir(session.id);
  const lockPath = join(dir, 'lock');
  if (operation === 'run' && readlinkSync('/proc/self/fd/3') !== realpathSync(lockPath)) {
    throw new Error('Runner must inherit the session lock');
  }
  const fd = operation === 'run' ? 3 : openSync(lockPath, 'a', 0o600);
  const busy = new Error('Session is busy');
  let failure: unknown;
  try {
    const acquired = gated(dir, (lock) => {
      if (request) publish(dir, join('inbox', request.requestId), request.data);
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
          const emit = eventLog(dir);
          truncateSync(join(dir, 'messages.jsonl'));
          emit('clear');
          publish(dir, 'status.json', { state: 'idle' });
        } else if (inbox(dir).length) {
          await launch(session, dir, fd);
          transferred = true; // Close our copy without unlocking the runner's.
          break;
        }
      } catch (error) {
        failure = error;
        blocked = new Set(inbox(dir)); // Don't spin on a startup failure. A new send can retry.
        const message = error instanceof Error ? error.message : String(error);
        publish(dir, 'status.json', { state: 'error', message });
        eventLog(dir)('error', { message });
      } finally {
        // A sender may still hold a copy of this open description. Close alone isn't release.
        if (!transferred)
          retry = gated(dir, (lock) => {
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

function requestIdOf(message: AgentMessage) {
  if (message.role === 'user' && 'requestId' in message && typeof message.requestId === 'string')
    return message.requestId;
}

async function drain(session: Session, dir: string) {
  const emit = eventLog(dir);
  const previous = status(dir);
  if (previous.state === 'running') {
    emit('error', {
      runId: previous.runId,
      message: 'Runner stopped unexpectedly; previous effects are uncertain',
    });
  }
  const { createAgent } = await import('./agent.ts');
  let reportTo: string | undefined;
  const agent = await createAgent(session, onEvent);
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
      emit('user', { requestId, text: contentText(message.content) });
    } else if (type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      emit('text_delta', { delta: event.assistantMessageEvent.delta });
    } else if (type === 'message_end' && event.message.role === 'assistant') {
      const { message } = event;
      emit('assistant_end', { stopReason: message.stopReason });
      if (message.stopReason === 'error')
        emit('error', { message: message.errorMessage || 'Model failed' });
    } else if (type === 'tool_execution_start') {
      emit(type, { toolName: event.toolName, toolCallId: event.toolCallId });
    } else if (type === 'tool_execution_end') {
      const { toolName, toolCallId, isError } = event;
      const result: AgentToolResult<unknown> = event.result;
      const error = isError
        ? result.content?.find((c) => c.type === 'text')?.text.slice(0, 500)
        : undefined;
      emit(type, { toolName, toolCallId, isError, error });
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
          emit('interrupt', { runId });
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
    publish(dir, 'status.json', { state: 'running', runId, pid: process.pid });
    emit('run_start', { runId });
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
    emit('run_end', { runId, stopReason });
    // Only a committed delegation requests a report. Replies and ordinary sends don't.
    if (reportTo) {
      const reason = stopReason && stopReason !== 'toolUse' ? stopReason : 'error';
      const text = reason === 'stop' || reason === 'length' ? contentText(last.content) : '';
      const report = `[worker ${session.id} ${reason}] ${text.slice(0, 2000)}${text.length > 2000 ? '…' : ''}`;
      await send(reportTo, report.trimEnd());
    }
  }
  publish(dir, 'status.json', { state: 'idle' });
}

// Tools import management, which imports this module. Finish evaluation before loading the agent.
if (process.argv[1] === import.meta.filename) {
  own(loadSession(process.argv[2]), 'run').catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
