interface HashLocation {
  token: string | null;
  sessionId: string | null;
  itemId: string | null;
}

export function parseHash(hash: string): HashLocation {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  return {
    token: params.get('token') || null,
    sessionId: params.get('session') || null,
    itemId: params.get('item') || null,
  };
}

export function sessionHash(sessionId: string | null, itemId: string | null = null): string {
  if (!sessionId) return '';
  const params = new URLSearchParams({ session: sessionId });
  if (itemId) params.set('item', itemId);
  return `#${params}`;
}

export function sessionUrl(sessionId: string, itemId: string | null = null): string {
  return `${location.origin}${location.pathname}${sessionHash(sessionId, itemId)}`;
}
