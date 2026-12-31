import assert from 'node:assert/strict';
import test from 'node:test';

import { completionBefore, completionRange } from '../../static/completion.ts';

test('completion asks only for the text before the cursor on the first line after a command name', () => {
  assert.equal(completionBefore('/set --', 7), '/set --');
  assert.equal(completionBefore('/set --title x', 7), '/set --');
  assert.equal(completionBefore('/set --title x', 5), '/set ');
  assert.equal(completionBefore('/set --title x', null), null);
  assert.equal(completionBefore('plain /set --', 13), null);
  assert.equal(completionBefore('//set --', 8), null);
  assert.equal(completionBefore('/set', 4), null);
  assert.equal(completionBefore('/ ', 2), null);
  assert.equal(completionBefore('/set ', 1), null);
  assert.equal(completionBefore('/attach \nnext', 11), null);
  assert.equal(completionBefore('/attach \nnext', 8), '/attach ');
});

test('completion replaces the prefix and a matching closing quote after the cursor', () => {
  assert.deepEqual(completionRange('/set --mod', '/set --mod', '--mod', '--model'), {
    start: 5,
    end: 10,
  });
  assert.deepEqual(completionRange('/set --mod --title x', '/set --mod', '--mod', '--model'), {
    start: 5,
    end: 10,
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
