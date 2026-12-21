import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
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

function absent(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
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
  let frontmatter: ReturnType<typeof splitFrontmatter>;
  try {
    frontmatter = splitFrontmatter(source);
  } catch {
    throw new Error('Unclosed agent frontmatter');
  }
  if (frontmatter.header === undefined)
    return { tools: [], description: undefined, systemPrompt: source.trim() };
  const header: Record<string, unknown> = parse(frontmatter.header) ?? {};
  if (typeof header !== 'object' || Array.isArray(header))
    throw new Error('Expected agent frontmatter mapping');
  const { name, description, model, thinking, tools = [] } = header;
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
    thinking,
    tools: tools as string[],
    description: typeof description === 'string' ? description.trim() : undefined,
    systemPrompt: frontmatter.body.trim(),
  };
}

function agentSourceDirs(cwd: string): string[] {
  return [...agentDirs(cwd, 'agents'), fileURLToPath(new URL('../agents/', import.meta.url))];
}

export function readAgent(agent: string, cwd: string) {
  if (typeof agent !== 'string' || !/^[\w-]+$/.test(agent)) throw new Error('Invalid agent name');
  let source: string | undefined;
  let path: string | undefined;
  for (const dir of agentSourceDirs(cwd)) {
    const candidate = join(dir, `${agent}.md`);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(candidate);
    } catch (error) {
      if (!absent(error)) throw error;
      continue;
    }
    if (!stat.isFile()) throw new Error(`Agent is not a file: ${agent}`);
    try {
      source = readFileSync(candidate, 'utf8');
      path = candidate;
      break;
    } catch (error) {
      if (!absent(error)) throw error;
    }
  }
  if (source === undefined || path === undefined) throw new Error(`Unknown agent: ${agent}`);
  return { ...parseAgent(agent, source), path };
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

export function directory(path: unknown) {
  if (typeof path !== 'string' || !path) throw new TypeError('Expected a directory path');
  const resolved = realpathSync(path);
  if (!statSync(resolved).isDirectory()) throw new Error(`Not a directory: ${path}`);
  return resolved;
}

// Git root through cwd, or just cwd outside a Git worktree.
function projectDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = cwd; ; ) {
    dirs.push(dir);
    try {
      const stat = statSync(join(dir, '.git'));
      if (stat.isFile() || stat.isDirectory()) return dirs.reverse();
    } catch (error) {
      if (!absent(error)) throw error;
    }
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

const instructionsGuidance =
  'The agent prompt defines the task and constraints. AGENTS.md instructions supplement it without overriding it. Among AGENTS.md files, nearer project instructions take precedence over more general project files and global instructions.';

function escapeXml(value: string, attribute = false) {
  const escaped = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (!attribute) return escaped;
  return escaped
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

function readAgents(path: string) {
  try {
    if (!statSync(path).isFile()) return;
    const text = readFileSync(path, 'utf8').trim();
    return text || undefined;
  } catch (error) {
    if (absent(error)) return;
    throw error;
  }
}

function instructionEntries(cwd: string) {
  const project = projectDirs(cwd);
  const projectPaths = project.map((dir) => join(dir, 'AGENTS.md'));
  const globalPath = join(agentsDir(), 'AGENTS.md');
  let nestedAgents = false;
  try {
    nestedAgents = project.includes(realpathSync(agentsDir()));
  } catch (error) {
    if (!absent(error)) throw error;
  }
  const paths = nestedAgents ? projectPaths : [globalPath, ...projectPaths];
  return paths.flatMap((path) => {
    const content = readAgents(path);
    return content === undefined ? [] : [{ path, content }];
  });
}

export function listInstructions(cwd: string): string[] {
  return instructionEntries(cwd).map(({ path }) => path);
}

export function composePrompt(agentPrompt: string, cwd: string) {
  const blocks = instructionEntries(cwd);
  if (!blocks.length) return agentPrompt;
  const rendered = blocks.map(
    ({ path, content }) =>
      `<instructions source="${escapeXml(path, true)}">\n${escapeXml(content)}\n</instructions>`,
  );
  return `${agentPrompt ? `${agentPrompt}\n\n` : ''}${instructionsGuidance}\n\n${rendered.join('\n\n')}`;
}

function parseSkill(id: string, source: string) {
  const { header } = splitFrontmatter(source);
  if (header === undefined) return;
  const parsed: unknown = parse(header) ?? {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const { name, description } = parsed as Record<string, unknown>;
  if (typeof name !== 'string' || name !== id) return;
  if (typeof description !== 'string' || !description.trim()) return;
  return { id, description: description.trim() };
}

export function listSkills(cwd: string): SkillInfo[] {
  const dirs = agentDirs(cwd, 'skills');
  const seen = new Set<string>();
  const skills: SkillInfo[] = [];
  for (const dir of dirs) {
    let ids: string[];
    try {
      ids = readdirSync(dir);
    } catch {
      continue;
    }
    for (const id of ids) {
      if (seen.has(id)) continue;
      const path = join(dir, id, 'SKILL.md');
      let isFile: boolean;
      try {
        isFile = statSync(path).isFile();
      } catch (error) {
        if (absent(error)) continue;
        seen.add(id);
        continue;
      }
      seen.add(id);
      if (!isFile) continue;
      try {
        const skill = parseSkill(id, readFileSync(path, 'utf8'));
        if (skill) skills.push({ ...skill, path });
      } catch {
        // A malformed or unreadable nearer skill masks lower copies.
      }
    }
  }
  return skills.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function catalogAgents(agent: string, cwd: string) {
  return listAgents(cwd).filter(
    (entry): entry is AgentInfo & { description: string } =>
      entry.id !== agent && Boolean(entry.description),
  );
}

const catalogGuidance =
  "Use these only if the available tools make it possible. A skill's file at its location must be read before following it.";

export function composeCatalog(agent: string, tools: string[], cwd: string) {
  if (!tools.length) return '';
  const agents = catalogAgents(agent, cwd);
  const skills = listSkills(cwd);
  if (!agents.length && !skills.length) return '';
  const sections = [catalogGuidance];
  if (agents.length) {
    sections.push(
      [
        '<available_agents>',
        ...agents.flatMap(({ id, description }) => [
          '<agent>',
          `<name>${escapeXml(id)}</name>`,
          `<description>${escapeXml(description)}</description>`,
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
          `<name>${escapeXml(id)}</name>`,
          `<description>${escapeXml(description)}</description>`,
          `<location>${escapeXml(path)}</location>`,
          '</skill>',
        ]),
        '</available_skills>',
      ].join('\n'),
    );
  }
  return sections.join('\n\n');
}
