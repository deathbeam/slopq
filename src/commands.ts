import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { visibleWidth } from '@earendil-works/pi-tui';
import { Command, Option } from 'commander';
import type { LoginOptions } from './auth.ts';
import type { CommandContext, CommandRegistrar, RegisteredCommand, Runtime } from './extensions.ts';
import type { ProviderStatus } from './models.ts';
import type { SessionSummary } from './session.ts';
import { oneLine, sanitizeText, sessionSubject } from './text.ts';

export interface CommandRouter {
  program: Command;
  runtime: Runtime;
  commands: ReadonlyMap<string, RegisteredCommand>;
}

function age(activity: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - activity) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function sessionFields({ id, agent, state, activity, cwd, prompt }: SessionSummary) {
  return [id, agent, state, age(activity), cwd, sessionSubject(prompt)].map(oneLine);
}

function sessionRows(sessions: readonly SessionSummary[]) {
  if (!process.stdout.isTTY) return sessions.map((session) => sessionFields(session).join('\t'));
  const ids = new Set(sessions.map(({ id }) => id));
  const children = Map.groupBy(sessions, ({ parentId }) =>
    parentId && ids.has(parentId) ? parentId : undefined,
  );
  const newest = new Map<string, number>();
  const subtreeActivity = ({ id, activity }: SessionSummary): number => {
    const cached = newest.get(id);
    if (cached !== undefined) return cached;
    for (const child of children.get(id) ?? [])
      activity = Math.max(activity, subtreeActivity(child));
    newest.set(id, activity);
    return activity;
  };
  const sort = (rows: SessionSummary[]) =>
    rows.sort((a, b) => subtreeActivity(b) - subtreeActivity(a) || a.id.localeCompare(b.id));
  const cells: string[][] = [];
  const walk = (session: SessionSummary, lead: string, connector: string) => {
    const fields = sessionFields(session).map(sanitizeText);
    fields[0] = `${lead}${connector}${fields[0]}`;
    cells.push(fields);
    const nextLead = lead + (connector === '├─ ' ? '│  ' : connector === '└─ ' ? '   ' : '');
    const kids = sort(children.get(session.id) ?? []);
    for (const [index, child] of kids.entries())
      walk(child, nextLead, index === kids.length - 1 ? '└─ ' : '├─ ');
  };
  for (const root of sort(children.get(undefined) ?? [])) walk(root, '', '');
  const last = (cells[0]?.length ?? 0) - 1;
  const widths = cells[0]?.map((_, column) =>
    column === last ? 0 : Math.max(...cells.map((row) => visibleWidth(row[column]))),
  );
  if (!widths) return [];
  return cells.map((row) =>
    row
      .map((cell, column) =>
        column === last ? cell : `${cell}${' '.repeat(widths[column] - visibleWidth(cell) + 2)}`,
      )
      .join('')
      .trimEnd(),
  );
}

function displayPath(path: string) {
  if (!process.stdout.isTTY) return oneLine(path);
  const text = sanitizeText(oneLine(path));
  const home = (process.env.HOME || homedir()).replace(/\/+$/, '');
  return home && `${text}/`.startsWith(`${home}/`) ? `~${text.slice(home.length)}` : text;
}

function providerRows(statuses: readonly ProviderStatus[]) {
  if (!process.stdout.isTTY)
    return statuses.map((status) =>
      sanitizeText(
        status.type
          ? `${status.provider}\t${status.type}\t${status.source ?? ''}`.trimEnd()
          : `${status.provider}\tnot configured`,
      ),
    );
  const rows = statuses.map(({ provider, type, source }) =>
    [provider, type ?? 'not configured', ...(type ? [source ?? ''] : [])]
      .map(oneLine)
      .map(sanitizeText),
  );
  const widths = [0, 1].map((column) =>
    Math.max(0, ...rows.map((row) => visibleWidth(row[column]))),
  );
  return rows.map((row) =>
    row
      .map((cell, column) =>
        column === row.length - 1
          ? cell
          : `${cell}${' '.repeat(widths[column] - visibleWidth(cell) + 2)}`,
      )
      .join('')
      .trimEnd(),
  );
}

function fileRows(files: readonly { id: string; path: string }[]) {
  const rows = files.map(({ id, path }) => ({ id: oneLine(id), path: displayPath(path) }));
  if (!process.stdout.isTTY) return rows.map(({ id, path }) => `${id}\t${path}`);
  const width = Math.max(...rows.map(({ id }) => visibleWidth(sanitizeText(id))));
  return rows.map(
    ({ id, path }) =>
      sanitizeText(id) + ' '.repeat(width - visibleWidth(sanitizeText(id)) + 2) + path,
  );
}

export function installCommand(
  parser: Command,
  name: string,
  registrar: CommandRegistrar,
  context: CommandContext,
) {
  const command = new Command(name).copyInheritedSettings(parser);
  registrar(command, context);
  parser.addCommand(command);
}

function collect(value: string, previous: string[] = []) {
  return [...previous, value];
}

/** Resolves relative paths from the attached session. The shell already runs in its own directory. */
export function pathFrom({ session, cwd }: CommandContext) {
  return (path: string) => (session && path ? resolve(cwd, path) : path);
}

export function addSessionOptions(command: Command, agent = 'default') {
  return command
    .option('--agent <name>', 'agent to use', agent)
    .option(
      '--model <provider/model[:thinking]>',
      'override agent model and thinking (default: off)',
    )
    .option('--cwd <path>', 'working directory')
    .option('--dir <path>', 'additional directory (repeatable)', collect);
}

function sessionCommand(
  command: Command,
  description: string,
  context: CommandContext,
  operation: (id: string) => void | Promise<void>,
) {
  command.description(description);
  const id = context.session?.id;
  if (id === undefined) command.argument('<id>', 'session ID').action(operation);
  else
    command
      .argument('[id]', 'session ID')
      .action((target: string | undefined) => operation(target ?? id));
}

const lsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List sessions')
    .option('--cwd <path>', 'filter by exact working directory', pathFrom(context))
    .addOption(
      new Option('--state <state...>', 'match a session state (repeatable)').choices([
        'running',
        'pending',
        'waiting',
        'idle',
        'error',
      ]),
    )
    .option('--parent <id>', 'match direct workers of a parent')
    .action(async (options) => {
      const sessions = await context.slopq.ls({
        parent: context.session?.id,
        ...options,
        signal: context.signal,
      });
      for (const row of sessionRows(sessions)) context.print(row);
    });
};

const agentsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List effective agents')
    .option('--cwd <path>', 'working directory', pathFrom(context))
    .action(({ cwd = context.cwd }) => {
      for (const row of fileRows(context.slopq.agents({ cwd }))) context.print(row);
    });
};

const skillsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List effective skills')
    .option('--cwd <path>', 'working directory', pathFrom(context))
    .action(({ cwd = context.cwd }) => {
      for (const row of fileRows(context.slopq.skills({ cwd }))) context.print(row);
    });
};

const instructionsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List AGENTS.md files in prompt order')
    .option('--cwd <path>', 'working directory', pathFrom(context))
    .action(({ cwd = context.cwd }) => {
      for (const path of context.slopq.instructions({ cwd })) context.print(displayPath(path));
    });
};

const modelsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List models and optionally refresh catalogs')
    .argument('[provider]', 'provider ID')
    .option('--refresh', 'refresh catalogs from the network')
    .action(async (provider: string | undefined, options: { refresh?: boolean }) => {
      for (const model of await context.slopq.models(provider, {
        refresh: options.refresh,
        signal: context.signal,
      }))
        context.print(sanitizeText(model));
    });
};

const providersCommand: CommandRegistrar = (command, context) => {
  command.description('List providers and their auth status').action(async () => {
    const statuses = await context.slopq.providers({ signal: context.signal });
    for (const row of providerRows(statuses)) context.print(row);
  });
};

const lastCommand: CommandRegistrar = (command, context) => {
  sessionCommand(command, 'Print the latest final answer without waiting', context, async (id) =>
    context.print(await context.slopq.last(id, { signal: context.signal })),
  );
};

const interruptCommand: CommandRegistrar = (command, context) => {
  sessionCommand(command, 'Interrupt the active run', context, (id) => context.slopq.interrupt(id));
};

const clearCommand: CommandRegistrar = (command, context) => {
  sessionCommand(command, 'Clear model history', context, (id) => context.slopq.clear(id));
};

const loginCommand: CommandRegistrar = (command, context) => {
  command
    .description('Sign in to a provider')
    .argument('<provider>', 'provider ID')
    .option('--api-key', 'use API key login instead of OAuth')
    .action(async (provider: string, options: LoginOptions) => {
      await context.login(provider, options);
      context.print(`Logged in to ${provider}`);
    });
};

const logoutCommand: CommandRegistrar = (command, context) => {
  command
    .description('Remove a saved provider credential')
    .argument('<provider>', 'provider ID')
    .action(async (provider: string) => {
      await context.slopq.logout(provider);
      context.print(`Logged out of ${provider}`);
    });
};

const rmCommand: CommandRegistrar = (command, context) => {
  command
    .description('Delete sessions and their workers')
    .argument('<id...>', 'session IDs')
    .action(async (ids: string[]) => {
      const attached = context.session?.id;
      if (attached && ids.includes(attached)) throw new Error('Cannot delete the attached session');
      for (const id of ids) await context.slopq.rm(id);
    });
};

export const builtinCommands: Readonly<Record<string, CommandRegistrar>> = {
  ls: lsCommand,
  agents: agentsCommand,
  skills: skillsCommand,
  instructions: instructionsCommand,
  models: modelsCommand,
  providers: providersCommand,
  last: lastCommand,
  interrupt: interruptCommand,
  clear: clearCommand,
  login: loginCommand,
  logout: logoutCommand,
  rm: rmCommand,
};
