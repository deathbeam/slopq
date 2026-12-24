import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CACHE_RETENTIONS } from '@earendil-works/pi-ai/providers/model-schema';
import { parse } from 'yaml';

const instructionsGuidance =
  'The agent prompt defines the task and constraints. AGENTS.md instructions supplement it without overriding it. Among AGENTS.md files, nearer project instructions take precedence over more general project files and global instructions.';

const catalogGuidance =
  "Use these only if the available tools make it possible. A skill's file at its location must be read before following it.";

export interface AgentInfo {
  id: string;
  description?: string;
  tools: string[];
  path: string;
}

export interface SkillInfo {
  id: string;
  description: string;
  path: string;
}

function agentsDir() {
  return join(process.env.HOME || homedir(), '.agents');
}

function splitFrontmatter(source: string) {
  const lines = source.split(/\r?\n/);
  if (lines[0] !== '---') return { header: undefined, body: source };
  const end = lines.indexOf('---', 1);
  if (end === -1) throw new Error('Unclosed frontmatter');
  return {
    header: lines.slice(1, end).join('\n'),
    body: lines.slice(end + 1).join('\n'),
  };
}

function parseAgent(agent: string, source: string) {
  const frontmatter = splitFrontmatter(source);
  if (frontmatter.header === undefined)
    return { tools: [], description: undefined, systemPrompt: source.trim() };
  const header: Record<string, unknown> = parse(frontmatter.header) ?? {};
  if (typeof header !== 'object' || Array.isArray(header))
    throw new Error('Expected agent frontmatter mapping');
  const { name, description, model, cacheRetention, tools = [] } = header;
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
    model,
    cacheRetention: retention,
    tools: tools as string[],
    description: description?.trim(),
    systemPrompt: frontmatter.body.trim(),
  };
}

// Git root through cwd, or just cwd outside a Git worktree.
function projectDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = cwd; ;) {
    dirs.push(dir);
    if (existsSync(join(dir, '.git'))) return dirs.reverse();
    const parent = dirname(dir);
    if (parent === dir) return [cwd];
    dir = parent;
  }
}

function agentDirs(cwd: string, subdir: string): string[] {
  return [
    ...projectDirs(cwd)
      .reverse()
      .map((dir) => join(dir, '.agents', subdir)),
    join(agentsDir(), subdir),
  ];
}

function agentSourceDirs(cwd: string): string[] {
  return [...agentDirs(cwd, 'agents'), fileURLToPath(new URL('../agents/', import.meta.url))];
}

function statEntry(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function walk(root: string, kind: 'agents' | 'skills') {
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
      let skillRoot = false;
      for (const entry of entries) {
        const path = join(dir, entry.name);
        const matches = kind === 'skills' ? entry.name === 'SKILL.md' : entry.name.endsWith('.md');
        if (matches && (kind === 'agents' || depth > 0)) found.push([depth, path]);
        const stat = statEntry(path);
        if (matches && kind === 'skills' && depth > 0 && stat?.isFile()) skillRoot = true;
        if (!stat) continue;
        const traversable =
          stat.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules';
        if (traversable) children.push([path, depth + 1, childAncestors]);
      }
      if (!skillRoot) queue.push(...children);
    } catch {}
  }
  found.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return found.map(([, path]) => path);
}

function readAgentFile(agent: string, path: string) {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`Agent is not a file: ${agent}`);
  return { ...parseAgent(agent, readFileSync(path, 'utf8')), path };
}

function instructionEntries(cwd: string) {
  const paths = projectDirs(cwd).map((dir) => join(dir, 'AGENTS.md'));
  const globalPath = join(agentsDir(), 'AGENTS.md');
  if (!paths.includes(globalPath)) paths.unshift(globalPath);
  return paths.flatMap((path) => {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return [];
    const content = readFileSync(path, 'utf8').trim();
    return content ? [{ path, content }] : [];
  });
}

function parseSkill(id: string, source: string) {
  const { header } = splitFrontmatter(source);
  if (header === undefined) return;
  const parsed: unknown = parse(header);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const { name, description } = parsed as Record<string, unknown>;
  if (name !== id) return;
  if (typeof description !== 'string' || !description.trim()) return;
  return { id, description: description.trim() };
}

function addInstructions(agentPrompt: string, cwd: string) {
  const blocks = instructionEntries(cwd);
  if (!blocks.length) return agentPrompt;
  const rendered = blocks.map(
    ({ path, content }) => `<instructions source="${path}">\n${content}\n</instructions>`,
  );
  return `${agentPrompt ? `${agentPrompt}\n\n` : ''}${instructionsGuidance}\n\n${rendered.join('\n\n')}`;
}

function describeAgentsAndSkills(agent: string, tools: string[], cwd: string) {
  if (!tools.length) return '';
  const agents = listAgents(cwd).filter((entry) => entry.id !== agent && entry.description);
  const skills = listSkills(cwd);
  if (!agents.length && !skills.length) return '';
  const sections = [catalogGuidance];
  if (agents.length) {
    sections.push(
      [
        '<available_agents>',
        ...agents.flatMap(({ id, description, tools }) => [
          '<agent>',
          `<name>${id}</name>`,
          `<description>${description}</description>`,
          ...(tools.length ? [`<tools>${tools.join(', ')}</tools>`] : []),
          '</agent>',
        ]),
        '</available_agents>',
      ].join('\n'),
    );
  }
  if (skills.length) {
    sections.push(
      [
        '<available_skills>',
        ...skills.flatMap(({ id, description, path }) => [
          '<skill>',
          `<name>${id}</name>`,
          `<description>${description}</description>`,
          `<location>${path}</location>`,
          '</skill>',
        ]),
        '</available_skills>',
      ].join('\n'),
    );
  }
  return sections.join('\n\n');
}

function describeEnvironment(cwd: string) {
  const now = new Date();
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `<environment>\ncwd: ${cwd}\nos: ${process.platform} (${process.arch})\ndate: ${year}-${month}-${day}\n</environment>`;
}

export function readAgent(agent: string, cwd: string) {
  if (typeof agent !== 'string' || !/^[\w-]+$/.test(agent)) throw new Error('Invalid agent name');
  for (const dir of agentSourceDirs(cwd)) {
    const direct = join(dir, `${agent}.md`);
    if (statSync(direct, { throwIfNoEntry: false })) return readAgentFile(agent, direct);
    for (const path of walk(dir, 'agents')) {
      if (basename(path) === `${agent}.md`) return readAgentFile(agent, path);
    }
  }
  throw new Error(`Unknown agent: ${agent}`);
}

export function listAgents(cwd: string): AgentInfo[] {
  const agents = new Map<string, string>();
  for (const dir of agentSourceDirs(cwd)) {
    for (const path of walk(dir, 'agents')) {
      const id = basename(path).slice(0, -3);
      if (/^[\w-]+$/.test(id) && !agents.has(id)) agents.set(id, path);
    }
  }
  return [...agents]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([id, candidate]) => {
      try {
        const { description, tools, path } = readAgentFile(id, candidate);
        return [{ id, description, tools, path }];
      } catch {
        return [];
      }
    });
}

export function listInstructions(cwd: string): string[] {
  return instructionEntries(cwd).map(({ path }) => path);
}

export function listSkills(cwd: string): SkillInfo[] {
  const skills = new Map<string, SkillInfo>();
  for (const dir of agentDirs(cwd, 'skills')) {
    for (const path of walk(dir, 'skills')) {
      const id = basename(dirname(path));
      if (skills.has(id)) continue;
      try {
        if (!statSync(path).isFile()) continue;
        const skill = parseSkill(id, readFileSync(path, 'utf8'));
        if (skill) skills.set(id, { ...skill, path });
      } catch {
        // Try the next copy if this one is missing, unreadable or malformed.
      }
    }
  }
  return [...skills.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function buildSystemPrompt(
  agent: string,
  agentPrompt: string,
  tools: string[],
  cwd: string,
) {
  return [
    addInstructions(agentPrompt, cwd),
    describeAgentsAndSkills(agent, tools, cwd),
    describeEnvironment(cwd),
  ]
    .filter(Boolean)
    .join('\n\n');
}
