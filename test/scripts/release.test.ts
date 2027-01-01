import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { home } from '../support/home.ts';

const repo = fileURLToPath(new URL('../..', import.meta.url));

type LockFile = { packages: Record<string, { name?: string; version?: string }> };

async function fixture(t: TestContext, options: { tag?: boolean } = {}) {
  const h = home(t, { packages: false });
  const cwd = join(h.env.HOME, 'project');
  mkdirSync(join(cwd, 'scripts'), { recursive: true });
  copyFileSync(join(repo, 'scripts/release.ts'), join(cwd, 'scripts/release.ts'));
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}\n');
  const lock: LockFile = { packages: {} };
  function git(args: string[]) {
    const result = spawnSync('git', args, { cwd, env: h.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  function writeFile(path: string, content: string) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  function writeManifest(dir: string, manifest: Record<string, unknown>) {
    writeFile(`${dir}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`);
    lock.packages[dir] = { name: String(manifest.name), version: String(manifest.version) };
    writeFile('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
  }
  function readManifest(dir: string) {
    return JSON.parse(readFileSync(join(cwd, dir, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
    };
  }
  function setVersion(dir: string, version: string) {
    writeManifest(dir, { ...readManifest(dir), version });
  }
  function commit(message: string) {
    git(['add', '--all']);
    git(['commit', '-q', '-m', message]);
  }

  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'tag.gpgsign', 'false']);

  writeManifest('packages/cli', { name: '@slopq/cli', version: '1.0.0' });
  for (const name of ['changed', 'testonly', 'kept', 'untouched']) {
    writeManifest(`packages/extensions/${name}`, { name: `@slopq/${name}`, version: '1.0.0' });
    writeFile(`packages/extensions/${name}/index.ts`, `export const ${name} = 1;\n`);
    writeFile(`packages/extensions/${name}/test/${name}.test.ts`, 'export {};\n');
  }
  commit('Initial packages');
  if (options.tag !== false) git(['tag', 'v1.0.0']);

  writeFile('packages/extensions/changed/index.ts', 'export const changed = 2;\n');
  commit('Change changed package');
  writeFile('packages/extensions/testonly/test/testonly.test.ts', 'export const test = 2;\n');
  commit('Change testonly tests');
  writeFile('packages/extensions/kept/index.ts', 'export const kept = 2;\n');
  setVersion('packages/extensions/kept', '1.2.0');
  commit('Bump kept package by hand');
  writeManifest('packages/extensions/new', { name: '@slopq/new', version: '0.3.0' });
  writeFile('packages/extensions/new/index.ts', 'export const fresh = 1;\n');
  commit('Add new package');

  function run(version: string) {
    return spawnSync(process.execPath, ['scripts/release.ts', version], {
      cwd,
      env: h.env,
      encoding: 'utf8',
      timeout: 20000,
    });
  }

  return { commit, cwd, git, readManifest, run, setVersion };
}

test('releases bumped, hand-bumped and new packages with lock file and notes', async (t) => {
  const f = await fixture(t);
  const head = f.git(['rev-parse', 'HEAD']);
  const expectedLock = JSON.parse(
    readFileSync(join(f.cwd, 'package-lock.json'), 'utf8'),
  ) as LockFile;
  expectedLock.packages['packages/cli']!.version = '1.1.0';
  expectedLock.packages['packages/extensions/changed']!.version = '1.0.1';
  expectedLock.packages['packages/extensions/kept']!.version = '1.2.0';

  const result = f.run('1.1.0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  for (const [dir, version] of [
    ['packages/cli', '1.1.0'],
    ['packages/extensions/changed', '1.0.1'],
    ['packages/extensions/kept', '1.2.0'],
    ['packages/extensions/new', '0.3.0'],
    ['packages/extensions/testonly', '1.0.0'],
    ['packages/extensions/untouched', '1.0.0'],
  ] as const) {
    assert.equal(f.readManifest(dir).version, version, dir);
  }
  assert.equal(
    readFileSync(join(f.cwd, 'package-lock.json'), 'utf8'),
    `${JSON.stringify(expectedLock, null, 2)}\n`,
  );

  const notes = result.stdout;
  assert.ok(notes.startsWith('## Packages\n\n'), notes);
  for (const line of [
    '- @slopq/cli: 1.0.0 -> 1.1.0',
    '- @slopq/changed: 1.0.0 -> 1.0.1',
    '- @slopq/kept: 1.0.0 -> 1.2.0',
    '- @slopq/new: 0.3.0 (new package)',
  ]) {
    assert.ok(notes.includes(`${line}\n`), notes);
  }
  assert.ok(!notes.includes('@slopq/testonly'), notes);
  assert.ok(!notes.includes('@slopq/untouched'), notes);
  const commits = f.git(['log', '--no-merges', '--format=- %h %s', 'v1.0.0..HEAD']).split('\n');
  assert.equal(commits.length, 4);
  for (const commit of commits) assert.ok(notes.includes(`${commit}\n`), notes);
  assert.ok(
    notes.endsWith(
      '**Full Changelog**: https://github.com/deathbeam/slopq/compare/v1.0.0...v1.1.0\n',
    ),
    notes,
  );
  assert.equal(f.git(['rev-parse', 'HEAD']), head);
  assert.equal(f.git(['tag', '--list']), 'v1.0.0');
});

test('accepts a CLI version already set by hand and lists bumps since the tag', async (t) => {
  const f = await fixture(t);
  f.setVersion('packages/cli', '1.1.0');
  f.setVersion('packages/extensions/changed', '1.0.1');
  f.commit('Apply manual bumps');

  const result = f.run('1.1.0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.git(['status', '--porcelain']), '');
  for (const line of [
    '- @slopq/cli: 1.0.0 -> 1.1.0',
    '- @slopq/changed: 1.0.0 -> 1.0.1',
    '- @slopq/kept: 1.0.0 -> 1.2.0',
  ]) {
    assert.ok(result.stdout.includes(`${line}\n`), result.stdout);
  }
});

test('rejects invalid and non-newer versions without changing files', async (t) => {
  const f = await fixture(t);
  const manifestBefore = readFileSync(join(f.cwd, 'packages/cli/package.json'), 'utf8');
  const lockBefore = readFileSync(join(f.cwd, 'package-lock.json'), 'utf8');
  for (const [version, message] of [
    ['1.0', /Invalid version "1\.0"/],
    ['v1.1.0', /Invalid version "v1\.1\.0"/],
    ['1.0.0-beta.1', /Invalid version "1\.0\.0-beta\.1"/],
    ['0.0.018', /Invalid version "0\.0\.018"/],
    ['1.0.0', /Version 1\.0\.0 is not newer than previous release v1\.0\.0/],
    ['0.9.0', /Version 0\.9\.0 is not newer than previous release v1\.0\.0/],
  ] as const) {
    const result = f.run(version);
    assert.equal(result.status, 1, version);
    assert.equal(result.stdout, '', version);
    assert.match(result.stderr, message, version);
    assert.equal(readFileSync(join(f.cwd, 'packages/cli/package.json'), 'utf8'), manifestBefore);
    assert.equal(readFileSync(join(f.cwd, 'package-lock.json'), 'utf8'), lockBefore);
    assert.equal(f.git(['status', '--porcelain']), '');
  }
});

test('fails when no release tag is reachable from HEAD', async (t) => {
  const f = await fixture(t, { tag: false });
  const result = f.run('1.1.0');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /No release tag found reachable from HEAD/);
  assert.equal(f.git(['status', '--porcelain']), '');
});
