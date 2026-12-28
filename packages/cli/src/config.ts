import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

function xdg(variable: string, fallback: string) {
  const path = process.env[variable];
  return join(path && isAbsolute(path) ? path : join(homedir(), fallback), 'slopq');
}

export function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function configDir() {
  return xdg('XDG_CONFIG_HOME', '.config');
}

export function stateDir() {
  return xdg('XDG_STATE_HOME', '.local/state');
}

export function cacheDir() {
  return xdg('XDG_CACHE_HOME', '.cache');
}

/** Resolves a real directory path, rejecting missing files and non-directories. */
export function requireDirectory(path: unknown) {
  if (typeof path !== 'string' || !path) throw new TypeError('Expected a directory path');
  const resolved = realpathSync(path);
  if (!statSync(resolved).isDirectory()) throw new Error(`Not a directory: ${path}`);
  return resolved;
}

/** Resolves `path` from `cwd`, expanding a leading `~` with the home directory. */
export function resolvePath(cwd: string, path: string) {
  if (!path) return path;
  const home = process.env.HOME || homedir();
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  return resolve(cwd, path);
}

export function readSettings(): Record<string, unknown> {
  const path = join(configDir(), 'settings.json');
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return {};
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`Invalid JSON in settings ${path}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid settings ${path}: expected an object`);
  }
  return parsed as Record<string, unknown>;
}
