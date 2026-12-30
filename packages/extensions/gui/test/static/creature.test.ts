import assert from 'node:assert/strict';
import test from 'node:test';

import { creature, creatureSvg, iconPaths } from '../../static/creature.ts';

const requested = ['default', 'explorer', 'orchestrator', 'researcher', 'reviewer', 'worker'];

test('creatures are pure, symmetric and deterministic', () => {
  for (const name of [...requested, 'night-baker', 'Moss Bot', 'noémie', '']) {
    const first = creature(name);
    assert.deepEqual(creature(name), first);
    assert.match(first.color, /^#[0-9a-f]{6}$/);
    assert.match(first.accent, /^#[0-9a-f]{6}$/);
    assert.equal(first.eyes.length, 2);
    assert.notDeepEqual(first.eyes[0], first.eyes[1]);
    const cells = new Map(first.pixels.map(([x, y, tint]) => [`${x},${y}`, tint]));
    for (const [x, y, tint] of first.pixels) {
      assert.ok(x >= 0 && x <= 9 && y >= 0 && y <= 9);
      assert.ok(tint === 0 || tint === 1);
      assert.equal(cells.get(`${9 - x},${y}`), tint);
    }
    assert.ok(first.eyes.every(([x, y]) => !cells.has(`${x},${y}`)));
  }
});

test('requested names are visibly distinct without special cases', () => {
  const signatures = new Set(requested.map((name) => JSON.stringify(creature(name))));
  const colors = new Set(requested.map((name) => creature(name).color));
  const shapes = new Set(requested.map((name) => JSON.stringify(creature(name).pixels)));
  assert.equal(signatures.size, requested.length);
  assert.equal(colors.size, requested.length);
  assert.equal(shapes.size, requested.length);
});

test('second tint stays in a solid region instead of a stripe pattern', () => {
  for (let index = 0; index < 200; index++) {
    const { pixels } = creature(`sample-${index}`);
    const tinted = pixels.filter(([, , tint]) => tint === 1);
    if (tinted.length === 0) continue;
    const lower = tinted.every(([, y]) => y >= 6);
    const feet = tinted.every(([, y]) => y >= 8);
    const ears = tinted.every(([, y]) => y <= 1);
    assert.ok(lower || feet || ears, `sample-${index} has a non-solid tint`);
  }
});

test('svg output contains only generated pixels and palette colors', () => {
  const svg = creatureSvg('<img onerror=alert(1)>');
  assert.match(svg, /^<svg /);
  assert.doesNotMatch(svg, /<img|onerror|script/i);
  assert.ok((svg.match(/<path /g) ?? []).length >= 1);
  assert.match(svg, /fill="#[0-9a-f]{6}"/);
  assert.match(svg, /fill="#08070c"/);
});

test('icons are compact pixel paths and reject unknown names', () => {
  for (const name of [
    'arrow',
    'plus',
    'running',
    'done',
    'failed',
    'waiting',
    'pending',
    'thought',
    'copy',
    'logo',
    'player',
    'menu',
    'info',
    'search',
    'stop',
  ]) {
    const paths = iconPaths(name);
    assert.match(paths, /^<path /, name);
    assert.doesNotMatch(paths, /<img|script|onerror/i, name);
  }
  assert.match(iconPaths('logo'), /var\(--sprite-ink\)/);
  assert.equal(iconPaths('missing'), '');
});
