import { statSync } from 'node:fs';
import { basename, dirname } from 'node:path';

import {
  agentDirs,
  cwdOption,
  displayPath,
  type ExtensionAPI,
  readMarkdown,
  requireDirectory,
  table,
  walkFiles,
} from '@slopq/cli';

interface SkillInfo {
  id: string;
  description: string;
  path: string;
}

function parseSkill(id: string, path: string) {
  const { frontmatter } = readMarkdown(path);
  if (!frontmatter) return;
  const { name, description } = frontmatter;
  if (name !== id) return;
  if (typeof description !== 'string' || !description.trim()) return;
  return { id, description: description.trim() };
}

function listSkills(cwd: string): SkillInfo[] {
  const skills = new Map<string, SkillInfo>();
  for (const dir of agentDirs(cwd, 'skills')) {
    for (const path of walkFiles(dir, (name) => name === 'SKILL.md', { stopBelowMatch: true })) {
      if (dirname(path) === dir) continue;
      const id = basename(dirname(path));
      if (skills.has(id)) continue;
      try {
        if (!statSync(path).isFile()) continue;
        const skill = parseSkill(id, path);
        if (skill) skills.set(id, { ...skill, path });
      } catch {
        // Try the next copy if this one is missing, unreadable or malformed.
      }
    }
  }
  return [...skills.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function describeSkills(cwd: string) {
  const skills = listSkills(cwd);
  if (!skills.length) return '';
  return [
    'Skills to read when a task matches their description:',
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
  ].join('\n\n');
}

export default function register(api: ExtensionAPI) {
  api.on('buildSystemPrompt', ({ agent, cwd }) => {
    if (!agent.tools.includes('bash')) return;
    const skills = describeSkills(cwd);
    return skills ? { skills } : undefined;
  });

  api.registerCommand('skills', (command, ctx) => {
    command
      .description('List effective skills')
      .addOption(cwdOption(ctx))
      .action(({ cwd = ctx.cwd }: { cwd?: string }) => {
        const directory = requireDirectory(cwd);
        const rows = listSkills(directory).map(({ id, path }) => [id, displayPath(path)]);
        for (const row of table(['skill', 'path'], rows)) ctx.print(row);
      });
  });
}
