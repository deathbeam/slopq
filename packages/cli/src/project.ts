import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CACHE_RETENTIONS } from '@earendil-works/pi-ai/providers/model-schema';
import { parse } from 'yaml';

import { packageDirs } from './packages.ts';

export interface AgentInfo {
  readonly id: string;
  readonly description?: string;
  readonly tools: readonly string[];
  readonly path: string;
}

interface WalkOptions {
  /** A matching regular file below the root makes its directory a leaf. Defaults to false. */
  stopBelowMatch?: boolean;
}

function statEntry(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function agentSourceDirs(cwd: string): string[] {
  return [...agentDirs(cwd, 'agents'), fileURLToPath(new URL('../agents/', import.meta.url))];
}

function readAgentFile(agent: string, path: string) {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`Agent is not a file: ${agent}`);
  const { frontmatter, body } = readMarkdown(path);
  if (!frontmatter)
    return {
      agent: { id: agent, description: undefined, tools: [], path },
      model: undefined,
      cacheRetention: undefined,
      systemPrompt: body.trim(),
    };
  const { name, description, model, cacheRetention, tools = [] } = frontmatter;
  const retention = CACHE_RETENTIONS.find((value) => value === cacheRetention);
  if (name !== undefined && name !== agent) throw new Error('Agent name must match its filename');
  if (description !== undefined && (typeof description !== 'string' || !description.trim()))
    throw new Error('Agent description must be nonempty text');
  if (cacheRetention !== undefined && retention === undefined)
    throw new Error('Agent cacheRetention must be none, short or long');
  if (
    !Array.isArray(tools) ||
    !tools.every(
      (name: unknown): name is string => typeof name === 'string' && /^[\w-]+$/.test(name),
    ) ||
    new Set(tools).size !== tools.length
  ) {
    throw new Error('Agent tools must be a list of unique names (letters, digits, _ or -)');
  }
  return {
    agent: {
      id: agent,
      description: description?.trim(),
      tools: tools as string[],
      path,
    },
    model,
    cacheRetention: retention,
    systemPrompt: body.trim(),
  };
}

/** Directories from the Git root down to `cwd`, or only `cwd` outside a Git worktree. */
export function projectDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = cwd; ;) {
    dirs.push(dir);
    if (existsSync(join(dir, '.git'))) return dirs.reverse();
    const parent = dirname(dir);
    if (parent === dir) return [cwd];
    dir = parent;
  }
}

/** The per-user `~/.agents` directory. */
export function agentsDir() {
  return join(process.env.HOME || homedir(), '.agents');
}

/**
 * `.agents/<subdir>` directories that apply to `cwd`, nearest first: every directory from `cwd` up to the
 * Git root (or only `cwd` outside Git), then `~/.agents/<subdir>`, then every installed package's
 * `<subdir>` directory.
 */
export function agentDirs(cwd: string, subdir: string): string[] {
  return [
    ...projectDirs(cwd)
      .reverse()
      .map((dir) => join(dir, '.agents', subdir)),
    join(agentsDir(), subdir),
    ...packageDirs(subdir).map(({ dir }) => dir),
  ];
}

/**
 * Finds files under `root` whose base name matches, following directory symlinks without revisiting an
 * ancestor on the same path and skipping dot-directories and `node_modules`. Results sort by depth, then
 * path. With `stopBelowMatch`, a matching regular file below the root makes its directory a leaf.
 */
export function walkFiles(
  root: string,
  match: (name: string) => boolean,
  { stopBelowMatch = false }: WalkOptions = {},
): string[] {
  const queue: [string, number, Set<string>][] = [[root, 0, new Set()]];
  const found: [number, string][] = [];
  for (let i = 0; i < queue.length; i++) {
    const [dir, depth, ancestors] = queue[i];
    try {
      const real = realpathSync(dir);
      if (ancestors.has(real)) continue;
      const entries = readdirSync(dir, { withFileTypes: true });
      const childAncestors = new Set(ancestors).add(real);
      const children: typeof queue = [];
      let leaf = false;
      for (const entry of entries) {
        const path = join(dir, entry.name);
        const matches = match(entry.name);
        if (matches) found.push([depth, path]);
        const stat = statEntry(path);
        if (matches && stopBelowMatch && depth > 0 && stat?.isFile()) leaf = true;
        if (!stat) continue;
        const traversable =
          stat.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules';
        if (traversable) children.push([path, depth + 1, childAncestors]);
      }
      if (!leaf) queue.push(...children);
    } catch {}
  }
  found.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return found.map(([, path]) => path);
}

/**
 * Reads a Markdown file and splits its optional YAML frontmatter from the body. `frontmatter` is undefined
 * without a `---` header; malformed YAML or a non-mapping header throws. The body is not trimmed.
 * Extensions use this because they cannot resolve the `yaml` package themselves.
 */
export function readMarkdown(path: string): {
  frontmatter?: Record<string, unknown>;
  body: string;
} {
  const source = readFileSync(path, 'utf8');
  const lines = source.split(/\r?\n/);
  if (lines[0] !== '---') return { body: source };
  const end = lines.indexOf('---', 1);
  if (end === -1) throw new Error('Unclosed frontmatter');
  const header: unknown = parse(lines.slice(1, end).join('\n')) ?? {};
  if (!header || typeof header !== 'object' || Array.isArray(header))
    throw new Error('Expected frontmatter mapping');
  return {
    frontmatter: header as Record<string, unknown>,
    body: lines.slice(end + 1).join('\n'),
  };
}

export function readAgent(agent: string, cwd: string) {
  if (typeof agent !== 'string' || !/^[\w-]+$/.test(agent)) throw new Error('Invalid agent name');
  for (const dir of agentSourceDirs(cwd)) {
    const direct = join(dir, `${agent}.md`);
    if (statSync(direct, { throwIfNoEntry: false })) return readAgentFile(agent, direct);
    for (const path of walkFiles(dir, (name) => name.endsWith('.md'))) {
      if (basename(path) === `${agent}.md`) return readAgentFile(agent, path);
    }
  }
  throw new Error(`Unknown agent: ${agent}`);
}

export function listAgents(cwd: string): AgentInfo[] {
  const agents = new Map<string, string>();
  for (const dir of agentSourceDirs(cwd)) {
    for (const path of walkFiles(dir, (name) => name.endsWith('.md'))) {
      const id = basename(path).slice(0, -3);
      if (/^[\w-]+$/.test(id) && !agents.has(id)) agents.set(id, path);
    }
  }
  return [...agents]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([id, candidate]) => {
      try {
        return [readAgentFile(id, candidate).agent];
      } catch {
        return [];
      }
    });
}
