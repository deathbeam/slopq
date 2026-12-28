import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  agentsDir,
  cwdOption,
  displayPath,
  type ExtensionAPI,
  projectDirs,
  requireDirectory,
} from '@slopq/cli';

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

export default function register(api: ExtensionAPI) {
  api.on('buildSystemPrompt', ({ cwd }) => {
    const blocks = instructionEntries(cwd);
    if (!blocks.length) return;
    const rendered = blocks.map(
      ({ path, content }) => `<instructions source="${path}">\n${content}\n</instructions>`,
    );
    return {
      instructions: ['Project-specific instructions and guidelines:', rendered.join('\n\n')].join(
        '\n\n',
      ),
    };
  });

  api.registerCommand('instructions', (command, ctx) => {
    command
      .summary('List AGENTS.md files')
      .description('List AGENTS.md files in prompt order')
      .addOption(cwdOption(ctx))
      .action(({ cwd = ctx.cwd }: { cwd?: string }) => {
        const directory = requireDirectory(cwd);
        for (const { path } of instructionEntries(directory)) ctx.print(displayPath(path));
      });
  });
}
