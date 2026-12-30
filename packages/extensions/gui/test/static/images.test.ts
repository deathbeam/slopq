import assert from 'node:assert/strict';
import test from 'node:test';

import { imageViews } from '../../static/images.ts';

test('image views use same-origin tokenized urls, alt text and skip blocks without files', () => {
  const views = imageViews(
    [
      { file: 'one.png', mimeType: 'image/png', data: null },
      { mimeType: 'image/png', data: 'AAAA' },
      { file: 'two.jpg', mimeType: 'image/jpeg', data: null },
    ],
    'You',
    'a b',
  );
  assert.deepEqual(views, [
    {
      key: 'one.png:0',
      src: '/api/images/one.png?token=a%20b',
      alt: 'You image 1',
    },
    {
      key: 'two.jpg:2',
      src: '/api/images/two.jpg?token=a%20b',
      alt: 'You image 2',
    },
  ]);
  assert.equal(imageViews([], 'You', 'secret').length, 0);
  assert.equal(imageViews(undefined, 'You', 'secret').length, 0);
});
