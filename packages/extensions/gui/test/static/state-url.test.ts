import assert from 'node:assert/strict';
import test from 'node:test';

import type { SessionSummary } from '@slopq/cli';

const pushes: string[] = [];
const replaces: string[] = [];
const stored: Record<string, string> = {};
const initialHash = '#token=secret&session=from-url&item=item%3A1';
const location = { hash: initialHash, pathname: '/', origin: 'http://127.0.0.1:1' };

function historyUrl(url: string) {
  const index = url.indexOf('#');
  location.hash = index < 0 ? '' : url.slice(index);
  return url;
}

Object.assign(globalThis, {
  location,
  localStorage: {
    getItem: (key: string) => stored[key] ?? null,
    setItem: (key: string, value: string) => {
      stored[key] = value;
    },
  },
  history: {
    pushState: (_state: unknown, _title: string, url: string) => {
      pushes.push(historyUrl(url));
    },
    replaceState: (_state: unknown, _title: string, url: string) => {
      replaces.push(historyUrl(url));
    },
  },
});

Object.assign(globalThis, {
  fetch: async () =>
    new Response(JSON.stringify({ cwd: '/work', home: '/home', initialId: null, commands: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
});

const {
  applyHashChange,
  applySessionEvent,
  applyStreamEnd,
  reconnect,
  selectSession,
  store,
  token,
} = await import('../../static/state.ts');

function row(id: string): SessionSummary {
  return {
    id,
    agent: 'default',
    model: 'faux/faux-1',
    cwd: '/work',
    activity: 1,
    state: 'idle',
    prompt: '',
  };
}

function emptyChat() {
  return { transcript: [], context: undefined, cache: undefined };
}

test('boot strips the token and stores it only after config succeeds', async () => {
  assert.equal(token, 'secret');
  assert.equal(stored['slopq-gui-token'], undefined);
  assert.deepEqual(replaces, ['/#session=from-url&item=item%3A1']);
  assert.equal(location.hash, '#session=from-url&item=item%3A1');
  const state = store.get();
  assert.equal(state.selectedId, 'from-url');
  assert.equal(state.itemId, 'item:1');
  assert.ok(state.itemRequest > 0);
  await reconnect();
  assert.equal(stored['slopq-gui-token'], 'secret');
});

test('selecting a session pushes once and reselecting or retargeting an item follows the rules', () => {
  store.set((prev) => ({
    ...prev,
    selectedId: null,
    itemId: null,
    mobileOpen: false,
    sessions: { rows: new Map(), loaded: true },
    chat: emptyChat(),
  }));
  location.hash = '';
  pushes.length = 0;
  replaces.length = 0;

  selectSession('a');
  assert.equal(store.get().selectedId, 'a');
  assert.equal(store.get().itemId, null);
  assert.deepEqual(pushes, ['/#session=a']);
  assert.equal(replaces.length, 0);

  selectSession('a');
  assert.deepEqual(pushes, ['/#session=a']);

  selectSession('b');
  assert.deepEqual(pushes, ['/#session=a', '/#session=b']);

  selectSession('b', 'm:0');
  assert.equal(store.get().selectedId, 'b');
  assert.equal(store.get().itemId, 'm:0');
  assert.deepEqual(pushes, ['/#session=a', '/#session=b', '/#session=b&item=m%3A0']);
  const request = store.get().itemRequest;
  selectSession('b', 'm:0');
  assert.deepEqual(pushes, ['/#session=a', '/#session=b', '/#session=b&item=m%3A0']);
  assert.equal(store.get().itemRequest, request + 1);
});

test('Back, Forward and pasted links update the selection without adding history', () => {
  store.set((prev) => ({
    ...prev,
    selectedId: 'b',
    itemId: 'm:0',
    sessions: {
      rows: new Map([
        ['a', row('a')],
        ['b', row('b')],
      ]),
      loaded: true,
    },
    chat: emptyChat(),
  }));
  pushes.length = 0;
  replaces.length = 0;
  location.hash = '#session=a';
  applyHashChange();
  assert.equal(store.get().selectedId, 'a');
  assert.equal(store.get().itemId, null);
  location.hash = '#session=b&item=m%3A0';
  applyHashChange();
  assert.equal(store.get().selectedId, 'b');
  assert.equal(store.get().itemId, 'm:0');
  const request = store.get().itemRequest;
  applyHashChange();
  assert.equal(store.get().itemRequest, request + 1);
  assert.equal(pushes.length, 0);
  assert.equal(replaces.length, 0);
});

test('a hash without a session keeps the current selection and restores the URL', () => {
  store.set((prev) => ({
    ...prev,
    selectedId: 'b',
    itemId: 'm:0',
    sessions: { rows: new Map([['b', row('b')]]), loaded: true },
    chat: emptyChat(),
  }));
  pushes.length = 0;
  replaces.length = 0;
  location.hash = '#';
  applyHashChange();
  assert.equal(store.get().selectedId, 'b');
  assert.equal(store.get().itemId, 'm:0');
  assert.equal(location.hash, '#session=b&item=m%3A0');
  assert.deepEqual(pushes, []);
  assert.deepEqual(replaces, ['/#session=b&item=m%3A0']);
  location.hash = '#item=x';
  applyHashChange();
  assert.equal(store.get().selectedId, 'b');
  assert.equal(store.get().itemId, 'm:0');
  assert.equal(location.hash, '#session=b&item=m%3A0');
  assert.deepEqual(pushes, []);
  assert.deepEqual(replaces, ['/#session=b&item=m%3A0', '/#session=b&item=m%3A0']);

  store.set((prev) => ({ ...prev, selectedId: null, itemId: null }));
  location.hash = '#';
  applyHashChange();
  assert.equal(location.hash, '#');
  assert.deepEqual(pushes, []);
  assert.deepEqual(replaces, ['/#session=b&item=m%3A0', '/#session=b&item=m%3A0']);
});

test('deleting the selected session leaves a newer link hash alone', () => {
  store.set((prev) => ({
    ...prev,
    selectedId: 'old',
    itemId: null,
    sessions: { rows: new Map([['old', row('old')]]), loaded: true },
    chat: emptyChat(),
  }));
  location.hash = '#session=new';
  pushes.length = 0;
  replaces.length = 0;
  applySessionEvent({ remove: ['old'] });
  assert.equal(store.get().selectedId, null);
  assert.equal(location.hash, '#session=new');
  assert.equal(replaces.length, 0);
  applyHashChange();
  assert.equal(store.get().selectedId, 'new');
});

test('automatic selection and deleting the selected session replace the URL', () => {
  store.set((prev) => ({
    ...prev,
    initialId: 'wanted',
    selectedId: null,
    itemId: null,
    sessions: { rows: new Map(), loaded: false },
    chat: emptyChat(),
  }));
  location.hash = '';
  pushes.length = 0;
  replaces.length = 0;
  applySessionEvent({ full: true, upsert: [row('other'), row('wanted')] });
  let state = store.get();
  assert.equal(state.selectedId, 'wanted');
  assert.deepEqual(replaces, ['/#session=wanted']);
  assert.equal(pushes.length, 0);

  location.hash = '#session=wanted';
  replaces.length = 0;
  applySessionEvent({ remove: ['wanted'] });
  state = store.get();
  assert.equal(state.selectedId, null);
  assert.equal(state.itemId, null);
  assert.deepEqual(replaces, ['/']);
  assert.equal(location.hash, '');
});

test('an unknown session in the URL is not replaced by an automatic selection', () => {
  store.set((prev) => ({
    ...prev,
    selectedId: 'missing',
    itemId: null,
    initialId: 'other',
    sessions: { rows: new Map(), loaded: false },
    streamError: null,
    chat: emptyChat(),
  }));
  location.hash = '#session=missing';
  pushes.length = 0;
  replaces.length = 0;
  applySessionEvent({ full: true, upsert: [row('other')] });
  let state = store.get();
  assert.equal(state.selectedId, 'missing');
  assert.equal(pushes.length, 0);
  assert.equal(replaces.length, 0);
  applyStreamEnd('missing', 'Session was deleted', true);
  state = store.get();
  assert.equal(state.selectedId, 'missing');
  assert.deepEqual(state.streamError, { message: 'Session was deleted', permanent: true });
});
