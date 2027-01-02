import type { SessionState, SessionSummary, TranscriptUpdate } from '@slopq/cli';
import { createTranscript } from '@slopq/cli/transcript';
import type { CacheUsage, ChatItem, ContextUsage, Transcript } from '@slopq/cli/transcript';
import { useEffect, useRef, useState } from 'preact/hooks';

import { parseHash, sessionHash } from './url.ts';

export const disconnectedMessage =
  'Disconnected. slopq gui is not running. Start it again and use the new window.';

export interface CommandInfo {
  name: string;
  description: string;
  usage: string;
}

export interface AgentInfo {
  id: string;
  description?: string;
  model?: string;
}

export interface StreamError {
  message: string;
  permanent: boolean;
}

export interface ChatState {
  transcript: readonly ChatItem[];
  context?: ContextUsage | undefined;
  cache?: CacheUsage | undefined;
  timing?: Transcript['usage']['timing'];
}

export type Panel =
  | {
      kind: 'command';
      sessionId: string;
      command: string;
      pending: boolean;
      text: string;
    }
  | { kind: 'new'; opener: HTMLElement | null; cwd: string };

export interface State {
  ready: boolean;
  cwd: string;
  home: string;
  initialId: string | null;
  bootError: string;
  disconnected: boolean;
  sessions: { rows: Map<string, SessionSummary>; loaded: boolean };
  selectedId: string | null;
  itemId: string | null;
  itemRequest: number;
  liveState: { id: string; state: SessionState } | null;
  streamError: StreamError | null;
  streamAttempt: number;
  chat: ChatState;
  commands: CommandInfo[];
  panel: Panel | null;
  mobileOpen: boolean;
}

export interface SessionsMessage {
  full?: boolean;
  upsert?: SessionSummary[];
  remove?: string[];
}

export interface ConfigResponse {
  cwd: string;
  home: string;
  initialId: string | null;
  commands: CommandInfo[];
}

export interface Store {
  get(): State;
  set(update: (state: State) => State): void;
  subscribe(listener: () => void): () => void;
}

export interface ApiOptions {
  signal?: AbortSignal;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const initialLocation = parseHash(location.hash);

export const token = initialLocation.token || localStorage.getItem('slopq-gui-token') || '';

if (initialLocation.token) {
  history.replaceState(
    null,
    '',
    `${location.pathname}${sessionHash(initialLocation.sessionId, initialLocation.itemId)}`,
  );
}

const emptyChat: ChatState = { transcript: [], context: undefined, cache: undefined };

let state: State = {
  ready: false,
  cwd: '',
  home: '',
  initialId: null,
  bootError: token ? '' : 'Missing token. Reopen the URL printed by slopq gui.',
  disconnected: false,
  sessions: { rows: new Map(), loaded: false },
  selectedId: initialLocation.sessionId,
  itemId: initialLocation.sessionId ? initialLocation.itemId : null,
  itemRequest: initialLocation.sessionId && initialLocation.itemId ? 1 : 0,
  liveState: null,
  streamError: null,
  streamAttempt: 0,
  chat: emptyChat,
  commands: [],
  panel: null,
  mobileOpen: false,
};

const listeners = new Set<() => void>();

export const store: Store = {
  get: () => state,
  set(update) {
    const next = update(state);
    if (next === state) return;
    state = next;
    listeners.forEach((listener) => listener());
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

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

function firstRoot(rows: ReadonlyMap<string, SessionSummary>): string | null {
  return (
    [...rows.values()].find(
      (row) => !row.parentId || row.parentId === row.id || !rows.has(row.parentId),
    )?.id ?? null
  );
}

function pushLocation(sessionId: string, itemId: string | null) {
  const hash = sessionHash(sessionId, itemId);
  if (location.hash !== hash) history.pushState(null, '', `${location.pathname}${hash}`);
}

function replaceLocation(sessionId: string | null, itemId: string | null) {
  const hash = sessionHash(sessionId, itemId);
  if (location.hash !== hash) history.replaceState(null, '', `${location.pathname}${hash}`);
}

function withTarget(prev: State, selectedId: string, itemId: string | null): State {
  const sessionChanged = prev.selectedId !== selectedId;
  const changed = sessionChanged || prev.itemId !== itemId;
  if (!changed && !itemId && !prev.mobileOpen) return prev;
  const next: State = {
    ...prev,
    selectedId,
    itemId,
    mobileOpen: false,
    ...(itemId ? { itemRequest: prev.itemRequest + 1 } : {}),
  };
  if (sessionChanged) {
    next.chat = emptyChat;
    next.liveState = null;
    next.streamError = null;
  }
  return next;
}

export async function api<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  options: ApiOptions = {},
): Promise<T> {
  let response: Response;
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
    if (
      typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      error.name === 'AbortError'
    )
      throw error;
    markDisconnected();
    throw new Error(disconnectedMessage);
  }
  if (store.get().disconnected) store.set((prev) => ({ ...prev, disconnected: false }));
  const data: unknown = await response.json().catch(() => {
    if (response.ok) throw new Error('Invalid JSON response');
    return {};
  });
  if (!response.ok) {
    const error =
      typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string'
        ? data.error
        : `Request failed (${response.status})`;
    throw new Error(error);
  }
  return data as T;
}

export async function reconnect() {
  try {
    const { cwd, home, initialId, commands } = await api<ConfigResponse>('GET', '/api/config');
    if (initialLocation.token) localStorage.setItem('slopq-gui-token', initialLocation.token);
    store.set((prev) => ({
      ...prev,
      ready: true,
      cwd,
      home,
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

export function useStore<T>(source: Store, select: (state: State) => T): T {
  const [, force] = useState(0);
  const ref = useRef<{ select: (state: State) => T; value: T } | null>(null);
  ref.current = { select, value: select(source.get()) };
  useEffect(() => {
    function sync() {
      const current = ref.current;
      if (!current) return;
      const next = current.select(source.get());
      if (Object.is(next, current.value)) return;
      current.value = next;
      force((count) => count + 1);
    }
    const unsubscribe = source.subscribe(sync);
    sync();
    return unsubscribe;
  }, [source]);
  return ref.current!.value;
}

export function applyStreamEnd(selectedId: string | null, message: string, permanent: boolean) {
  store.set((prev) => {
    if (prev.selectedId !== selectedId) return prev;
    return { ...prev, streamError: { message, permanent } };
  });
}

export function applySessionEvent(message: SessionsMessage) {
  let replaced: string | null | undefined;
  store.set((prev) => {
    const rows = message.full ? new Map<string, SessionSummary>() : new Map(prev.sessions.rows);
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
    let itemId = prev.itemId;
    let streamError = prev.streamError;
    let chat = prev.chat;
    if (selectedId !== null && prev.sessions.rows.has(selectedId) && !rows.has(selectedId)) {
      const removedId = selectedId;
      selectedId = null;
      itemId = null;
      liveState = null;
      streamError = null;
      chat = emptyChat;
      if (parseHash(location.hash).sessionId === removedId) replaced = null;
    }
    if (selectedId === null && !prev.sessions.loaded) {
      const initialId = prev.initialId;
      selectedId = initialId !== null && rows.has(initialId) ? initialId : firstRoot(rows);
      itemId = null;
      if (selectedId !== null) replaced = selectedId;
    }
    return {
      ...prev,
      liveState,
      selectedId,
      itemId,
      streamError,
      chat,
      sessions: { rows, loaded: true },
    };
  });
  if (replaced !== undefined) replaceLocation(replaced, null);
}

export function openMobile() {
  store.set((prev) => (prev.mobileOpen ? prev : { ...prev, mobileOpen: true }));
}

export function closeMobile() {
  store.set((prev) => (prev.mobileOpen ? { ...prev, mobileOpen: false } : prev));
}

export function selectSession(id: string, itemId: string | null = null) {
  const prev = store.get();
  const changed = prev.selectedId !== id || prev.itemId !== itemId;
  store.set((state) => withTarget(state, id, itemId));
  if (changed) pushLocation(id, itemId);
}

export function applyHashChange() {
  const target = parseHash(location.hash);
  if (!target.sessionId) return;
  const sessionId = target.sessionId;
  store.set((state) => withTarget(state, sessionId, target.itemId));
}

export function setPanel(panel: Panel | null) {
  store.set((prev) => (prev.panel === panel ? prev : { ...prev, panel }));
}

export function focusOpener(opener: HTMLElement | null) {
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

export function openNewPanel(opener: HTMLElement | null) {
  const { ready, bootError, disconnected, selectedId, sessions, cwd, panel } = store.get();
  if (!ready || bootError || disconnected) return;
  if (panel?.kind === 'new') {
    document.getElementById('new-cwd')?.focus();
    return;
  }
  store.set((prev) => ({
    ...prev,
    panel: { kind: 'new', opener, cwd: sessions.rows.get(selectedId ?? '')?.cwd || cwd || '' },
    mobileOpen: false,
  }));
}

export function Connection() {
  const ready = useStore(store, (state) => state.ready);
  const selectedId = useStore(store, (state) => state.selectedId);
  const attempt = useStore(store, (state) => state.streamAttempt);
  useEffect(() => {
    if (!ready || !token) return;
    let source: EventSource | null = null;
    let closed = false;
    let frame = 0;
    let updates: TranscriptUpdate[] = [];
    let transcript: Transcript | null = null;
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
      const activeTranscript = transcript;
      let changed = false;
      for (const update of updates.splice(0)) if (activeTranscript.apply(update)) changed = true;
      const state = activeTranscript.state;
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
            transcript: activeTranscript.items,
            context: activeTranscript.usage.context,
            cache: activeTranscript.usage.cache,
            timing: activeTranscript.usage.timing,
          };
        }
        return next;
      });
    }
    function openSource(chat: boolean) {
      closeSource();
      if (document.hidden) return;
      if (chat) transcript = createTranscript();
      const url =
        chat && selectedId !== null
          ? `/api/stream?id=${encodeURIComponent(selectedId)}&${query}`
          : listUrl;
      const current = new EventSource(url);
      source = current;
      current.onopen = () => {
        if (closed || source !== current) return;
        if (store.get().disconnected) store.set((prev) => ({ ...prev, disconnected: false }));
      };
      current.onmessage = (event) => {
        if (closed || source !== current) return;
        let message: unknown;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (
          typeof message === 'object' &&
          message !== null &&
          'type' in message &&
          message.type === 'sessions'
        ) {
          applySessionEvent(message as SessionsMessage);
          return;
        }
        if (!chat || !selectedId) return;
        updates.push(message as TranscriptUpdate);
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
        const endEvent = event as MessageEvent<string>;
        let data: unknown;
        try {
          data = JSON.parse(endEvent.data);
        } catch {}
        const record =
          typeof data === 'object' && data !== null
            ? (data as { error?: unknown; missing?: unknown })
            : {};
        const message = typeof record.error === 'string' ? record.error : 'Session stream ended';
        const permanent = Boolean(record.missing);
        applyStreamEnd(selectedId, message, permanent);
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
