import assert from 'node:assert/strict';
import test from 'node:test';

import { completionBefore, completionRange } from '../../static/completion.ts';

test('completion asks only for the text before the cursor on the first line after a command name', () => {
  assert.equal(completionBefore('/edit --', 8), '/edit --');
  assert.equal(completionBefore('/edit --title x', 8), '/edit --');
  assert.equal(completionBefore('/edit --title x', 6), '/edit ');
  assert.equal(completionBefore('/edit --title x', null), null);
  assert.equal(completionBefore('plain /edit --', 14), null);
  assert.equal(completionBefore('//edit --', 9), null);
  assert.equal(completionBefore('/edit', 5), null);
  assert.equal(completionBefore('/ ', 2), null);
  assert.equal(completionBefore('/edit ', 1), null);
  assert.equal(completionBefore('/attach \nnext', 11), null);
  assert.equal(completionBefore('/attach \nnext', 8), '/attach ');
});

test('completion replaces the prefix and a matching closing quote after the cursor', () => {
  assert.deepEqual(completionRange('/edit --mod', '/edit --mod', '--mod', '--model'), {
    start: 6,
    end: 11,
  });
  assert.deepEqual(completionRange('/edit --mod --title x', '/edit --mod', '--mod', '--model'), {
    start: 6,
    end: 11,
  });
  assert.deepEqual(
    completionRange('/new --cwd "dir"', '/new --cwd "dir', '"dir', '"dir with space/"'),
    { start: 11, end: 16 },
  );
  assert.deepEqual(completionRange('/new --cwd "my dir"', '/new --cwd ', '', '"other dir/"'), {
    start: 11,
    end: 11,
  });
  assert.deepEqual(completionRange('/new --cwd x"', '/new --cwd x', 'x', '"a/"'), {
    start: 11,
    end: 12,
  });
});
