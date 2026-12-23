import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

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

const instructionsGuidance =
  'The agent prompt defines the task and constraints. AGENTS.md instructions supplement it without overriding it. Among AGENTS.md files, nearer project instructions take precedence over more general project files and global instructions.';

const catalogGuidance =
  "Use these only if the available tools make it possible. A skill's file at its location must be read before following it.";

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
  const { name, description, model, tools = [] } = header;
  if (name !== undefined && name !== agent) throw new Error('Agent name must match its filename');
  if (description !== undefined && (typeof description !== 'string' || !description.trim()))
    throw new Error('Agent description must be nonempty text');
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
    tools: tools as string[],
    description: description?.trim(),
    systemPrompt: frontmatter.body.trim(),
  };
}

// Git root through cwd, or just cwd outside a Git worktree.
function projectDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = cwd; ; ) {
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

export function readAgent(agent: string, cwd: string) {
  if (typeof agent !== 'string' || !/^[\w-]+$/.test(agent)) throw new Error('Invalid agent name');
  for (const dir of agentSourceDirs(cwd)) {
    const path = join(dir, `${agent}.md`);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw new Error(`Agent is not a file: ${agent}`);
    return { ...parseAgent(agent, readFileSync(path, 'utf8')), path };
  }
  throw new Error(`Unknown agent: ${agent}`);
}

export function listAgents(cwd: string): AgentInfo[] {
  const ids = new Set<string>();
  for (const dir of agentSourceDirs(cwd)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const id = name.slice(0, -3);
      if (/^[\w-]+$/.test(id)) ids.add(id);
    }
  }
  return [...ids].sort().flatMap((id) => {
    try {
      const { description, tools, path } = readAgent(id, cwd);
      return [{ id, description, tools, path }];
    } catch {
      return [];
    }
  });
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

export function listInstructions(cwd: string): string[] {
  return instructionEntries(cwd).map(({ path }) => path);
}

export function addInstructions(agentPrompt: string, cwd: string) {
  const blocks = instructionEntries(cwd);
  if (!blocks.length) return agentPrompt;
  const rendered = blocks.map(
    ({ path, content }) => `<instructions source="${path}">\n${content}\n</instructions>`,
  );
  return `${agentPrompt ? `${agentPrompt}\n\n` : ''}${instructionsGuidance}\n\n${rendered.join('\n\n')}`;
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

export function listSkills(cwd: string): SkillInfo[] {
  const skills = new Map<string, SkillInfo>();
  for (const dir of agentDirs(cwd, 'skills')) {
    let ids: string[];
    try {
      ids = readdirSync(dir);
    } catch {
      continue;
    }
    for (const id of ids) {
      if (skills.has(id)) continue;
      const path = join(dir, id, 'SKILL.md');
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

export function describeAgentsAndSkills(agent: string, tools: string[], cwd: string) {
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
