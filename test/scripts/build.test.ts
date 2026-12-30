import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));

test('build ships compiled GUI modules, static assets and listed package directories', (t) => {
  const outputDir = mkdtempSync(join(tmpdir(), 'slopq-build-'));
  t.after(() => rmSync(outputDir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [join(repo, 'scripts/build.ts'), outputDir], {
    cwd: repo,
    env: { ...process.env, PATH: `${join(repo, 'node_modules/.bin')}:${process.env.PATH ?? ''}` },
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  for (const entry of readdirSync(join(repo, 'packages/extensions'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const dir of ['agents', 'skills', 'src']) {
      if (!existsSync(join(repo, 'packages/extensions', entry.name, dir))) continue;
      assert.ok(
        existsSync(join(outputDir, entry.name, dir)),
        `${entry.name}/${dir} is missing from the build`,
      );
    }
  }
  const sourceDir = join(repo, 'packages/extensions/gui/static');
  const distDir = join(outputDir, 'gui/static');
  const distNames = readdirSync(distDir);
  for (const name of readdirSync(sourceDir)) {
    if (name.endsWith('.d.ts')) {
      assert.ok(!distNames.includes(name), name);
    } else if (name.endsWith('.ts')) {
      assert.ok(distNames.includes(`${name.slice(0, -3)}.js`), name);
      assert.ok(!distNames.includes(name), name);
    } else {
      assert.ok(distNames.includes(name), name);
    }
  }
  assert.ok(
    distNames.every((name) => !name.endsWith('.ts')),
    distNames.join(', '),
  );
});
