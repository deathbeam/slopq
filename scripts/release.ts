import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type LockFile = { packages?: Record<string, { version?: string }> };
type PackageManifest = { name: string; version: string; private?: boolean };

process.chdir(join(import.meta.dirname, '..'));

function git(args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function parseVersion(value: string) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!match) throw new Error(`Invalid version "${value}". Expected a version like 0.0.18`);
  return match.slice(1).map(Number);
}

try {
  const version = process.argv[2];
  if (process.argv.length !== 3) throw new Error('usage: node scripts/release.ts <version>');
  let previous: string;
  try {
    previous = git(['describe', '--tags', '--abbrev=0', '--match', 'v*']);
  } catch {
    throw new Error('No release tag found reachable from HEAD');
  }
  const [major, minor, patch] = parseVersion(version);
  const [prevMajor, prevMinor, prevPatch] = parseVersion(previous.slice(1));
  if ((major - prevMajor || minor - prevMinor || patch - prevPatch) <= 0) {
    throw new Error(`Version ${version} is not newer than previous release ${previous}`);
  }

  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as LockFile;
  const changes: { name: string; old?: string; version: string }[] = [];
  const dirs = [
    'packages/cli',
    ...readdirSync('packages/extensions', { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `packages/extensions/${entry.name}`)
      .sort(),
  ];
  for (const dir of dirs) {
    const path = join(dir, 'package.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as PackageManifest;
    if (manifest.private) continue;
    const tagged = git(['ls-tree', '--name-only', previous, '--', path])
      ? (JSON.parse(git(['show', `${previous}:${path}`])) as PackageManifest)
      : undefined;
    let next = manifest.version;
    if (dir === 'packages/cli') next = version;
    // shortcut: changes to root files such as LICENSE or the build config bump no extension, bump by hand if they must ship
    else if (
      tagged !== undefined &&
      manifest.version === tagged.version &&
      git(['diff', '--name-only', previous, '--', dir, `:!${dir}/test`])
    ) {
      const [pkgMajor, pkgMinor, pkgPatch] = parseVersion(manifest.version);
      next = `${pkgMajor}.${pkgMinor}.${pkgPatch + 1}`;
    }
    if (tagged === undefined) changes.push({ name: manifest.name, version: next });
    else if (tagged.version !== next)
      changes.push({ name: manifest.name, old: tagged.version, version: next });
    if (next !== manifest.version) {
      manifest.version = next;
      writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    const entry = lock.packages?.[dir];
    if (entry) entry.version = next;
  }
  writeFileSync('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
  const commits = git(['log', '--no-merges', '--format=- %h %s', `${previous}..HEAD`])
    .split('\n')
    .filter(Boolean);
  const notes = [
    '## Packages',
    '',
    ...changes.map(({ name, old, version }) =>
      old === undefined ? `- ${name}: ${version} (new package)` : `- ${name}: ${old} -> ${version}`,
    ),
    '',
    '## Commits',
    '',
    ...commits,
    '',
    `**Full Changelog**: https://github.com/deathbeam/slopq/compare/${previous}...v${version}`,
  ];
  process.stdout.write(`${notes.join('\n')}\n`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
