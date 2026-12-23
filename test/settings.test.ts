import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { configDir, readSettings } from '../src/config.ts';
import { readRetrySettings } from '../src/retry.ts';
import { localHome } from './home.ts';

test('settings reader treats only a missing file as empty and never echoes malformed contents', (t) => {
  localHome(t);
  const path = join(configDir(), 'settings.json');
  assert.deepEqual(readSettings(), {});
  writeFileSync(path, JSON.stringify({ combos: { cheap: ['faux/faux-1'] }, future: { ok: true } }));
  assert.deepEqual(readSettings(), {
    combos: { cheap: ['faux/faux-1'] },
    future: { ok: true },
  });
  const secret = 'DO_NOT_PRINT_THIS_SETTING';
  for (const source of [`{"secret":"${secret}"`, `["${secret}"]`]) {
    writeFileSync(path, source);
    assert.throws(
      () => readSettings(),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(path));
        assert.doesNotMatch(error.message, new RegExp(secret));
        return true;
      },
    );
  }
});

test('retry settings have defaults, accept custom values and zero, and reject invalid fields', (t) => {
  localHome(t);
  assert.deepEqual(readRetrySettings({}), {
    maxRetries: 3,
    baseDelayMs: 2000,
    maxDelayMs: 60000,
  });
  assert.deepEqual(
    readRetrySettings({ retry: { maxRetries: 5, baseDelayMs: 25, maxDelayMs: 100 } }),
    { maxRetries: 5, baseDelayMs: 25, maxDelayMs: 100 },
  );
  assert.deepEqual(readRetrySettings({ retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 } }), {
    maxRetries: 0,
    baseDelayMs: 0,
    maxDelayMs: 0,
  });
  assert.deepEqual(
    readRetrySettings({ retry: { baseDelayMs: 2147483647, maxDelayMs: 2147483647 } }),
    { maxRetries: 3, baseDelayMs: 2147483647, maxDelayMs: 2147483647 },
  );
  for (const [retry, pattern] of [
    [null, /retry must be an object/],
    [[], /retry must be an object/],
    [{ maxRetries: -1 }, /retry\.maxRetries must be a non-negative integer/],
    [{ maxRetries: 1.5 }, /retry\.maxRetries must be a non-negative integer/],
    [{ maxRetries: '3' }, /retry\.maxRetries must be a non-negative integer/],
    [
      { maxRetries: Number.MAX_SAFE_INTEGER + 1 },
      /retry\.maxRetries must be a non-negative integer/,
    ],
    [
      { baseDelayMs: -1 },
      /retry\.baseDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { baseDelayMs: 0.5 },
      /retry\.baseDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { baseDelayMs: 2147483648 },
      /retry\.baseDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { baseDelayMs: Number.NaN },
      /retry\.baseDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { maxDelayMs: Number.POSITIVE_INFINITY },
      /retry\.maxDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { maxDelayMs: 0.5 },
      /retry\.maxDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { maxDelayMs: 2147483648 },
      /retry\.maxDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
    [
      { maxDelayMs: false },
      /retry\.maxDelayMs must be an integer between 0 and 2147483647 inclusive/,
    ],
  ] as const) {
    assert.throws(() => readRetrySettings({ retry }), pattern);
  }
});
