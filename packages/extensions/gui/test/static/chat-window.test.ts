import assert from 'node:assert/strict';
import test from 'node:test';

import { chatWindow } from '../../static/chat-window.ts';

test('chat window follows the tail or pins the first drawn item by id', () => {
  const items = Array.from({ length: 500 }, (_, index) => ({ id: `item-${index}` }));
  function ids(value: readonly { id: string }[]) {
    return value.map((item) => item.id);
  }
  assert.deepEqual(ids(chatWindow(items, null, true, 10)), ids(items.slice(-10)));
  assert.deepEqual(ids(chatWindow(items, 'item-495', true, 10)), ids(items.slice(-10)));
  assert.deepEqual(ids(chatWindow(items, 'item-495', false, 10)), ids(items.slice(495)));
  assert.deepEqual(ids(chatWindow(items, 'missing', false, 10)), ids(items.slice(-10)));

  const appended = [...items, { id: 'new' }];
  assert.deepEqual(ids(chatWindow(appended, 'item-495', false, 10)), [
    'item-495',
    'item-496',
    'item-497',
    'item-498',
    'item-499',
    'new',
  ]);
  const inserted = [...appended.slice(0, 497), { id: 'saved-thinking' }, ...appended.slice(497)];
  assert.deepEqual(ids(chatWindow(inserted, 'item-495', false, 10)), [
    'item-495',
    'item-496',
    'saved-thinking',
    'item-497',
    'item-498',
    'item-499',
    'new',
  ]);
  assert.deepEqual(ids(chatWindow(appended, 'item-100', true, 10)), ids(appended.slice(100)));
  assert.deepEqual(ids(chatWindow(appended, null, true, 10)), ids(appended.slice(-10)));
});
