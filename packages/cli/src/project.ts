import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CACHE_RETENTIONS } from '@earendil-works/pi-ai/providers/model-schema';
import { parse } from 'yaml';

import { readModelsSetting } from './config.ts';
import { packageDirs } from './packages.ts';

export interface AgentInfo {
  readonly id: string;
  readonly description?: string;
  readonly model?: string;
  readonly tools: readonly string[];
  readonly path: string;
}

export type AgentDefinition = Omit<AgentInfo, 'tools'> & { readonly tools?: readonly string[] };

interface WalkOptions {
  /** A matching regular file below the root makes its directory a leaf. Defaults to false. */
  stopBelowMatch?: boolean;
}

type WalkCache = Map<string, string[]>;

type AgentLayer = ReturnType<typeof readAgentFile>;

function statEntry(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function localAgentDirs(cwd: string, subdir: string): string[] {
  return [
    ...projectDirs(cwd)
      .reverse()
      .map((dir) => join(dir, '.agents', subdir)),
    join(agentsDir(), subdir),
  ];
}

function bundledAgentsDir() {
  return fileURLToPath(new URL('../agents/', import.meta.url));
}

function agentSourceDirs(cwd: string): string[] {
  return [...agentDirs(cwd, 'agents'), bundledAgentsDir()];
}

function readAgentFile(agent: string, path: string) {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error(`Agent is not a file: ${agent}`);
    const { frontmatter, body } = readMarkdown(path);
    if (!frontmatter)
      return {
        agent: { id: agent, description: undefined, tools: undefined, path },
        model: undefined,
        cacheRetention: undefined,
        systemPrompt: body.trim(),
      };
    const { name, description, model, cacheRetention, tools } = frontmatter;
    const retention = CACHE_RETENTIONS.find((value) => value === cacheRetention);
    if (model !== undefined && typeof model !== 'string')
      throw new Error(`Invalid model ${JSON.stringify(model)}, expected provider/model`);
    if (name !== undefined && name !== agent) throw new Error('Agent name must match its filename');
    if (description !== undefined && (typeof description !== 'string' || !description.trim()))
      throw new Error('Agent description must be nonempty text');
    if (cacheRetention !== undefined && retention === undefined)
      throw new Error('Agent cacheRetention must be none, short or long');
    if (
      tools !== undefined &&
      (!Array.isArray(tools) ||
        !tools.every(
          (name: unknown): name is string => typeof name === 'string' && /^[\w-]+$/.test(name),
        ) ||
        new Set(tools).size !== tools.length)
    ) {
      throw new Error('Agent tools must be a list of unique names (letters, digits, _ or -)');
    }
    return {
      agent: {
        id: agent,
        description: description?.trim(),
        tools: tools as string[] | undefined,
        path,
      },
      model,
      cacheRetention: retention,
      systemPrompt: body.trim(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path}: ${message}`, { cause: error });
  }
}

function walkAgentFiles(dir: string, cache?: WalkCache): string[] {
  let paths = cache?.get(dir);
  if (!paths) {
    paths = walkFiles(dir, (name) => name.endsWith('.md'));
    cache?.set(dir, paths);
  }
  return paths;
}

function agentFileInDir(agent: string, dir: string, cache?: WalkCache): string | undefined {
  const direct = join(dir, `${agent}.md`);
  if (statSync(direct, { throwIfNoEntry: false })) return direct;
  return walkAgentFiles(dir, cache).find((path) => basename(path) === `${agent}.md`);
}

function mergeAgentLayers(agent: string, layers: AgentLayer[]) {
  const nearest = layers[0];
  if (!nearest) throw new Error(`Unknown agent: ${agent}`);
  const model = layers.find((layer) => layer.model !== undefined)?.model;
  const toolLayers = layers.flatMap((layer) =>
    layer.agent.tools === undefined ? [] : [layer.agent.tools],
  );
  return {
    agent: {
      id: agent,
      description: layers.find((layer) => layer.agent.description !== undefined)?.agent.description,
      ...(model === undefined ? {} : { model }),
      tools: toolLayers.length
        ? [...new Set(toolLayers.toReversed().flatMap((names) => names))]
        : undefined,
      path: nearest.agent.path,
    },
    model,
    cacheRetention: layers.find((layer) => layer.cacheRetention !== undefined)?.cacheRetention,
    systemPrompt: layers.find((layer) => layer.systemPrompt)?.systemPrompt ?? '',
  };
}

function readAgentLayers(agent: string, cwd: string, cache?: WalkCache) {
  const layers: AgentLayer[] = [];
  for (const dir of agentSourceDirs(cwd)) {
    const path = agentFileInDir(agent, dir, cache);
    if (path) layers.push(readAgentFile(agent, path));
  }
  return mergeAgentLayers(agent, layers);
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
  return [...localAgentDirs(cwd, subdir), ...packageDirs(subdir).map(({ dir }) => dir)];
}

/**
 * Finds files under `root` whose base name matches, following directory symlinks without revisiting an
 * ancestor on the same path and skipping dot-directories and `node_modules`. Results sort by depth, then
 * path. With `stopBelowMatch`, a matching regular file below the root makes its directory a leaf.
 */
export function walkFiles(
  root: string,
  match: (name: string, depth: number) => boolean,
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
        const matches = match(entry.name, depth);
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
 * Finds matching files under `.agents/<subdir>` for `cwd`, nearest directory first: every directory from
 * `cwd` up to the Git root (or only `cwd` outside Git), then `~/.agents/<subdir>`, then every installed
 * package's `<subdir>` directory. `match` receives the base name and depth (0 at the root).
 */
export function findAgentFiles(
  cwd: string,
  subdir: string,
  match: (name: string, depth: number) => boolean,
  options?: WalkOptions,
): string[] {
  return agentDirs(cwd, subdir).flatMap((dir) => walkFiles(dir, match, options));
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

/**
 * Same-name files merge: `tools` lists add up, and other fields come from the nearest file that sets them.
 */
export function readAgent(agent: string, cwd: string) {
  if (typeof agent !== 'string' || !/^[\w-]+$/.test(agent)) throw new Error('Invalid agent name');
  return readAgentLayers(agent, cwd);
}

/** Lists the effective agents for `cwd` using `readAgent`'s merge, skipping invalid ones. */
export function listAgents(cwd: string): AgentDefinition[] {
  const models = readModelsSetting();
  const cache: WalkCache = new Map();
  const ids = new Set<string>();
  for (const dir of agentSourceDirs(cwd)) {
    for (const path of walkAgentFiles(dir, cache)) {
      const id = basename(path).slice(0, -3);
      if (/^[\w-]+$/.test(id)) ids.add(id);
    }
  }
  return [...ids].sort().flatMap((id) => {
    try {
      const { agent } = readAgentLayers(id, cwd, cache);
      const model = models[id] ?? agent.model ?? models.default;
      return [model === undefined ? agent : { ...agent, model }];
    } catch {
      return [];
    }
  });
}
