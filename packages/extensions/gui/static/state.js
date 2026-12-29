import { createTranscript } from '/transcript.js';
import { useEffect, useRef, useState } from 'preact/hooks';

export const disconnectedMessage =
  'Disconnected. slopq gui is not running. Start it again and use the new window.';

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

const hashToken = location.hash.slice(1);
export const token = hashToken || sessionStorage.getItem('slopq-gui-token') || '';

if (hashToken) {
  sessionStorage.setItem('slopq-gui-token', hashToken);
  history.replaceState(null, '', location.pathname);
}

const emptyChat = { transcript: [], context: undefined, cache: undefined };

let state = {
  ready: false,
  cwd: '',
  initialId: null,
  bootError: token ? '' : 'Missing token. Reopen the URL printed by slopq gui.',
  disconnected: false,
  sessions: { rows: new Map(), loaded: false },
  selectedId: null,
  liveState: null,
  streamError: null,
  streamAttempt: 0,
  chat: emptyChat,
  commands: [],
  panel: null,
  mobileOpen: false,
};

const listeners = new Set();

export const store = {
  get: () => state,
  set(update) {
    const next = typeof update === 'function' ? update(state) : { ...state, ...update };
    if (next === state) return;
    state = next;
    listeners.forEach((listener) => listener());
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

let reconnectTimer;

function retryLater() {
  reconnectTimer ??= setTimeout(() => {
    reconnectTimer = undefined;
    void reconnect();
  }, 1500);
}

function markDisconnected() {
  store.set((prev) => (prev.disconnected ? prev : { ...prev, disconnected: true }));
  retryLater();
}

function firstRoot(rows) {
  return (
    [...rows.values()].find(
      (row) => !row.parentId || row.parentId === row.id || !rows.has(row.parentId),
    )?.id ?? null
  );
}

export async function api(method, path, body, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: {
        'X-Slopq-Token': token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: options.signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    markDisconnected();
    throw new Error(disconnectedMessage);
  }
  if (store.get().disconnected) store.set((prev) => ({ ...prev, disconnected: false }));
  const data = await response.json().catch(() => {
    if (response.ok) throw new Error('Invalid JSON response');
    return {};
  });
  if (!response.ok) {
    const error =
      typeof data.error === 'string' ? data.error : `Request failed (${response.status})`;
    throw new Error(error);
  }
  return data;
}

export async function reconnect() {
  try {
    const { cwd, initialId, commands } = await api('GET', '/api/config');
    store.set((prev) => ({
      ...prev,
      ready: true,
      cwd,
      initialId,
      commands,
      bootError: '',
      disconnected: false,
      streamAttempt: prev.streamAttempt + 1,
      liveState: null,
      streamError: null,
    }));
  } catch (caught) {
    if (store.get().disconnected) retryLater();
    else store.set((prev) => ({ ...prev, bootError: messageOf(caught) }));
  }
}

export function useStore(store, select) {
  const [, force] = useState(0);
  const ref = useRef();
  ref.current = { select, value: select(store.get()) };
  useEffect(() => {
    function sync() {
      const next = ref.current.select(store.get());
      if (Object.is(next, ref.current.value)) return;
      ref.current.value = next;
      force((count) => count + 1);
    }
    const unsubscribe = store.subscribe(sync);
    sync();
    return unsubscribe;
  }, [store]);
  return ref.current.value;
}

export function applySessionEvent(message) {
  store.set((prev) => {
    const rows = message.full ? new Map() : new Map(prev.sessions.rows);
    let liveState = prev.liveState;
    for (const raw of message.upsert ?? []) {
      const row = liveState?.id === raw.id ? { ...raw, state: liveState.state } : raw;
      rows.set(row.id, row);
    }
    for (const id of message.remove ?? []) {
      rows.delete(id);
      if (liveState?.id === id) liveState = null;
    }
    let selectedId = prev.selectedId;
    if (selectedId === null && !prev.sessions.loaded) {
      const initialId = prev.initialId;
      selectedId = initialId !== null && rows.has(initialId) ? initialId : firstRoot(rows);
    }
    const changed = selectedId !== prev.selectedId;
    return {
      ...prev,
      liveState: changed ? null : liveState,
      selectedId,
      ...(changed ? { chat: emptyChat, streamError: null } : {}),
      sessions: { rows, loaded: true },
    };
  });
}

export function closeMobile() {
  store.set((prev) => (prev.mobileOpen ? { ...prev, mobileOpen: false } : prev));
}

export function selectSession(id) {
  store.set((prev) => {
    if (prev.selectedId === id) return prev.mobileOpen ? { ...prev, mobileOpen: false } : prev;
    return {
      ...prev,
      selectedId: id,
      mobileOpen: false,
      chat: emptyChat,
      liveState: null,
      streamError: null,
    };
  });
}

export function setPanel(panel) {
  store.set((prev) => (prev.panel === panel ? prev : { ...prev, panel }));
}

export function focusOpener(opener) {
  requestAnimationFrame(() => {
    const visible =
      opener?.isConnected &&
      opener.getClientRects().length > 0 &&
      getComputedStyle(opener).visibility !== 'hidden';
    if (visible) opener.focus();
    else document.getElementById('input')?.focus();
  });
}

export function closePanel() {
  const panel = store.get().panel;
  if (!panel) return;
  setPanel(null);
  focusOpener(panel.kind === 'new' ? panel.opener : null);
}

export function openNewPanel(opener) {
  const { ready, bootError, disconnected, selectedId, sessions, cwd, panel } = store.get();
  if (!ready || bootError || disconnected) return;
  if (panel?.kind === 'new') {
    document.getElementById('new-cwd')?.focus();
    return;
  }
  store.set((prev) => ({
    ...prev,
    panel: { kind: 'new', opener, cwd: sessions.rows.get(selectedId)?.cwd || cwd || '' },
    mobileOpen: false,
  }));
}

export function Connection() {
  const ready = useStore(store, (state) => state.ready);
  const selectedId = useStore(store, (state) => state.selectedId);
  const attempt = useStore(store, (state) => state.streamAttempt);
  useEffect(() => {
    if (!ready || !token) return;
    let source = null;
    let closed = false;
    let frame = 0;
    let updates = [];
    let transcript = null;
    const query = `token=${encodeURIComponent(token)}`;
    const listUrl = `/api/sessions/stream?${query}`;
    function closeSource() {
      if (frame !== 0) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      updates = [];
      transcript = null;
      source?.close();
      source = null;
    }
    function flush() {
      frame = 0;
      if (closed || !selectedId || !transcript || updates.length === 0) return;
      let changed = false;
      for (const update of updates.splice(0)) if (transcript.apply(update)) changed = true;
      const state = transcript.state;
      if (state === undefined) return;
      store.set((prev) => {
        const row = prev.sessions.rows.get(selectedId);
        const changedRow = row && row.state !== state;
        if (!changedRow && !changed) return prev;
        const next = { ...prev };
        if (changedRow) {
          const rows = new Map(prev.sessions.rows);
          rows.set(selectedId, { ...row, state });
          next.sessions = { ...next.sessions, rows };
          next.liveState = { id: selectedId, state };
        }
        if (changed) {
          next.chat = {
            ...next.chat,
            transcript: transcript.items,
            context: transcript.usage.context,
            cache: transcript.usage.cache,
          };
        }
        return next;
      });
    }
    function openSource(chat) {
      closeSource();
      if (document.hidden) return;
      if (chat) transcript = createTranscript();
      const url = chat ? `/api/stream?id=${encodeURIComponent(selectedId)}&${query}` : listUrl;
      const current = new EventSource(url);
      source = current;
      current.onopen = () => {
        if (closed || source !== current) return;
        if (store.get().disconnected) store.set((prev) => ({ ...prev, disconnected: false }));
      };
      current.onmessage = (event) => {
        if (closed || source !== current) return;
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message?.type === 'sessions') {
          applySessionEvent(message);
          return;
        }
        if (!chat || !selectedId) return;
        updates.push(message);
        if (frame === 0) frame = requestAnimationFrame(flush);
      };
      current.onerror = () => {
        if (closed || source !== current) return;
        current.close();
        source = null;
        markDisconnected();
      };
      current.addEventListener('end', (event) => {
        if (closed || source !== current || !chat) return;
        current.close();
        source = null;
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {}
        const message = typeof data?.error === 'string' ? data.error : 'Session stream ended';
        const permanent = Boolean(data?.missing);
        store.set((prev) => ({ ...prev, streamError: { message, permanent } }));
        if (!permanent) retryLater();
        openSource(false);
      });
    }
    function openCurrent() {
      openSource(selectedId !== null && !store.get().streamError?.permanent);
    }
    function onVisibility() {
      if (document.hidden) closeSource();
      else openCurrent();
    }
    openCurrent();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      closeSource();
    };
  }, [ready, selectedId, attempt]);
  return null;
}
