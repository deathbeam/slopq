const STATE_TABLE = {
  idle: { marker: '', label: 'idle', tone: 'neutral' },
  running: { marker: 'running', label: 'running', tone: 'running' },
  waiting: { marker: 'waiting', label: 'waiting', tone: 'waiting' },
  pending: { marker: 'pending', label: 'pending', tone: 'pending' },
  error: { marker: 'failed', label: 'failed', tone: 'error' },
  killed: { marker: 'failed', label: 'killed', tone: 'error' },
};

export function stateView(state) {
  if (!state) return undefined;
  return STATE_TABLE[state] ?? { marker: 'pending', label: state, tone: 'neutral' };
}

export function reasonView(reason) {
  if (!reason || reason === 'stop') return undefined;
  if (reason === 'error') return { marker: 'failed', label: 'failed', tone: 'error' };
  return { marker: 'stop', label: reason, tone: 'waiting' };
}

export const recentWindowMs = 7 * 24 * 60 * 60 * 1000;
const projectSessionLimit = 5;
const activeStates = new Set(['running', 'waiting', 'pending']);
const meaningfulStates = new Set([...activeStates, 'error', 'killed']);
const stateOrder = [...meaningfulStates];

function pathParts(cwd) {
  if (!cwd) return [''];
  const normalized = cwd.replaceAll('\\', '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return [normalized || '/'];
  return parts;
}

function uniqueLabels(cwds) {
  const partsByPath = new Map(cwds.map((cwd) => [cwd, pathParts(cwd)]));
  const depths = new Map(cwds.map((cwd) => [cwd, 1]));
  function label(cwd) {
    const parts = partsByPath.get(cwd);
    const depth = Math.min(depths.get(cwd), parts.length);
    return parts.slice(-depth).join('/');
  }
  for (let round = 0; round < 32; round++) {
    const buckets = new Map();
    for (const cwd of cwds) {
      const value = label(cwd);
      if (!buckets.has(value)) buckets.set(value, []);
      buckets.get(value).push(cwd);
    }
    let changed = false;
    for (const bucket of buckets.values()) {
      if (bucket.length < 2) continue;
      for (const cwd of bucket) {
        const parts = partsByPath.get(cwd);
        if (depths.get(cwd) < parts.length) {
          depths.set(cwd, depths.get(cwd) + 1);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return new Map(cwds.map((cwd) => [cwd, label(cwd)]));
}

function compareLabel(left, right) {
  const leftName = left.label.toLowerCase();
  const rightName = right.label.toLowerCase();
  return leftName === rightName
    ? left.fullPath.localeCompare(right.fullPath)
    : leftName.localeCompare(rightName);
}

function newestFirst(left, right) {
  return right.activity - left.activity || left.id.localeCompare(right.id);
}

function activeNewestFirst(left, right) {
  return (
    Number(activeStates.has(right.info.state)) - Number(activeStates.has(left.info.state)) ||
    right.session.activity - left.session.activity ||
    left.session.id.localeCompare(right.session.id)
  );
}

function orderIds(previous, known, groupKey, items, compare, idOf) {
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

export function sessionName(session) {
  const value =
    typeof session.title === 'string' && session.title.trim() ? session.title : session.prompt;
  return typeof value === 'string' ? value.trim() : '';
}

export function ancestorIds(byId, id) {
  const ids = [];
  const seen = new Set();
  let current = byId.get(id);
  while (current?.parentId && byId.has(current.parentId) && !seen.has(current.id)) {
    seen.add(current.id);
    ids.push(current.parentId);
    current = byId.get(current.parentId);
  }
  return ids;
}

export function formatRelativeTime(activity, now = Date.now()) {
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

export function groupEntries(group, expanded) {
  const entries = group.visible.map((row) => ({ kind: 'session', row }));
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
  sessions,
  selectedId,
  now = Date.now(),
  previous = { roots: new Map(), workers: new Map(), visible: new Set(), projects: new Set() },
) {
  const all = sessions instanceof Map ? [...sessions.values()] : [...sessions];
  const allIds = new Set(all.map((session) => session.id));
  const parents = new Set();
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
  const children = new Map();
  for (const session of list) {
    const parentId = session.parentId;
    if (!parentId || parentId === session.id || !byId.has(parentId)) continue;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(session);
  }
  const roots = list.filter(
    (session) =>
      !session.parentId || session.parentId === session.id || !byId.has(session.parentId),
  );
  const selectedRoot =
    selectedId === null ? undefined : byId.get(ancestorIds(byId, selectedId).at(-1) ?? selectedId);
  const effective = new Map();
  function compute(session, visiting = new Set()) {
    if (effective.has(session.id)) return effective.get(session.id);
    if (visiting.has(session.id)) return { activity: session.activity, state: session.state };
    visiting.add(session.id);
    let activity = session.activity;
    const states = [session.state];
    for (const child of children.get(session.id) ?? []) {
      const result = compute(child, visiting);
      activity = Math.max(activity, result.activity);
      states.push(result.state);
    }
    visiting.delete(session.id);
    const fallbackState = stateOrder.find((candidate) => states.includes(candidate)) ?? 'idle';
    const state = meaningfulStates.has(session.state) ? session.state : fallbackState;
    const value = { activity, state };
    effective.set(session.id, value);
    return value;
  }
  for (const session of list) compute(session);

  const allRoots = [...roots];
  const reached = new Set();
  function markReached(id) {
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

  const previousRoots = previous.roots ?? new Map();
  const knownRoots = new Set([...previousRoots.values()].flat());
  const rootsByCwd = new Map();
  for (const root of allRoots) {
    if (!rootsByCwd.has(root.cwd)) rootsByCwd.set(root.cwd, []);
    rootsByCwd.get(root.cwd).push(root);
  }
  const nextRoots = new Map();
  for (const [cwd, cwdRoots] of rootsByCwd) {
    nextRoots.set(
      cwd,
      orderIds(previousRoots, knownRoots, cwd, cwdRoots, newestFirst, (item) => item.id),
    );
  }

  const previousWorkers = previous.workers ?? new Map();
  const knownWorkers = new Set([...previousWorkers.values()].flat());
  const nextWorkers = new Map();
  const workersByRoot = new Map();
  for (const root of allRoots) {
    const descendants = [];
    const seen = new Set([root.id]);
    function walk(id) {
      for (const child of children.get(id) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        descendants.push({ session: child, info: effective.get(child.id) });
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
    const workers = ordered.map((id) => byWorkerId.get(id)).filter(Boolean);
    const counts = { running: 0, waiting: 0, pending: 0, error: 0, killed: 0 };
    for (const item of workers) {
      if (item.session.state in counts) counts[item.session.state]++;
    }
    const parts = [`${workers.length} ${workers.length === 1 ? 'worker' : 'workers'}`];
    for (const [state, count] of Object.entries(counts)) {
      if (count > 0) parts.push(`${count} ${stateView(state).label}`);
    }
    const workerNodes = new Map();
    for (const { session, info } of workers) {
      workerNodes.set(session.id, {
        ...session,
        displayState: meaningfulStates.has(info.state) ? info.state : undefined,
        children: [],
      });
    }
    const workerTree = [];
    for (const { session } of workers) {
      const node = workerNodes.get(session.id);
      const parent = workerNodes.get(session.parentId);
      if (parent) parent.children.push(node);
      else workerTree.push(node);
    }
    workersByRoot.set(root.id, { summary: parts.join(', '), tree: workerTree });
  }

  const cutoff = now - recentWindowMs;
  const previousVisible = previous.visible ?? new Set();
  const previousProjects = previous.projects ?? new Set();
  const nextVisible = new Set();
  const nextProjects = new Set();
  const forcedRoots = new Set();
  for (const root of allRoots) {
    if (activeStates.has(effective.get(root.id).state) || root.id === selectedRoot?.id)
      forcedRoots.add(root.id);
  }
  const labels = uniqueLabels([...rootsByCwd.keys()]);
  const groups = [];
  const otherProjects = [];
  for (const [cwd, cwdRoots] of rootsByCwd) {
    const ordered = nextRoots.get(cwd) ?? [];
    const rows = ordered.map((id) => {
      const root = byId.get(id);
      const info = effective.get(root.id);
      return { ...root, displayState: meaningfulStates.has(info.state) ? info.state : undefined };
    });
    const recentIds = new Set(
      ordered
        .filter((id) => {
          const root = byId.get(id);
          return root && effective.get(root.id).activity >= cutoff;
        })
        .slice(0, projectSessionLimit),
    );
    function choose(isMain) {
      const base = isMain ? recentIds : new Set(ordered.slice(0, projectSessionLimit));
      return new Set(
        ordered.filter((id) => previousVisible.has(id) || forcedRoots.has(id) || base.has(id)),
      );
    }
    const hasRecent = recentIds.size > 0;
    const hasForced = cwdRoots.some((root) => forcedRoots.has(root.id));
    let main = hasRecent || hasForced || previousProjects.has(cwd);
    let visibleIds = choose(main);
    if (main && !rows.some((row) => visibleIds.has(row.id))) {
      main = false;
      visibleIds = choose(false);
    }
    if (main) nextProjects.add(cwd);
    for (const id of visibleIds) nextVisible.add(id);
    const groupStates = cwdRoots.map((root) => effective.get(root.id).state);
    const group = {
      cwd,
      label: labels.get(cwd) ?? cwd,
      fullPath: cwd,
      count: rows.length,
      displayState: stateOrder.find((state) => groupStates.includes(state)),
      visible: rows.filter((row) => visibleIds.has(row.id)),
      more: rows.filter((row) => !visibleIds.has(row.id)),
    };
    if (main) groups.push(group);
    else otherProjects.push(group);
  }
  groups.sort(compareLabel);
  otherProjects.sort(compareLabel);
  return {
    groups,
    otherProjects,
    workersByRoot,
    selectedGroupCwd: selectedRoot?.cwd,
    memory: {
      roots: nextRoots,
      workers: nextWorkers,
      visible: nextVisible,
      projects: nextProjects,
    },
  };
}
