import assert from 'node:assert/strict';
import test from 'node:test';

const stored: Record<string, string> = { 'slopq-gui-token': 'stored-token' };

const location = {
  hash: '#token=bad-token&session=s1',
  pathname: '/',
  origin: 'http://127.0.0.1:1',
};

Object.assign(globalThis, {
  location,
  localStorage: {
    getItem: (key: string) => stored[key] ?? null,
    setItem: (key: string, value: string) => {
      stored[key] = value;
    },
  },
  history: { pushState: () => {}, replaceState: () => {} },
  fetch: async () =>
    new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }),
});
const { reconnect, store, token } = await import('../../static/state.ts');

test('a rejected launch token does not replace the stored token', async () => {
  assert.equal(token, 'bad-token');
  assert.equal(stored['slopq-gui-token'], 'stored-token');
  await reconnect();
  assert.equal(stored['slopq-gui-token'], 'stored-token');
  assert.equal(store.get().bootError, 'Unauthorized');
});
