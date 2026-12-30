import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionSubject, shortenText } from '@slopq/cli';

test('sessionSubject keeps 80 code points and marks shortened text with an ellipsis', () => {
  assert.equal(sessionSubject('a'.repeat(80)), 'a'.repeat(80));
  assert.equal(sessionSubject('a'.repeat(81)), `${'a'.repeat(79)}…`);
  const emoji = sessionSubject(`${'a'.repeat(78)}😀zz`);
  assert.equal(emoji, `${'a'.repeat(78)}😀…`);
  assert.equal(Array.from(emoji).length, 80);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji));
  assert.equal(sessionSubject('a'.repeat(78) + '😀'), 'a'.repeat(78) + '😀');
});

test('shortenText handles tiny limits and large inputs without splitting emoji', () => {
  assert.equal(shortenText('abcdef', 0), '');
  assert.equal(shortenText('abcdef', 1), '…');
  assert.equal(shortenText('😀😀😀😀😀😀', 5), '😀😀😀😀…');
  assert.equal(shortenText('😀'.repeat(100_000), 5), '😀😀😀😀…');
});
