import assert from 'node:assert/strict';
import test from 'node:test';

import { createClock } from '../static/clock.js';

test('clock runs one timer while listeners exist', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 });
  const clock = createClock(50);
  const seen = [];
  function first(now) {
    seen.push(['first', now]);
  }
  function second(now) {
    seen.push(['second', now]);
  }
  clock.add(first);
  clock.add(second);
  t.mock.timers.tick(50);
  assert.deepEqual(seen, [
    ['first', 1050],
    ['second', 1050],
  ]);
  clock.remove(first);
  t.mock.timers.tick(50);
  assert.deepEqual(seen.slice(2), [['second', 1100]]);
  clock.remove(second);
  t.mock.timers.tick(50);
  assert.equal(seen.length, 3);
  clock.add(first);
  t.mock.timers.tick(50);
  assert.deepEqual(seen.slice(3), [['first', 1200]]);
});
