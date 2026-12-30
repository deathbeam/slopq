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
