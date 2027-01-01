import assert from 'node:assert/strict';
import test from 'node:test';

import { chatWindow, pageSize, targetWindow } from '../../static/chat-window.ts';

function ids(value: readonly { id: string }[]) {
  return value.map((item) => item.id);
}

test('chat window follows the tail or pins the first drawn item by id', () => {
  const items = Array.from({ length: 500 }, (_, index) => ({ id: `item-${index}` }));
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

test('target window keeps a page before the target and falls back when missing', () => {
  const short = Array.from({ length: 5 }, (_, index) => ({ id: `item-${index}` }));
  const atEnd = targetWindow(short, 'item-4');
  assert.deepEqual(atEnd, { following: false, firstId: 'item-0' });
  assert.deepEqual(ids(chatWindow(short, atEnd!.firstId, atEnd!.following)), ids(short));

  const items = Array.from({ length: 500 }, (_, index) => ({ id: `item-${index}` }));
  const middle = targetWindow(items, 'item-250');
  assert.deepEqual(middle, { following: false, firstId: 'item-50' });
  const visible = chatWindow(items, middle!.firstId, middle!.following);
  assert.equal(visible[0]?.id, 'item-50');
  assert.equal(visible.length, 450);
  assert.ok(visible.some((item) => item.id === 'item-250'));
  assert.deepEqual(targetWindow(items, 'item-499'), {
    following: false,
    firstId: 'item-299',
  });
  assert.equal(targetWindow(items, 'missing'), null);
  assert.deepEqual(ids(chatWindow(items, null, true)), ids(items.slice(-pageSize)));
});
