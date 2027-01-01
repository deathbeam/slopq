import assert from 'node:assert/strict';
import test from 'node:test';

import { stubBrowser } from './support.ts';

const { stored } = stubBrowser({
  hash: '#token=bad-token&session=s1',
  stored: { 'slopq-gui-token': 'stored-token' },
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
