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
