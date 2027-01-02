import assert from 'node:assert/strict';
import test from 'node:test';

import { stubBrowser } from './support.ts';

stubBrowser();
const { selectSession, store } = await import('../../static/state.ts');

test('switching sessions clears the last response timing', () => {
  store.set((prev) => ({
    ...prev,
    selectedId: 'a',
    itemId: null,
    chat: {
      transcript: [],
      context: undefined,
      cache: undefined,
      timing: { firstTokenMs: 1200, tokensPerSecond: 42 },
    },
  }));
  selectSession('b');
  assert.equal(store.get().chat.timing, undefined);
});
