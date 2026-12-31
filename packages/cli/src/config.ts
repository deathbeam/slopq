import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';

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
