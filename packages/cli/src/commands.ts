import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { Argument, Command, Option } from 'commander';

import type { PromptOptions } from './api.ts';
import type { LoginOptions } from './auth.ts';
import { parseWhen } from './date.ts';
import type { CommandContext, CommandRegistrar, RegisteredCommand, Runtime } from './extensions.ts';
import type { ProviderStatus } from './models.ts';
import type { SessionOptions, SessionSummary } from './session.ts';
import { oneLine, sanitizeText, sessionSubject } from './text.ts';

const completionSources = new WeakMap<Argument | Option, Completion>();
const activeStates = new Set(['running', 'pending', 'waiting']);
const sessionColumns = ['id', 'agent', 'state', 'age', 'cwd', 'prompt'];

export interface CommandRouter {
  program: Command;
  runtime: Runtime;
  commands: ReadonlyMap<string, RegisteredCommand>;
}

/**
 * Built-in completion source for an argument or option in attach's completion menu.
 * `related-session` completes the attached session, its parent, and the direct children of either;
 * `any-session` completes every saved session; `model` completes models of providers with credentials.
 */
export type CompletionKind =
  | 'related-session'
  | 'any-session'
  | 'agent'
  | 'provider'
  | 'directory'
  | 'model';

/** An item returned by a custom completion function. The menu matches `value` and inserts it, then shows `description`. */
export interface CompletionItem {
  value: string;
  description?: string;
}

/** Receives the earlier positional values and returns items to offer, sync or async. */
export type CompletionFunction = (
  values: readonly string[],
) => CompletionItem[] | Promise<CompletionItem[]>;

export type Completion = CompletionKind | CompletionFunction;

function age(activity: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - activity) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function sessionFields({ id, agent, state, activity, cwd, prompt }: SessionSummary) {
  return [id, agent, state, age(activity), displayPath(cwd), sessionSubject(prompt)];
}

function sessionRows(sessions: readonly SessionSummary[]) {
  if (!process.stdout.isTTY) return table(sessionColumns, sessions.map(sessionFields));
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
    const fields = sessionFields(session);
    fields[0] = `${lead}${connector}${fields[0]}`;
    cells.push(fields);
    const nextLead = lead + (connector === '├─ ' ? '│  ' : connector === '└─ ' ? '   ' : '');
    const kids = sort(children.get(session.id) ?? []);
    for (const [index, child] of kids.entries())
      walk(child, nextLead, index === kids.length - 1 ? '└─ ' : '├─ ');
  }
  for (const root of sort(children.get(undefined) ?? [])) walk(root, '', '');
  return table(sessionColumns, cells);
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

function providerRows(statuses: readonly ProviderStatus[]) {
  const rows = statuses.map(({ provider, type, source }) => {
    const text = source?.trimEnd();
    return [provider, type ?? 'not configured', ...(type && text ? [text] : [])].map(sanitizeText);
  });
  return table(['provider', 'auth', 'source'], rows);
}

function sessionCommand(
  command: Command,
  description: string,
  context: CommandContext,
  operation: (id: string) => void | Promise<void>,
) {
  const id = context.session?.id;
  const argument = new Argument(id === undefined ? '<id>' : '[id]', 'session ID');
  if (id !== undefined) argument.default(id, 'attached session');
  command
    .description(description)
    .addArgument(withCompletion(argument, 'related-session'))
    .action((target: string) => operation(target));
}

const attachCommand: CommandRegistrar = (command, context) => {
  if (context.session) {
    command
      .description('Attach to a session')
      .addArgument(withCompletion(new Argument('<id>', 'session ID'), 'related-session'))
      .action((id: string) => context.attach(id));
    return;
  }
  command
    .summary('Attach to a session, defaulting to the newest used one here')
    .description(
      'Attach to a session, defaulting to the newest used top-level session in this directory',
    )
    .addArgument(withCompletion(new Argument('[id]', 'session ID'), 'related-session'))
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
  command
    .description('Create a session')
    .addOption(agentOption(session?.agent ?? 'default'))
    .addOption(modelOption())
    .addOption(cwdOption(context))
    .action(async (options: SessionOptions) => {
      const inherited =
        session && command.getOptionValueSource('agent') === 'default'
          ? { model: `${session.model}:${session.thinking}` }
          : {};
      const id = await context.slopq.new({
        ...inherited,
        ...options,
        ...(session ? { cwd: options.cwd ?? session.cwd } : {}),
      });
      return session ? context.attach(id) : context.print(id);
    });
};

const lsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List sessions')
    .addOption(cwdOption(context, 'filter by exact working directory'))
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
      withCompletion(new Option('--parent <id>', 'match parent and direct workers'), 'any-session'),
    )
    .addOption(new Option('--after <when>', 'match trees active at or after this time'))
    .addOption(new Option('--before <when>', 'match trees active before this time'))
    .action(async ({ active, after, before, ...options }) => {
      const reference = new Date();
      const sessions = await context.slopq.ls({
        parent: context.session?.id,
        ...options,
        after: after === undefined ? undefined : await parseWhen(after, reference),
        before: before === undefined ? undefined : await parseWhen(before, reference),
        signal: context.signal,
      });
      for (const row of sessionRows(active ? activeSessions(sessions) : sessions))
        context.print(row);
    });
};

const agentsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List effective agents')
    .addOption(cwdOption(context))
    .action(({ cwd = context.cwd }) => {
      const rows = context.slopq.agents({ cwd }).map(({ id, path }) => [id, displayPath(path)]);
      for (const row of table(['agent', 'path'], rows)) context.print(row);
    });
};

const promptCommand: CommandRegistrar = (command, context) => {
  command
    .description('Print the fully built system prompt')
    .addOption(agentOption())
    .addOption(cwdOption(context))
    .action(async ({ agent, cwd }: PromptOptions) => {
      const { session } = context;
      if (session && agent === undefined && cwd === undefined)
        return context.print(session.systemPrompt);
      context.print(
        await context.slopq.prompt({
          agent: agent ?? session?.agent,
          cwd: cwd ?? session?.cwd ?? context.cwd,
        }),
      );
    });
};

const modelsCommand: CommandRegistrar = (command, context) => {
  command
    .description('List models and optionally refresh catalogs')
    .addArgument(withCompletion(new Argument('[provider]', 'provider ID'), 'provider'))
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
    .addArgument(withCompletion(new Argument('<provider>', 'provider ID'), 'provider'))
    .option('--api-key', 'use API key login instead of OAuth')
    .action(async (provider: string, options: LoginOptions) => {
      await context.login(provider, options);
      context.print(`Logged in to ${provider}`);
    });
};

const logoutCommand: CommandRegistrar = (command, context) => {
  command
    .description('Remove a saved provider credential')
    .addArgument(withCompletion(new Argument('<provider>', 'provider ID'), 'provider'))
    .action(async (provider: string) => {
      await context.slopq.logout(provider);
      context.print(`Logged out of ${provider}`);
    });
};

function packageCommand(
  name: 'install' | 'uninstall',
  description: string,
  argument: string,
  argumentDescription: string,
): CommandRegistrar {
  return (command, context) => {
    command
      .description(description)
      .argument(argument, argumentDescription)
      .action(async (values: string[]) => {
        const output = await context.slopq[name](values, {
          cwd: context.cwd,
          signal: context.signal,
        });
        if (output.trim()) context.print(output.trimEnd());
        if (context.session) context.print('Restart attach to use the change');
      });
  };
}

function alignedRows(cells: readonly (readonly string[])[]) {
  const columns = Math.max(0, ...cells.map((row) => row.length - 1));
  const widths = Array.from({ length: columns }, (_, column) =>
    Math.max(0, ...cells.map((row) => (row[column] ?? '').length)),
  );
  return cells.map((row) =>
    row
      .map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] + 2)))
      .join('')
      .trimEnd(),
  );
}

export function displayPath(path: string) {
  if (!process.stdout.isTTY) return oneLine(path);
  const text = sanitizeText(oneLine(path));
  const home = (process.env.HOME || homedir()).replace(/\/+$/, '');
  return home && `${text}/`.startsWith(`${home}/`) ? `~${text.slice(home.length)}` : text;
}

export function table(columns: readonly string[], rows: readonly (readonly string[])[]) {
  if (!rows.length) return [];
  if (!process.stdout.isTTY) return rows.map((row) => row.map(oneLine).join('\t'));
  return alignedRows([
    columns.map((column) => sanitizeText(oneLine(column.toLowerCase()))),
    ...rows.map((row) => row.map((cell) => sanitizeText(oneLine(cell)))),
  ]);
}

/** Adds the shared `--cwd` option, resolving paths from the attached session and completing directories. */
export function cwdOption(context: CommandContext, description = 'working directory') {
  return withCompletion(
    new Option('--cwd <path>', description).argParser(pathFrom(context)),
    'directory',
  );
}

/** Tags an argument or option with a built-in completion kind or custom completion function. */
export function withCompletion<T extends Argument | Option>(value: T, completion: Completion): T {
  completionSources.set(value, completion);
  return value;
}

/**
 * Returns the completion source attached to an argument or option by `withCompletion`.
 * A `CompletionKind` names a built-in source; a function receives the earlier positional values.
 */
export function getCompletion(value: Argument | Option) {
  return completionSources.get(value);
}

/**
 * Installs a registered command on a parser under its name and returns the Commander command.
 * Non-empty `source` marks an extension command, which Commander lists under Extensions help.
 * The registrar receives `context` as given, so pass `{ ...ctx, print }` to capture another command's output.
 * To run another command, build its parser with `command.createCommand('slopq')` from the `command` your
 * registrar receives, call `exitOverride()`, and detect usage errors by an error with a `commander.*` `code`
 * rather than `instanceof CommanderError`.
 */
export function installCommand(
  parser: Command,
  command: RegisteredCommand,
  context: CommandContext,
) {
  const installed = new Command(command.name).copyInheritedSettings(parser);
  installed.helpGroup(command.source ? 'Extensions:' : (builtinHelpGroups[command.name] ?? ''));
  command.registrar(installed, context);
  parser.addCommand(installed);
  return installed;
}

/**
 * Argument parser for paths: when `context.session` is set, expands `~` and resolves relative paths from
 * `context.cwd`; otherwise returns the path unchanged. The shell expands paths itself.
 */
export function pathFrom({ session, cwd }: CommandContext) {
  const home = process.env.HOME || homedir();
  return (path: string) => {
    if (!session || !path) return path;
    if (path === '~') return home;
    if (path.startsWith('~/')) return join(home, path.slice(2));
    return resolve(cwd, path);
  };
}

export function agentOption(defaultAgent?: string) {
  const option = new Option('--agent <name>', 'agent to use');
  return withCompletion(
    defaultAgent === undefined ? option : option.default(defaultAgent),
    'agent',
  );
}

export function modelOption() {
  return withCompletion(
    new Option(
      '--model <provider/model[:thinking]>',
      'override agent model and thinking (default: off)',
    ),
    'model',
  );
}

const builtinHelpGroups: Readonly<Record<string, string>> = {
  attach: 'Sessions:',
  clear: 'Sessions:',
  interrupt: 'Sessions:',
  last: 'Sessions:',
  ls: 'Sessions:',
  new: 'Sessions:',
  agents: 'Agents and models:',
  install: 'Packages:',
  login: 'Agents and models:',
  logout: 'Agents and models:',
  models: 'Agents and models:',
  prompt: 'Agents and models:',
  providers: 'Agents and models:',
  uninstall: 'Packages:',
};

export const builtinCommands: Readonly<Record<string, CommandRegistrar>> = {
  ls: lsCommand,
  agents: agentsCommand,
  prompt: promptCommand,
  models: modelsCommand,
  providers: providersCommand,
  last: lastCommand,
  interrupt: interruptCommand,
  clear: clearCommand,
  login: loginCommand,
  logout: logoutCommand,
  install: packageCommand(
    'install',
    'Install extension packages with npm',
    '[spec...]',
    'npm package, tarball, git URL or local path',
  ),
  uninstall: packageCommand(
    'uninstall',
    'Uninstall extension packages with npm',
    '<name...>',
    'package name',
  ),
  new: newCommand,
  attach: attachCommand,
};

export async function withSignal<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  function cancel(signal: NodeJS.Signals) {
    controller.abort(new Error(`Interrupted by ${signal}`));
  }
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    return await operation(controller.signal);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
