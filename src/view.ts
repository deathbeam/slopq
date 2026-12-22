import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { PipelineOptions } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import { slopq } from 'slopq';
import {
  loadSession,
  readBatches,
  records,
  type SessionEvent,
  type SessionSummary,
  sessionDir,
} from './session.ts';

// Even an escape sequence split across deltas must not reach the terminal.
export function safe(text: string) {
  return stripVTControlCharacters(text).replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu,
    '',
  );
}

export const toolName = (event: { toolName?: string }) => safe(event.toolName ?? 'tool');
export const errorText = (message?: string) => safe(message ?? 'unknown error');

function age(activity: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - activity) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

export function oneLine(field: string) {
  return field.replace(/[\t-\r\x85\u2028\u2029]/g, ' ');
}

function sessionFields({ id, agent, state, activity, cwd, prompt }: SessionSummary) {
  const subject =
    safe(oneLine(prompt))
      .trim()
      .replace(/\s+/gu, ' ')
      .match(/^.{0,80}/u)?.[0] ?? '';
  return [id, agent, state, age(activity), cwd, subject].map(oneLine);
}

export function sessionRow(session: SessionSummary) {
  return sessionFields(session).join('\t');
}

export function sessionRows(
  sessions: readonly SessionSummary[],
  terminal = Boolean(process.stdout.isTTY),
) {
  if (!terminal) return sessions.map(sessionRow);
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const children = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];
  for (const session of sessions) {
    const parent = session.parentId === undefined ? undefined : byId.get(session.parentId);
    if (!parent || parent.id === session.id) {
      roots.push(session);
      continue;
    }
    const list = children.get(parent.id);
    if (list) list.push(session);
    else children.set(parent.id, [session]);
  }
  const newest = new Map<string, number>();
  const computing = new Set<string>();
  const subtreeActivity = (session: SessionSummary): number => {
    const cached = newest.get(session.id);
    if (cached !== undefined) return cached;
    if (computing.has(session.id)) return session.activity;
    computing.add(session.id);
    let value = session.activity;
    for (const child of children.get(session.id) ?? [])
      value = Math.max(value, subtreeActivity(child));
    computing.delete(session.id);
    newest.set(session.id, value);
    return value;
  };
  for (const session of sessions) subtreeActivity(session);
  const sort = (rows: SessionSummary[]) =>
    [...rows].sort(
      (a, b) => (newest.get(b.id) ?? 0) - (newest.get(a.id) ?? 0) || a.id.localeCompare(b.id),
    );
  const cells: string[][] = [];
  const walk = (session: SessionSummary, lead: string, connector: string) => {
    const fields = sessionFields(session).map(safe);
    fields[0] = `${lead}${connector}${fields[0]}`;
    cells.push(fields);
    const nextLead = lead + (connector === '├─ ' ? '│  ' : connector === '└─ ' ? '   ' : '');
    const kids = sort(children.get(session.id) ?? []);
    for (const [index, child] of kids.entries())
      walk(child, nextLead, index === kids.length - 1 ? '└─ ' : '├─ ');
  };
  for (const root of sort(roots)) walk(root, '', '');
  const last = (cells[0]?.length ?? 0) - 1;
  const widths = cells[0]?.map((_, column) =>
    column === last ? 0 : Math.max(...cells.map((row) => visibleWidth(row[column]))),
  );
  if (!widths) return [];
  return cells.map((row) =>
    row
      .map((cell, column) =>
        column === last ? cell : `${cell}${' '.repeat(widths[column] - visibleWidth(cell) + 2)}`,
      )
      .join('')
      .trimEnd(),
  );
}

export function displayPath(path: string) {
  if (!process.stdout.isTTY) return oneLine(path);
  const text = safe(oneLine(path));
  const home = (process.env.HOME || homedir()).replace(/\/+$/, '');
  return home && `${text}/`.startsWith(`${home}/`) ? `~${text.slice(home.length)}` : text;
}

export function fileRows(files: readonly { id: string; path: string }[]) {
  const rows = files.map(({ id, path }) => ({ id: oneLine(id), path: displayPath(path) }));
  if (!process.stdout.isTTY) return rows.map(({ id, path }) => `${id}\t${path}`);
  const width = Math.max(...rows.map(({ id }) => visibleWidth(safe(id))));
  return rows.map(
    ({ id, path }) => safe(id) + ' '.repeat(width - visibleWidth(safe(id)) + 2) + path,
  );
}

function display() {
  let midLine = false;
  return (event: SessionEvent) => {
    if (event.type === 'text_delta') {
      const text = safe(event.delta);
      if (text) midLine = !text.endsWith('\n');
      return text;
    }
    const newline = midLine ? '\n' : '';
    midLine = false;
    switch (event.type) {
      case 'user':
        return `${newline}> ${safe(event.text)}\n`;
      case 'tool_execution_start':
        return `${newline}[${toolName(event)} started]\n`;
      case 'tool_execution_end': {
        const status = event.isError ? `failed: ${errorText(event.error)}` : 'done';
        return `${newline}[${toolName(event)} ${status}]\n`;
      }
      case 'error':
        return `${newline}[error] ${errorText(event.message)}\n`;
      case 'interrupt':
        return `${newline}[interrupted]\n`;
      case 'clear':
        return `${newline}[cleared]\n`;
      default:
        return newline;
    }
  };
}

export async function view(id: string, { attach = false, follow = false }) {
  const session = loadSession(id);
  if (attach && process.stdin.isTTY && process.stdout.isTTY) {
    const { interactive } = await import('./tui.ts');
    return interactive(session);
  }
  const path = join(sessionDir(id), 'events.jsonl');
  const render = attach && display();
  const input = attach ? createInterface({ input: process.stdin }) : undefined;
  let reading = attach;
  input?.once('close', () => {
    reading = false;
  });
  if (input && process.stdin.isTTY) {
    input.on('line', (line) =>
      slopq
        .send(id, line)
        .catch((error: unknown) =>
          console.error(`slopq: ${errorText(error instanceof Error ? error.message : undefined)}`),
        ),
    );
  }
  try {
    await pipeline(async function* ({ signal }: PipelineOptions = {}) {
      const more = () => follow || reading;
      for await (const { data } of readBatches(path, { follow: more, signal })) {
        yield render ? records<SessionEvent>(data).map(render).join('') : data;
      }
    }, process.stdout);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EPIPE')) throw error;
  } finally {
    input?.close();
  }
}
