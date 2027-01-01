import assert from 'node:assert/strict';
import test from 'node:test';

import type { SessionSummary } from '@slopq/cli';

Object.assign(globalThis, {
  location: { hash: '', pathname: '/' },
  localStorage: { getItem: () => null, setItem: () => {} },
  history: { pushState: () => {}, replaceState: () => {} },
});
const { applySessionEvent, applyStreamEnd, store } = await import('../../static/state.ts');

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

test('removing the selected session clears the GUI selection and stream state', () => {
  const attached = row('attached');
  const other = row('other');
  const chat = {
    transcript: [{ kind: 'notice' }] as never,
    context: { tokens: 1 } as never,
    cache: undefined,
  };
  store.set((prev) => ({
    ...prev,
    sessions: {
      rows: new Map([
        [attached.id, attached],
        [other.id, other],
      ]),
      loaded: true,
    },
    selectedId: attached.id,
    liveState: { id: attached.id, state: 'idle' },
    streamError: { message: 'Session deleted', permanent: true },
    chat,
  }));

  applySessionEvent({ remove: [other.id] });
  let state = store.get();
  assert.equal(state.selectedId, attached.id);
  assert.equal(state.liveState?.id, attached.id);
  assert.equal(state.streamError?.message, 'Session deleted');
  assert.equal(state.chat, chat);
  assert.ok(state.sessions.rows.has(attached.id));
  assert.ok(!state.sessions.rows.has(other.id));

  applySessionEvent({ remove: [attached.id] });
  state = store.get();
  assert.equal(state.selectedId, null);
  assert.equal(state.liveState, null);
  assert.equal(state.streamError, null);
  assert.deepEqual(state.chat, { transcript: [], context: undefined, cache: undefined });
  assert.ok(!state.sessions.rows.has(attached.id));

  store.set((prev) => ({
    ...prev,
    sessions: {
      rows: new Map([
        [attached.id, attached],
        [other.id, other],
      ]),
      loaded: true,
    },
    selectedId: attached.id,
    liveState: { id: attached.id, state: 'idle' },
    streamError: { message: 'Session deleted', permanent: true },
    chat,
  }));
  applySessionEvent({ full: true, upsert: [other] });
  state = store.get();
  assert.equal(state.selectedId, null);
  assert.equal(state.liveState, null);
  assert.equal(state.streamError, null);
  assert.deepEqual(state.chat, { transcript: [], context: undefined, cache: undefined });
  assert.ok(state.sessions.rows.has(other.id));
  assert.ok(!state.sessions.rows.has(attached.id));
});

test('selecting a session before its row arrives survives unrelated list updates', () => {
  const selected = row('created');
  const other = row('other');
  const chat = {
    transcript: [{ kind: 'notice' }] as never,
    context: { tokens: 1 } as never,
    cache: undefined,
  };
  store.set((prev) => ({
    ...prev,
    sessions: { rows: new Map([[other.id, other]]), loaded: true },
    selectedId: selected.id,
    liveState: { id: selected.id, state: 'running' },
    streamError: null,
    chat,
  }));

  applySessionEvent({ upsert: [row('another')] });
  let state = store.get();
  assert.equal(state.selectedId, selected.id);
  assert.equal(state.liveState?.id, selected.id);
  assert.equal(state.chat, chat);
  assert.ok(state.sessions.rows.has(other.id));
  assert.ok(!state.sessions.rows.has(selected.id));

  applySessionEvent({ upsert: [selected] });
  state = store.get();
  assert.equal(state.selectedId, selected.id);
  assert.ok(state.sessions.rows.has(selected.id));

  applySessionEvent({ remove: [selected.id] });
  state = store.get();
  assert.equal(state.selectedId, null);
  assert.equal(state.liveState, null);
  assert.equal(state.streamError, null);
  assert.deepEqual(state.chat, { transcript: [], context: undefined, cache: undefined });
  assert.ok(!state.sessions.rows.has(selected.id));
});

test('missing stream end clears with removal in either order and still shows for unlisted sessions', () => {
  const attached = row('attached');
  const other = row('other');
  const chat = {
    transcript: [{ kind: 'notice' }] as never,
    context: { tokens: 1 } as never,
    cache: undefined,
  };
  function setup(selectedId: string, rows: SessionSummary[]) {
    store.set((prev) => ({
      ...prev,
      sessions: { rows: new Map(rows.map((item) => [item.id, item])), loaded: true },
      selectedId,
      liveState: { id: selectedId, state: 'idle' },
      streamError: null,
      chat,
    }));
  }

  setup(attached.id, [attached]);
  applyStreamEnd(attached.id, 'Session deleted', true);
  let state = store.get();
  assert.deepEqual(state.streamError, { message: 'Session deleted', permanent: true });
  applySessionEvent({ remove: [attached.id] });
  state = store.get();
  assert.equal(state.selectedId, null);
  assert.equal(state.liveState, null);
  assert.equal(state.streamError, null);
  assert.deepEqual(state.chat, { transcript: [], context: undefined, cache: undefined });

  setup(attached.id, [attached]);
  applySessionEvent({ remove: [attached.id] });
  state = store.get();
  assert.equal(state.selectedId, null);
  assert.equal(state.streamError, null);
  applyStreamEnd(attached.id, 'Session deleted', true);
  state = store.get();
  assert.equal(state.selectedId, null);
  assert.equal(state.liveState, null);
  assert.equal(state.streamError, null);
  assert.deepEqual(state.chat, { transcript: [], context: undefined, cache: undefined });

  setup(attached.id, [other]);
  applyStreamEnd(attached.id, 'Unknown session', true);
  state = store.get();
  assert.equal(state.selectedId, attached.id);
  assert.deepEqual(state.streamError, { message: 'Unknown session', permanent: true });
});
