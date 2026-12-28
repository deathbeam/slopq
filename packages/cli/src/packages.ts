import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { configDir, isMissing, requireDirectory } from './config.ts';

const execFileAsync = promisify(execFile);
const manifestName = 'package.json';
const npmFlags = ['--workspaces=false', '--no-global', '--save-prod', '--save'];

export interface PackageOptions {
  cwd?: string;
  signal?: AbortSignal;
}

export interface InstallOptions extends PackageOptions {
  update?: boolean;
}

function preparePackages() {
  const dir = packagesDir();
  mkdirSync(dir, { recursive: true });
  const manifest = join(dir, manifestName);
  if (!existsSync(manifest)) writeFileSync(manifest, '{\n  "private": true\n}\n');
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, 'node_modules/\n');
  return dir;
}

async function runNpm(args: string[], options: PackageOptions & { cwd: string }) {
  try {
    const { stdout, stderr } = await execFileAsync('npm', args, {
      cwd: options.cwd,
      signal: options.signal,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout + stderr;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      throw new Error('npm not found; install npm to manage extension packages');
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    const failure = error as Error & { stdout?: string; stderr?: string };
    const detail = failure.stderr?.trim() || failure.stdout?.trim();
    throw new Error(`npm ${args[0]} failed${detail ? `: ${detail}` : ''}`, { cause: error });
  }
}

function packageArgs(values: readonly string[]) {
  if (!Array.isArray(values) || !values.every((value) => typeof value === 'string' && value))
    throw new TypeError('Expected package specs');
  return values;
}

async function packageOperation(
  command: 'install' | 'uninstall',
  values: readonly string[],
  options: PackageOptions,
) {
  const args = packageArgs(values);
  const cwd = requireDirectory(options.cwd ?? process.cwd());
  const dir = preparePackages();
  return runNpm([command, ...npmFlags, '--prefix', dir, ...(args.length ? ['--', ...args] : [])], {
    ...options,
    cwd,
  });
}

// Dependencies in the packages manifest are the only installed extension list.
function installedPackages(): { name: string; spec: unknown; dir: string }[] {
  const path = join(packagesDir(), manifestName);
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`Invalid packages manifest ${path}: expected an object`);
  const dependencies = (parsed as Record<string, unknown>).dependencies;
  if (dependencies === undefined) return [];
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies))
    throw new Error(`Invalid dependencies in ${path}: expected an object`);
  return Object.entries(dependencies).map(([name, spec]) => ({
    name,
    spec,
    dir: join(packagesDir(), 'node_modules', ...name.split('/')),
  }));
}

export function packagesDir() {
  return join(configDir(), 'packages');
}

export function packageDirs(subdir: string) {
  return installedPackages().map(({ name, dir }) => ({ name, dir: join(dir, subdir) }));
}

export async function installPackages(specs: readonly string[] = [], options: InstallOptions = {}) {
  if (!options.update) return packageOperation('install', specs, options);
  if (specs.length)
    throw new Error(
      '`slopq install --update` takes no package specs; use `slopq install <name>@latest` instead',
    );
  // A metadata value with a protocol, path or alias (':' or '/') is not a registry range.
  const updates = installedPackages()
    .filter(({ spec }) => typeof spec === 'string' && !spec.includes(':') && !spec.includes('/'))
    .map(({ name }) => `${name}@latest`);
  return packageOperation('install', updates, options);
}

export function uninstallPackages(names: readonly string[], options: PackageOptions = {}) {
  return packageOperation('uninstall', names, options);
}
