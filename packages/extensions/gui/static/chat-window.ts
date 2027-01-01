import type { RowItem } from '@slopq/cli/transcript';

export const pageSize = 200;

export function chatWindow<T extends { id: string }>(
  items: readonly T[],
  firstId: string | null,
  following: boolean,
  page = pageSize,
): T[] {
  const tail = Math.max(0, items.length - page);
  let start = tail;
  if (firstId) {
    const pinned = items.findIndex((item) => item.id === firstId);
    if (pinned >= 0) start = following ? Math.min(pinned, tail) : pinned;
  }
  return items.slice(start);
}

export function targetWindow<T extends { id: string }>(
  items: readonly T[],
  targetId: string | null,
  page = pageSize,
): { following: boolean; firstId: string | null } | null {
  if (targetId === null) return null;
  const index = items.findIndex((item) => item.id === targetId);
  if (index < 0) return null;
  return { following: false, firstId: items[Math.max(0, index - page)]?.id ?? null };
}

export function rowState(row: RowItem) {
  if (!row.status) return null;
  if (row.type === 'queued') return { icon: 'pending', tone: 'pending' };
  const failed = row.status === 'failed';
  const unfinished = row.status === 'running';
  const icon = failed
    ? 'failed'
    : unfinished
      ? 'running'
      : row.type === 'thinking'
        ? 'thought'
        : row.type === 'notice'
          ? 'info'
          : 'done';
  const tone = failed
    ? 'error'
    : unfinished
      ? 'running'
      : row.type === 'tool' && row.status === 'done'
        ? 'ok'
        : row.type === 'notice'
          ? 'notice'
          : 'neutral';
  return { icon, tone };
}

export function rowLinkable(row: RowItem) {
  return row.type === 'tool' || row.type === 'thinking' || row.type === 'queued';
}
