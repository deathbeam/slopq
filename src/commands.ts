import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { visibleWidth } from '@earendil-works/pi-tui';
import { Argument, Command, Option } from 'commander';

import type { LoginOptions } from './auth.ts';
import type { CommandContext, CommandRegistrar, RegisteredCommand, Runtime } from './extensions.ts';
import type { ProviderStatus } from './models.ts';
import type { SessionOptions, SessionSummary } from './session.ts';
import { oneLine, sanitizeText, sessionSubject } from './text.ts';

const completionKinds = new WeakMap<Argument | Option, CompletionKind>();
const activeStates = new Set(['running', 'pending', 'waiting']);

export interface CommandRouter {
  program: Command;
  runtime: Runtime;
  commands: ReadonlyMap<string, RegisteredCommand>;
}

export type CompletionKind = 'related-session' | 'any-session' | 'agent' | 'provider' | 'directory';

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
  function subtreeActivity({ id, activity }: SessionSummary): number {
    const cached = newest.get(id);
    if (cached !== undefined) return cached;
    for (const child of children.get(id) ?? [])
      activity = Math.max(activity, subtreeActivity(child));
    newest.set(id, activity);
    return activity;
  }
  function sort(rows: SessionSummary[]) {
    return rows.sort((a, b) => subtreeActivity(b) - subtreeActivity(a) || a.id.localeCompare(b.id));
  }
  const cells: string[][] = [];
  function walk(session: SessionSummary, lead: string, connector: string) {
    const fields = sessionFields(session).map(sanitizeText);
    fields[0] = `${lead}${connector}${fields[0]}`;
    cells.push(fields);
    const nextLead = lead + (connector === '├─ ' ? '│  ' : connector === '└─ ' ? '   ' : '');
    const kids = sort(children.get(session.id) ?? []);
    for (const [index, child] of kids.entries())
      walk(child, nextLead, index === kids.length - 1 ? '└─ ' : '├─ ');
  }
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

function activeSessions(sessions: readonly SessionSummary[]) {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  let latest: SessionSummary | undefined;
  for (let session of sessions) {
    while (session.parentId !== undefined) {
      const parent = byId.get(session.parentId);
      if (!parent) break;
      session = parent;
    }
    if (session.parentId === undefined) {
      latest = session;
      break;
    }
  }
  return sessions.filter((session) => activeStates.has(session.state) || session === latest);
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

function sessionCommand(
  command: Command,
  description: string,
  context: CommandContext,
  operation: (id: string) => void | Promise<void>,
) {
  command.description(description);
  const id = context.session?.id;
  if (id === undefined)
    command
      .addArgument(withCompletionKind(new Argument('<id>', 'session ID'), 'related-session'))
      .action(operation);
  else
    command
      .addArgument(withCompletionKind(new Argument('[id]', 'session ID'), 'related-session'))
      .action((target: string | undefined) => operation(target ?? id));
}

const attachCommand: CommandRegistrar = (command, context) => {
  if (context.session) {
    command
      .description('Attach to a session')
      .addArgument(withCompletionKind(new Argument('<id>', 'session ID'), 'related-session'))
      .action((id: string) => context.attach(id));
    return;
  }
  command
    .description(
      'Attach to a session, defaulting to the newest top-level session in this directory',
    )
    .addArgument(withCompletionKind(new Argument('[id]', 'session ID'), 'related-session'))
    .action(async (id: string | undefined) => {
      if (id !== undefined) return context.attach(id);
      const session = (await context.slopq.ls({ cwd: context.cwd, signal: context.signal })).find(
        ({ parentId }) => parentId === undefined,
      );
      if (!session) throw new Error('No top-level session found in this directory');
      return context.attach(session.id);
    });
};

const newCommand: CommandRegistrar = (command, context) => {
  const { session } = context;
  command.description('Create a session');
  addSessionOptions(command, session?.agent).action((options: SessionOptions) => {
    const inherited =
      session && command.getOptionValueSource('agent') === 'default'
        ? { model: `${session.model}:${session.thinking}` }
        : {};
    const path = pathFrom(context);
    const id = context.slopq.new({
      ...inherited,
      ...options,
      ...(session ? { cwd: path(options.cwd ?? session.cwd) } : {}),
    });
    return session ? context.attach(id) : context.print(id);
  });
};

const lsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List sessions')
    .addOption(
      withCompletionKind(
        new Option('--cwd <path>', 'filter by exact working directory').argParser(
          pathFrom(context),
        ),
        'directory',
      ),
    )
    .addOption(
      new Option('--state <state...>', 'match a session state (repeatable)').choices([
        'running',
        'pending',
        'waiting',
        'idle',
        'error',
      ]),
    )
    .addOption(
      new Option(
        '--active',
        'show all running, pending and waiting sessions, plus the latest top-level session by subtree activity',
      ).conflicts('state'),
    )
    .addOption(
      withCompletionKind(
        new Option('--parent <id>', 'match parent and direct workers'),
        'any-session',
      ),
    )
    .action(async ({ active, ...options }) => {
      const sessions = await context.slopq.ls({
        parent: context.session?.id,
        ...options,
        signal: context.signal,
      });
      for (const row of sessionRows(active ? activeSessions(sessions) : sessions))
        context.print(row);
    });
};

const agentsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List effective agents')
    .addOption(
      withCompletionKind(
        new Option('--cwd <path>', 'working directory').argParser(pathFrom(context)),
        'directory',
      ),
    )
    .action(({ cwd = context.cwd }) => {
      for (const row of fileRows(context.slopq.agents({ cwd }))) context.print(row);
    });
};

const skillsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List effective skills')
    .addOption(
      withCompletionKind(
        new Option('--cwd <path>', 'working directory').argParser(pathFrom(context)),
        'directory',
      ),
    )
    .action(({ cwd = context.cwd }) => {
      for (const row of fileRows(context.slopq.skills({ cwd }))) context.print(row);
    });
};

const instructionsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List AGENTS.md files in prompt order')
    .addOption(
      withCompletionKind(
        new Option('--cwd <path>', 'working directory').argParser(pathFrom(context)),
        'directory',
      ),
    )
    .action(({ cwd = context.cwd }) => {
      for (const path of context.slopq.instructions({ cwd })) context.print(displayPath(path));
    });
};

const modelsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List models and optionally refresh catalogs')
    .addArgument(withCompletionKind(new Argument('[provider]', 'provider ID'), 'provider'))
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
  sessionCommand(command, 'Clear model history', context, (id) =>
    context.slopq.clear(id, { signal: context.signal }),
  );
};

const loginCommand: CommandRegistrar = (command, context) => {
  command
    .description('Sign in to a provider')
    .addArgument(withCompletionKind(new Argument('<provider>', 'provider ID'), 'provider'))
    .option('--api-key', 'use API key login instead of OAuth')
    .action(async (provider: string, options: LoginOptions) => {
      await context.login(provider, options);
      context.print(`Logged in to ${provider}`);
    });
};

const logoutCommand: CommandRegistrar = (command, context) => {
  command
    .description('Remove a saved provider credential')
    .addArgument(withCompletionKind(new Argument('<provider>', 'provider ID'), 'provider'))
    .action(async (provider: string) => {
      await context.slopq.logout(provider);
      context.print(`Logged out of ${provider}`);
    });
};

const rmCommand: CommandRegistrar = (command, context) => {
  command
    .description('Delete a session and its workers')
    .addArgument(withCompletionKind(new Argument('<id>', 'session ID'), 'related-session'))
    .action(async (id: string) => {
      const attached = context.session?.id;
      const parent = context.session?.parentId;
      if (attached && (id === attached || id === parent))
        throw new Error('Cannot delete the attached session or its parent');
      await context.slopq.rm(id, { signal: context.signal });
    });
};

export function withCompletionKind<T extends Argument | Option>(value: T, kind: CompletionKind): T {
  completionKinds.set(value, kind);
  return value;
}

export function getCompletionKind(value: Argument | Option) {
  return completionKinds.get(value);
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
  return command;
}

/** Resolves paths from the attached session. The shell expands paths itself. */
export function pathFrom({ session, cwd }: CommandContext) {
  const home = process.env.HOME || homedir();
  return (path: string) => {
    if (!session || !path) return path;
    if (path === '~') return home;
    if (path.startsWith('~/')) return join(home, path.slice(2));
    return resolve(cwd, path);
  };
}

export function addSessionOptions(command: Command, agent = 'default') {
  return command
    .addOption(
      withCompletionKind(new Option('--agent <name>', 'agent to use').default(agent), 'agent'),
    )
    .option(
      '--model <provider/model[:thinking]>',
      'override agent model and thinking (default: off)',
    )
    .addOption(withCompletionKind(new Option('--cwd <path>', 'working directory'), 'directory'));
}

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
  new: newCommand,
  attach: attachCommand,
};
