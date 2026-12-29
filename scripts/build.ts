import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

process.chdir(join(import.meta.dirname, '..'));

function isSlopqBuild(dir: string) {
  const path = join(dir, 'package.json');
  const name = existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).name;
  return name === '@slopq/cli' || name === 'slopq';
}

function removeDeclarations(path: string) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) removeDeclarations(child);
    else if (entry.name.endsWith('.d.ts')) rmSync(child);
  }
}

function buildExportTarget(target: unknown) {
  if (typeof target !== 'string') return target;
  const exports = target.replace(/\.ts$/, '.js');
  return { types: exports.replace(/\.js$/, '.d.ts'), default: exports };
}

function buildManifest(source: Record<string, unknown>) {
  const manifest = { ...source };
  if (manifest.exports && typeof manifest.exports === 'object') {
    const exports = Object.fromEntries(
      Object.entries(manifest.exports as Record<string, unknown>).map(([path, target]) => [
        path,
        buildExportTarget(target),
      ]),
    );
    manifest.exports = exports;
    const root = exports['.'] as { types?: string } | undefined;
    if (root?.types) manifest.types = root.types;
  }
  if (manifest.bin) {
    const bin = manifest.bin as Record<string, string>;
    manifest.bin = Object.fromEntries(
      Object.entries(bin).map(([name, path]) => [name, path.replace(/\.ts$/, '.js')]),
    );
  }
  return manifest;
}

if (
  existsSync('dist') &&
  readdirSync('dist').length &&
  !isSlopqBuild('dist') &&
  !isSlopqBuild(join('dist', 'cli')) &&
  !isSlopqBuild(join('dist', 'slopq'))
) {
  throw new Error('Not a slopq build: dist');
}

rmSync('dist', { recursive: true, force: true });
execFileSync('tsc', ['-p', 'tsconfig.build.json'], { stdio: 'inherit' });

const packageDirs = [
  join('packages', 'cli'),
  ...readdirSync(join('packages', 'extensions'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join('packages', 'extensions', entry.name)),
];

for (const sourceDir of packageDirs) {
  const source = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const manifest = buildManifest(source);
  const name = sourceDir.split('/').at(-1)!;
  const compiled = join('dist', 'extensions', name);
  const dir = join('dist', name);
  if (existsSync(compiled)) {
    renameSync(compiled, dir);
    if (!manifest.exports) removeDeclarations(dir);
  }
  for (const bin of Object.values((manifest.bin as Record<string, string> | undefined) ?? {})) {
    chmodSync(join(dir, bin), 0o755);
  }
  for (const entry of (manifest.files as string[] | undefined) ?? []) {
    const destination = join(dir, entry);
    if (existsSync(destination)) continue;
    const sourcePath = existsSync(join(sourceDir, entry)) ? join(sourceDir, entry) : entry;
    cpSync(sourcePath, destination, { recursive: true });
  }
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

rmSync(join('dist', 'extensions'), { recursive: true, force: true });
