import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

process.chdir(join(import.meta.dirname, '..'));
const outDir = resolve(process.argv[2] ?? 'dist');

function isSlopqBuild(dir: string) {
  const path = join(dir, 'package.json');
  const name = existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).name;
  return name === '@slopq/cli' || name === 'slopq';
}

function copyMissingAssets(source: string, destination: string) {
  if (statSync(source).isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const entry of readdirSync(source))
      if (!entry.endsWith('.ts')) copyMissingAssets(join(source, entry), join(destination, entry));
    return;
  }
  if (source.endsWith('.ts') || existsSync(destination)) return;
  cpSync(source, destination);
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
  existsSync(outDir) &&
  readdirSync(outDir).length &&
  !isSlopqBuild(outDir) &&
  !isSlopqBuild(join(outDir, 'cli')) &&
  !isSlopqBuild(join(outDir, 'slopq'))
) {
  throw new Error(`Not a slopq build: ${outDir}`);
}

const extensionDirs = readdirSync(join('packages', 'extensions'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join('packages', 'extensions', entry.name));

const packageDirs = [join('packages', 'cli'), ...extensionDirs];

rmSync(outDir, { recursive: true, force: true });
execFileSync('tsc', ['-p', 'tsconfig.build.json', '--outDir', outDir], { stdio: 'inherit' });

for (const sourceDir of extensionDirs) {
  const config = join(sourceDir, 'tsconfig.build.json');
  if (!existsSync(config)) continue;
  const name = sourceDir.split('/').at(-1)!;
  execFileSync('tsc', ['-p', config, '--outDir', join(outDir, 'extensions', name)], {
    stdio: 'inherit',
  });
}

for (const sourceDir of packageDirs) {
  const source = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const manifest = buildManifest(source);
  const name = sourceDir.split('/').at(-1)!;
  const compiled = join(outDir, 'extensions', name);
  const dir = join(outDir, name);
  if (existsSync(compiled)) {
    renameSync(compiled, dir);
    if (!manifest.exports) removeDeclarations(dir);
  }
  for (const bin of Object.values((manifest.bin as Record<string, string> | undefined) ?? {})) {
    chmodSync(join(dir, bin), 0o755);
  }
  for (const entry of (manifest.files as string[] | undefined) ?? []) {
    const destination = join(dir, entry);
    const sourcePath = existsSync(join(sourceDir, entry)) ? join(sourceDir, entry) : entry;
    copyMissingAssets(sourcePath, destination);
  }
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

rmSync(join(outDir, 'extensions'), { recursive: true, force: true });
