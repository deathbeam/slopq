import type { SearchResult, SessionState } from '@slopq/cli';

export type Tone = 'neutral' | 'running' | 'waiting' | 'pending' | 'error';

export interface StateView {
  marker: string;
  label: string;
  tone: Tone;
}

export interface SidebarSession {
  id: string;
  parentId?: string;
  agent?: string;
  cwd: string;
  activity: number;
  state: SessionState;
  prompt?: string;
  title?: string;
  match?: SearchResult['match'];
  excerpt?: string;
  model?: string;
  active?: boolean;
}

export interface SidebarRow extends SidebarSession {
  displayState?: SessionState;
}

export interface SidebarGroup {
  cwd: string;
  label: string;
  fullPath: string;
  active: boolean;
  count: number;
  displayState: SessionState | undefined;
  visible: SidebarRow[];
  more: SidebarRow[];
}

export interface GroupSessionEntry {
  kind: 'session';
  row: SidebarRow;
}

export interface GroupMoreEntry {
  kind: 'more';
  expanded: boolean;
  text: string;
}

export type GroupEntry = GroupSessionEntry | GroupMoreEntry;

export interface WorkerNode extends SidebarSession {
  displayState?: SessionState;
  children: WorkerNode[];
}

export interface WorkerInfo {
  summary: string;
  tree: WorkerNode[];
}

export interface SidebarMemory {
  roots: Map<string, string[]>;
  workers: Map<string, string[]>;
}

export type SidebarMemoryInput = Partial<SidebarMemory>;

export interface SidebarResult {
  groups: SidebarGroup[];
  workersByRoot: Map<string, WorkerInfo>;
  selectedGroupCwd: string | undefined;
  memory: SidebarMemory;
}

export interface SettleState {
  pending: Set<string>;
  error: { id: string; text: string } | null;
}

interface SessionInfo {
  state: SessionState;
}

interface WorkerEntry {
  session: SidebarSession;
  info: SessionInfo;
}

const STATE_TABLE: Record<string, StateView> = {
  idle: { marker: '', label: 'idle', tone: 'neutral' },
  running: { marker: 'running', label: 'running', tone: 'running' },
  waiting: { marker: 'waiting', label: 'waiting', tone: 'waiting' },
  pending: { marker: 'pending', label: 'pending', tone: 'pending' },
  error: { marker: 'failed', label: 'failed', tone: 'error' },
  killed: { marker: 'failed', label: 'killed', tone: 'error' },
};

export function stateView(state?: string | null): StateView | undefined {
  if (!state) return undefined;
  return STATE_TABLE[state] ?? { marker: 'pending', label: state, tone: 'neutral' };
}

export function reasonView(reason?: string): StateView | undefined {
  if (!reason || reason === 'stop') return undefined;
  if (reason === 'error') return { marker: 'failed', label: 'failed', tone: 'error' };
  return { marker: 'stop', label: reason, tone: 'waiting' };
}

const projectSessionLimit = 5;
const activeStates = new Set<SessionState>(['running', 'waiting', 'pending']);
const meaningfulStates = new Set<SessionState>([...activeStates, 'error', 'killed']);
const stateOrder = [...meaningfulStates];

function pathParts(cwd: string): string[] {
  if (!cwd) return [''];
  const normalized = cwd.replaceAll('\\', '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return [normalized || '/'];
  return parts;
}

function uniqueLabels(cwds: readonly string[]): Map<string, string> {
  const partsByPath = new Map(cwds.map((cwd) => [cwd, pathParts(cwd)]));
  const depths = new Map(cwds.map((cwd) => [cwd, 1]));
  function label(cwd: string) {
    const parts = partsByPath.get(cwd)!;
    const depth = Math.min(depths.get(cwd)!, parts.length);
    return parts.slice(-depth).join('/');
  }
  for (let round = 0; round < 32; round++) {
    const buckets = new Map<string, string[]>();
    for (const cwd of cwds) {
      const value = label(cwd);
      if (!buckets.has(value)) buckets.set(value, []);
      buckets.get(value)!.push(cwd);
    }
    let changed = false;
    for (const bucket of buckets.values()) {
      if (bucket.length < 2) continue;
      for (const cwd of bucket) {
        const parts = partsByPath.get(cwd)!;
        if (depths.get(cwd)! < parts.length) {
          depths.set(cwd, depths.get(cwd)! + 1);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return new Map(cwds.map((cwd) => [cwd, label(cwd)]));
}

function compareLabel(left: { label: string; fullPath: string }, right: SidebarGroup): number {
  const leftName = left.label.toLowerCase();
  const rightName = right.label.toLowerCase();
  return leftName === rightName
    ? left.fullPath.localeCompare(right.fullPath)
    : leftName.localeCompare(rightName);
}

function newestFirst(left: SidebarSession, right: SidebarSession): number {
  return right.activity - left.activity || left.id.localeCompare(right.id);
}

function activeNewestFirst(left: WorkerEntry, right: WorkerEntry): number {
  return (
    Number(activeStates.has(right.info.state)) - Number(activeStates.has(left.info.state)) ||
    right.session.activity - left.session.activity ||
    left.session.id.localeCompare(right.session.id)
  );
}

function orderIds<T>(
  previous: ReadonlyMap<string, readonly string[]>,
  known: ReadonlySet<string>,
  groupKey: string,
  items: readonly T[],
  compare: (left: T, right: T) => number,
  idOf: (item: T) => string,
): string[] {
  const ids = new Set(items.map(idOf));
  const existing = (previous.get(groupKey) ?? []).filter((id) => ids.has(id));
  const fresh = items
    .filter((item) => !known.has(idOf(item)))
    .sort(compare)
    .map(idOf);
  const ordered = [...fresh, ...existing];
  const placed = new Set(ordered);
  for (const id of ids) if (!placed.has(id)) ordered.push(id);
  return ordered;
}

export function isStopped(state: SessionState) {
  return !activeStates.has(state);
}

export function applySettling(
  rows: ReadonlyMap<string, SidebarSession>,
  pending: ReadonlySet<string>,
): ReadonlyMap<string, SidebarSession> {
  if (pending.size === 0) return rows;
  let next: Map<string, SidebarSession> | undefined;
  for (const id of pending) {
    const row = rows.get(id);
    if (!row || row.active !== true) continue;
    next ??= new Map(rows);
    next.set(id, { ...row, active: false });
  }
  return next ?? rows;
}

export function reconcileSettle(
  settle: SettleState,
  rows: ReadonlyMap<string, SidebarSession>,
  disconnected: boolean,
): SettleState {
  if (settle.pending.size === 0 && settle.error === null) return settle;
  const pending = new Set<string>();
  if (!disconnected) {
    for (const id of settle.pending) {
      const row = rows.get(id);
      if (row && row.active === true && isStopped(row.state)) pending.add(id);
    }
  }
  const errorRow = settle.error ? rows.get(settle.error.id) : undefined;
  const error =
    errorRow && errorRow.active === true && isStopped(errorRow.state) ? settle.error : null;
  if (pending.size === settle.pending.size && error === settle.error) return settle;
  return { pending, error };
}

export function shortPath(path: string, home: string): string {
  const root = home.replace(/\/+$/, '');
  if (root && (path === root || path.startsWith(`${root}/`))) return `~${path.slice(root.length)}`;
  return path;
}

export function sessionName(session: { title?: string; prompt?: string }): string {
  const value =
    typeof session.title === 'string' && session.title.trim() ? session.title : session.prompt;
  return typeof value === 'string' ? value.trim() : '';
}

export function searchItemId(result: Pick<SearchResult, 'match' | 'matches'>): string | null {
  if (result.match !== 'user' && result.match !== 'answer') return null;
  return result.matches[0]?.itemId ?? null;
}

export function ancestorIds<T extends { id: string; parentId?: string }>(
  byId: ReadonlyMap<string, T>,
  id: string,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  let current = byId.get(id);
  while (current?.parentId && byId.has(current.parentId) && !seen.has(current.id)) {
    seen.add(current.id);
    ids.push(current.parentId);
    current = byId.get(current.parentId);
  }
  return ids;
}

export function formatRelativeTime(activity: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - activity) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.max(1, Math.floor(days / 30))}mo`;
  return `${Math.floor(days / 365)}y`;
}

export function groupEntries(group: SidebarGroup, expanded: boolean): GroupEntry[] {
  const entries: GroupEntry[] = group.visible.map((row) => ({ kind: 'session', row }));
  if (expanded) for (const row of group.more) entries.push({ kind: 'session', row });
  if (group.more.length > 0) {
    entries.push({
      kind: 'more',
      expanded,
      text: expanded ? 'Show less' : `Show ${group.more.length} more`,
    });
  }
  return entries;
}

export function buildSidebar(
  sessions: ReadonlyMap<string, SidebarSession> | readonly SidebarSession[],
  selectedId: string | null,
  previous: SidebarMemoryInput = {},
): SidebarResult {
  const all: SidebarSession[] = Array.isArray(sessions)
    ? [...sessions]
    : [...(sessions as ReadonlyMap<string, SidebarSession>).values()];
  const allIds = new Set(all.map((session) => session.id));
  const parents = new Set<string>();
  for (const session of all) {
    if (session.parentId && session.parentId !== session.id && allIds.has(session.parentId))
      parents.add(session.parentId);
  }
  const list = all.filter((session) => {
    if (sessionName(session) || session.id === selectedId) return true;
    if (session.state && session.state !== 'idle') return true;
    return parents.has(session.id);
  });
  const byId = new Map(list.map((session) => [session.id, session]));
  const children = new Map<string, SidebarSession[]>();
  for (const session of list) {
    const parentId = session.parentId;
    if (!parentId || parentId === session.id || !byId.has(parentId)) continue;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId)!.push(session);
  }
  const roots = list.filter(
    (session) =>
      !session.parentId || session.parentId === session.id || !byId.has(session.parentId),
  );
  const selectedRoot =
    selectedId === null ? undefined : byId.get(ancestorIds(byId, selectedId).at(-1) ?? selectedId);
  const effective = new Map<string, SessionInfo>();
  function compute(session: SidebarSession, visiting = new Set<string>()): SessionInfo {
    const cached = effective.get(session.id);
    if (cached) return cached;
    if (visiting.has(session.id)) return { state: session.state };
    visiting.add(session.id);
    const states: SessionState[] = [session.state];
    for (const child of children.get(session.id) ?? []) {
      const result = compute(child, visiting);
      states.push(result.state);
    }
    visiting.delete(session.id);
    const fallbackState = stateOrder.find((candidate) => states.includes(candidate)) ?? 'idle';
    const state = meaningfulStates.has(session.state) ? session.state : fallbackState;
    const value = { state };
    effective.set(session.id, value);
    return value;
  }
  for (const session of list) compute(session);

  const allRoots = [...roots];
  const reached = new Set<string>();
  function markReached(id: string) {
    if (reached.has(id)) return;
    reached.add(id);
    for (const child of children.get(id) ?? []) markReached(child.id);
  }
  for (const root of allRoots) markReached(root.id);
  for (const session of list) {
    if (!reached.has(session.id)) {
      allRoots.push(session);
      markReached(session.id);
    }
  }

  const previousRoots = previous.roots ?? new Map<string, string[]>();
  const knownRoots = new Set([...previousRoots.values()].flat());
  const rootsByCwd = new Map<string, SidebarSession[]>();
  for (const root of allRoots) {
    if (!rootsByCwd.has(root.cwd)) rootsByCwd.set(root.cwd, []);
    rootsByCwd.get(root.cwd)!.push(root);
  }
  const nextRoots = new Map<string, string[]>();
  for (const [cwd, cwdRoots] of rootsByCwd) {
    nextRoots.set(
      cwd,
      orderIds(previousRoots, knownRoots, cwd, cwdRoots, newestFirst, (item) => item.id),
    );
  }

  const previousWorkers = previous.workers ?? new Map<string, string[]>();
  const knownWorkers = new Set([...previousWorkers.values()].flat());
  const nextWorkers = new Map<string, string[]>();
  const workersByRoot = new Map<string, WorkerInfo>();
  for (const root of allRoots) {
    const descendants: WorkerEntry[] = [];
    const seen = new Set([root.id]);
    function walk(id: string) {
      for (const child of children.get(id) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        descendants.push({ session: child, info: effective.get(child.id)! });
        walk(child.id);
      }
    }
    walk(root.id);
    if (descendants.length === 0) continue;
    const ordered = orderIds(
      previousWorkers,
      knownWorkers,
      root.id,
      descendants,
      activeNewestFirst,
      (item) => item.session.id,
    );
    nextWorkers.set(root.id, ordered);
    const byWorkerId = new Map(descendants.map((item) => [item.session.id, item]));
    const workers = ordered
      .map((id) => byWorkerId.get(id))
      .filter((item): item is WorkerEntry => Boolean(item));
    const counts: Record<'running' | 'waiting' | 'pending' | 'error' | 'killed', number> = {
      running: 0,
      waiting: 0,
      pending: 0,
      error: 0,
      killed: 0,
    };
    for (const item of workers) {
      if (item.session.state !== 'idle') counts[item.session.state]++;
    }
    const parts = [`${workers.length} ${workers.length === 1 ? 'worker' : 'workers'}`];
    for (const [state, count] of Object.entries(counts)) {
      if (count > 0) parts.push(`${count} ${stateView(state)!.label}`);
    }
    const workerNodes = new Map<string, WorkerNode>();
    for (const { session, info } of workers) {
      workerNodes.set(session.id, {
        ...session,
        displayState: meaningfulStates.has(info.state) ? info.state : undefined,
        children: [],
      });
    }
    const workerTree: WorkerNode[] = [];
    for (const { session } of workers) {
      const node = workerNodes.get(session.id)!;
      const parent = session.parentId ? workerNodes.get(session.parentId) : undefined;
      if (parent) parent.children.push(node);
      else workerTree.push(node);
    }
    workersByRoot.set(root.id, { summary: parts.join(', '), tree: workerTree });
  }

  const labels = uniqueLabels([...rootsByCwd.keys()]);
  const groups: SidebarGroup[] = [];
  for (const cwd of rootsByCwd.keys()) {
    const ordered = nextRoots.get(cwd) ?? [];
    const rows: SidebarRow[] = ordered.map((id) => {
      const root = byId.get(id)!;
      const info = effective.get(root.id)!;
      return { ...root, displayState: meaningfulStates.has(info.state) ? info.state : undefined };
    });
    const activeIds = new Set(
      rows
        .filter(
          (row) =>
            row.active === true ||
            (row.displayState !== undefined && activeStates.has(row.displayState)),
        )
        .map((row) => row.id),
    );
    const active = activeIds.size > 0;
    const visibleIds = new Set(
      ordered.filter((id, index) =>
        active
          ? activeIds.has(id) || id === selectedRoot?.id
          : index < projectSessionLimit || id === selectedRoot?.id,
      ),
    );
    groups.push({
      cwd,
      label: labels.get(cwd) ?? cwd,
      fullPath: cwd,
      active,
      count: rows.length,
      displayState: stateOrder.find((state) =>
        rows.some((row) => activeIds.has(row.id) && row.displayState === state),
      ),
      visible: rows.filter((row) => visibleIds.has(row.id)),
      more: rows.filter((row) => !visibleIds.has(row.id)),
    });
  }
  groups.sort(compareLabel);
  return {
    groups,
    workersByRoot,
    selectedGroupCwd: selectedRoot?.cwd,
    memory: {
      roots: nextRoots,
      workers: nextWorkers,
    },
  };
}
