import assert from 'node:assert/strict';
import test from 'node:test';

import type { RowItem } from '@slopq/cli/transcript';

Object.assign(globalThis, {
  location: { hash: '', pathname: '/' },
  sessionStorage: { getItem: () => null, setItem: () => {} },
  history: { replaceState: () => {} },
});
const { rowState } = await import('../../static/chat.ts');

function row(overrides: Partial<RowItem>): RowItem {
  return {
    kind: 'row',
    id: 'row',
    type: 'notice',
    status: 'done',
    name: 'sample',
    preview: '',
    ...overrides,
  };
}

test('row markers keep thinking and notice tones distinct and state precedence intact', () => {
  assert.deepEqual(rowState(row({ type: 'thinking' })), { icon: 'thought', tone: 'neutral' });
  assert.deepEqual(rowState(row({ type: 'notice' })), { icon: 'info', tone: 'notice' });
  assert.deepEqual(rowState(row({ type: 'tool' })), { icon: 'done', tone: 'ok' });
  assert.deepEqual(rowState(row({ type: 'queued', status: 'queued' })), {
    icon: 'pending',
    tone: 'pending',
  });
  assert.deepEqual(rowState(row({ type: 'notice', status: 'failed' })), {
    icon: 'failed',
    tone: 'error',
  });
  assert.deepEqual(rowState(row({ type: 'thinking', status: 'running' })), {
    icon: 'running',
    tone: 'running',
  });
});
