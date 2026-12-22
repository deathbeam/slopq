import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { configDir, readSettings } from '../src/config.ts';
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
