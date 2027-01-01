import { readFileSync, realpathSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';

interface FolderSession {
  cwd: string;
  activity: number;
  parentId?: string;
}

function xdg(variable: string, fallback: string) {
  const path = process.env[variable];
  return join(path && isAbsolute(path) ? path : join(homedir(), fallback), 'slopq');
}

async function listSubfolders(directory: string, prefix: string): Promise<string[]> {
  const wanted = prefix.toLowerCase();
  const entries = await readdir(directory, { withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.name.toLowerCase().startsWith(wanted)) continue;
    if (!entry.isDirectory()) {
      if (!entry.isSymbolicLink()) continue;
      try {
        if (!(await stat(join(directory, entry.name))).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    names.push(entry.name);
  }
  return names.sort((left, right) => left.localeCompare(right));
}

function recentFolders(sessions: Iterable<FolderSession>, query: string) {
  const latest = new Map<string, number>();
  for (const session of sessions) {
    if (!session.cwd || session.parentId) continue;
    latest.set(session.cwd, Math.max(latest.get(session.cwd) ?? -Infinity, session.activity));
  }
  const needle = query.toLowerCase();
  return [...latest]
    .filter(([path]) => path.toLowerCase().includes(needle))
    .sort(
      ([leftPath, leftTime], [rightPath, rightTime]) =>
        rightTime - leftTime || leftPath.localeCompare(rightPath),
    )
    .map(([path]) => path);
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

/** True when `text` is a typed folder path rather than a plain folder name. */
export function isFolderPath(text: string) {
  return text.startsWith('~') || text.startsWith('$') || text.includes('/');
}

/** Resolves `path` from `cwd`, expanding a leading `~` with the home directory. */
export function resolvePath(cwd: string, path: string) {
  if (!path) return path;
  const home = process.env.HOME || homedir();
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  return resolve(cwd, path);
}

/**
 * Suggests folder paths for `text`.
 * Path form (`~`, `$` or `/`) lists matching subfolders and never reads sessions;
 * it rejects when the resolved folder cannot be listed. Any other text returns
 * matching recent root-session folders only, newest first.
 * `resolveFolder` receives the typed base path, including its trailing slash, for path form only.
 */
export async function suggestFolders(
  text: string,
  sessions: () => Iterable<FolderSession> | Promise<Iterable<FolderSession>>,
  resolveFolder: (base: string) => string,
): Promise<string[]> {
  if (!isFolderPath(text)) return recentFolders(await sessions(), text);
  const slash = text.lastIndexOf('/');
  const base = slash < 0 ? `${text}/` : text.slice(0, slash + 1);
  const prefix = slash < 0 ? '' : text.slice(slash + 1);
  const names = await listSubfolders(resolveFolder(base), prefix);
  const hidden = prefix.startsWith('.');
  return names.filter((name) => hidden || !name.startsWith('.')).map((name) => `${base}${name}/`);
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

export function parseModel(value: unknown) {
  if (typeof value !== 'string')
    throw new Error(`Invalid model ${JSON.stringify(value)}, expected provider/model`);
  const slash = value.indexOf('/');
  const colon = value.lastIndexOf(':');
  const candidate = value.slice(colon + 1);
  const level = MODEL_THINKING_LEVELS.find((level) => level === candidate);
  const hasThinking = colon > slash && level !== undefined;
  const model = hasThinking ? value.slice(0, colon) : value;
  if (!/^[\w.-]+\/[^\s/][^\s]*$/.test(model)) {
    throw new Error(`Invalid model ${JSON.stringify(value)}, expected provider/model`);
  }
  return { model, thinking: hasThinking ? level : undefined };
}

/** The `models` setting: agent name to `provider/model[:thinking]`. */
export function readModelsSetting(
  settings: Record<string, unknown> = readSettings(),
): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const models = settings.models;
  if (models === undefined) return result;
  if (!models || typeof models !== 'object' || Array.isArray(models))
    throw new Error('Invalid models setting: expected an object');
  for (const [agent, value] of Object.entries(models)) {
    try {
      parseModel(value);
    } catch {
      throw new Error(
        `Invalid models setting for ${JSON.stringify(agent)}: expected provider/model[:thinking]`,
      );
    }
    result[agent] = value as string;
  }
  return result;
}
