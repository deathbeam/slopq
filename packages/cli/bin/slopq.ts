#!/usr/bin/env node
import { join } from 'node:path';
import { text as readText } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

import { type LoginOptions, slopq } from '@slopq/cli';
import { Argument, Command, CommanderError, Option } from 'commander';

import type { ListSessionsOptions, PromptOptions } from '../src/api.ts';
import {
  agentOption,
  cwdOption,
  getExamples,
  installCommand,
  modelOption,
  sessionArgument,
  withCompletion,
  withExamples,
  withSignal,
} from '../src/commands.ts';
import { parseWhen } from '../src/date.ts';
import {
  type CommandContext,
  type CommandRegistrar,
  getRuntime,
  type RegisteredCommand,
} from '../src/extensions.ts';
import { readBatches } from '../src/log.ts';
import type { ProviderStatus } from '../src/models.ts';
import {
  type EditSessionOptions,
  loadSession,
  type NewSessionOptions,
  type SessionSummary,
  sessionDir,
  sessionStates,
} from '../src/session.ts';
import { displayPath, sanitizeText, sessionSubject, table } from '../src/text.ts';

const activeStates = new Set(['running', 'pending', 'waiting']);
const sessionColumns = ['id', 'agent', 'state', 'age', 'cwd', 'title'];
const searchColumns = [...sessionColumns, 'excerpt'];

type SessionFilterOptions = Omit<ListSessionsOptions, 'after' | 'before' | 'signal'> & {
  after?: string;
  before?: string;
};

let stdoutBroken = false;

function isBrokenPipe(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'EPIPE';
}

function ignoreBrokenPipe(error: Error) {
  if (isBrokenPipe(error)) {
    stdoutBroken = true;
    return;
  }
  process.stdout.off('error', ignoreBrokenPipe);
  process.stdout.emit('error', error);
}

function display(text: string, stream: NodeJS.WriteStream = process.stdout) {
  return stream.isTTY ? sanitizeText(text) : text;
}

async function printLog(id: string, name: 'events' | 'messages', follow: boolean) {
  const session = loadSession(id);
  const path = join(sessionDir(session.id), `${name}.jsonl`);
  const tty = process.stdout.isTTY;
  try {
    await pipeline(async function* ({ signal }: { signal?: AbortSignal } = {}) {
      for await (const { data } of readBatches(path, { follow, signal })) {
        yield tty ? sanitizeText(data.toString()) : data;
      }
    }, process.stdout);
  } catch (error) {
    if (!isBrokenPipe(error)) throw error;
  }
}

async function promptText(text?: string, readTerminal = false) {
  if (readTerminal && text === undefined) return readText(process.stdin);
  const piped = process.stdin.isTTY ? '' : await readText(process.stdin);
  return text?.trim() && piped.trim() ? `${text}\n\n${piped}` : text?.trim() ? text : piped;
}

function age(activity: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - activity) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function sessionFields({ id, agent, state, activity, cwd, title, prompt }: SessionSummary) {
  return [id, agent, state, age(activity), displayPath(cwd), sessionSubject(title ?? prompt)];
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

function sessionFilterOptions(command: Command, context: CommandContext, { active = false } = {}) {
  command
    .addOption(cwdOption(context, 'filter by exact working directory'))
    .addOption(
      new Option('--state <state...>', 'match a session state (repeatable)').choices([
        ...sessionStates,
      ]),
    );
  if (active)
    command.addOption(
      new Option(
        '--active',
        'show all running, pending and waiting sessions, plus the latest top-level session by subtree activity',
      ).conflicts('state'),
    );
  return command
    .addOption(
      withCompletion(new Option('--parent <id>', 'match parent and direct workers'), 'any-session'),
    )
    .addOption(new Option('--after <when>', 'match trees active at or after this time'))
    .addOption(new Option('--before <when>', 'match trees active before this time'));
}

async function sessionFilters(
  context: CommandContext,
  { after, before, ...options }: SessionFilterOptions,
): Promise<ListSessionsOptions> {
  const reference = new Date();
  return {
    parent: context.session?.id,
    ...options,
    after: after === undefined ? undefined : await parseWhen(after, reference),
    before: before === undefined ? undefined : await parseWhen(before, reference),
    signal: context.signal,
  };
}

function providerRows(statuses: readonly ProviderStatus[]) {
  const rows = statuses.map(({ provider, type, source }) => {
    const text = source?.trimEnd();
    return [provider, type ?? 'not configured', ...(type && text ? [text] : [])].map(sanitizeText);
  });
  return table(['provider', 'auth', 'source'], rows);
}

function imageOption() {
  return new Option('--image <path>', 'add an image file, repeat for more').argParser(
    (value: string, previous: string[] = []) => [...previous, value],
  );
}

async function login(provider: string, options: LoginOptions & { signal?: AbortSignal }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('login requires an interactive terminal');
  options.signal?.throwIfAborted();
  const { createTerminalInteraction } = await import('../src/auth-prompt.ts');
  const interaction = createTerminalInteraction(options.signal);
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of signals) process.on(name, interaction.cancel);
  try {
    await slopq.login(provider, interaction, options);
  } finally {
    for (const name of signals) process.off(name, interaction.cancel);
    interaction.close();
  }
}

async function main() {
  process.stdout.on('error', ignoreBrokenPipe);
  const command = process.argv[2];
  const quiet = command === 'install' || command === 'uninstall';
  const runtime = await getRuntime((error) => {
    if (!quiet) console.error(display(`slopq: warning: ${error.message}`, process.stderr));
  });
  const commands: RegisteredCommand[] = [];
  const program = new Command();
  const commandContext: CommandContext = {
    slopq,
    cwd: process.cwd(),
    signal: undefined,
    commands,
    print: (text) => console.log(display(text)),
    open(id) {
      this.print(id);
    },
    login,
  };

  program
    .name('slopq')
    .description('Run one prompt or keep a model conversation on disk.')
    .enablePositionalOptions()
    .configureOutput({
      writeOut: (text) => process.stdout.write(display(text)),
      writeErr: (text) => process.stderr.write(display(text, process.stderr)),
      outputError: (text, write) => write(display(text, process.stderr)),
    })
    .exitOverride();
  program.addHelpText('after', () => {
    const examples = program.commands.flatMap((command) => getExamples(command) ?? []);
    if (!examples.length) return '';
    const width = Math.max(...examples.map(([command]) => command.length));
    return `\nExamples:\n${examples
      .map(([command, description]) => `  ${command.padEnd(width)}  ${description}`)
      .join('\n')}`;
  });

  function builtin(name: string, registrar: CommandRegistrar) {
    const registered = { name, source: '', registrar };
    installCommand(program, registered, commandContext);
    commands.push(registered);
  }

  program.commandsGroup('Sessions:');

  withExamples(program.command('run'), [
    ['slopq run "Explain this project"', 'Ask once'],
    ['git diff | slopq run "Review this change"', 'Ask about piped input'],
  ])
    .summary('Print one answer without saving a session')
    .description('Print one answer without saving a session. Piped stdin is appended to the text.')
    .argument('[text]', 'prompt text')
    .addOption(agentOption('default'))
    .addOption(modelOption())
    .addOption(cwdOption(commandContext))
    .addOption(imageOption())
    .action(async (text, { image, ...options }: { image?: string[] }) => {
      const prompt = await promptText(text);
      await withSignal(async (signal) => {
        console.log(display(await slopq.run(prompt, { ...options, images: image, signal })));
      });
    });

  builtin('new', (command, context) => {
    const { session } = context;
    command
      .helpGroup('Sessions:')
      .description('Create a session')
      .addOption(agentOption(session?.agent ?? 'default'))
      .addOption(modelOption())
      .addOption(cwdOption(context))
      .addOption(new Option('--title <title>', 'name the session'))
      .action(async (options: NewSessionOptions) => {
        const inherited =
          session && command.getOptionValueSource('agent') === 'default'
            ? { model: session.model }
            : {};
        const id = await context.slopq.new({
          ...inherited,
          ...options,
          ...(session ? { cwd: options.cwd ?? session.cwd } : {}),
        });
        context.open(id);
      });
  });

  withExamples(program.command('send'), [
    ['slopq send <id> "Fix the failing tests"', 'Send work to a session'],
  ])
    .summary('Send a prompt to a session')
    .description(
      'Send a prompt to a session. Piped stdin is appended to the text. When text is omitted, read typed stdin.',
    )
    .argument('<id>', 'session ID')
    .argument('[text]', 'prompt text')
    .addOption(imageOption())
    .action(async (id, text, options: { image?: string[] }) => {
      const requestId = await slopq.send(id, await promptText(text, true), {
        images: options.image,
      });
      if (requestId) console.log(requestId);
    });

  withExamples(program.command('wait'), [
    ['slopq wait <id> && slopq last <id>', 'Wait and print the answer'],
  ])
    .description('Wait for a session and its workers to finish')
    .argument('<id>', 'session ID')
    .action((id) => slopq.wait(id));

  builtin('last', (command, context) => {
    command
      .helpGroup('Sessions:')
      .summary('Print the latest answer')
      .description('Print the latest final answer without waiting')
      .addArgument(sessionArgument(context))
      .action(async (id: string) =>
        context.print(await context.slopq.last(id, { signal: context.signal })),
      );
  });

  builtin('ls', (command, context) => {
    withExamples(command, [['slopq ls --active', 'See what is running']])
      .helpGroup('Sessions:')
      .description('List sessions');
    sessionFilterOptions(command, context, { active: true }).action(
      async ({ active, after, before, ...options }) => {
        const sessions = await context.slopq.ls(
          await sessionFilters(context, { after, before, ...options }),
        );
        for (const row of sessionRows(active ? activeSessions(sessions) : sessions))
          context.print(row);
      },
    );
  });

  builtin('search', (command, context) => {
    command
      .helpGroup('Sessions:')
      .summary('Search sessions')
      .description('Search sessions by folder, title or first prompt, and message text')
      .argument('<text>', 'text to find, case-insensitive');
    sessionFilterOptions(command, context).action(
      async (text: string, { after, before, ...options }) => {
        const results = await context.slopq.search(
          text,
          await sessionFilters(context, { after, before, ...options }),
        );
        for (const row of table(
          searchColumns,
          results.map((result) => [...sessionFields(result), result.excerpt]),
        ))
          context.print(row);
      },
    );
  });

  builtin('interrupt', (command, context) => {
    command
      .helpGroup('Sessions:')
      .description('Interrupt the active run')
      .addArgument(sessionArgument(context))
      .action((id: string) => context.slopq.interrupt(id));
  });

  builtin('clear', (command, context) => {
    command
      .helpGroup('Sessions:')
      .description('Clear session history')
      .addArgument(sessionArgument(context))
      .action((id: string) => context.slopq.clear(id, { signal: context.signal }));
  });

  builtin('edit', (command, context) => {
    command
      .helpGroup('Sessions:')
      .summary('Edit a session')
      .description(
        'Edit session settings. Switching the agent rebuilds the tools and system prompt. It also changes what the bash sandbox allows through SLOPQ_AGENT.',
      )
      .addOption(new Option('--title <title>', 'set the session title'))
      .addOption(modelOption())
      .addOption(agentOption())
      .addArgument(sessionArgument(context))
      .action((id: string, options: EditSessionOptions) => context.slopq.edit(id, options));
  });

  for (const name of ['messages', 'events'] as const)
    program
      .command(name)
      .description(`Print ${name} as NDJSON`)
      .argument('<id>', 'session ID')
      .option('--follow', `keep reading new ${name}`)
      .action((id, options) => printLog(id, name, options.follow));

  builtin('agents', (command, context) => {
    command
      .helpGroup('Agents and models:')
      .description('List agents')
      .addOption(cwdOption(context))
      .action(({ cwd = context.cwd }) => {
        const rows = context.slopq.agents({ cwd }).map(({ id, path }) => [id, displayPath(path)]);
        for (const row of table(['agent', 'path'], rows)) context.print(row);
      });
  });

  builtin('prompt', (command, context) => {
    command
      .helpGroup('Agents and models:')
      .description('Print the system prompt')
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
  });

  builtin('models', (command, context) => {
    command
      .helpGroup('Agents and models:')
      .description('List models')
      .addArgument(withCompletion(new Argument('[provider]', 'provider ID'), 'provider'))
      .option('--refresh', 'refresh catalogs from the network')
      .action(async (provider: string | undefined, options: { refresh?: boolean }) => {
        for (const model of await context.slopq.models(provider, {
          refresh: options.refresh,
          signal: context.signal,
        }))
          context.print(sanitizeText(model));
      });
  });

  builtin('providers', (command, context) => {
    command
      .helpGroup('Agents and models:')
      .description('List providers and auth status')
      .action(async () => {
        const statuses = await context.slopq.providers({ signal: context.signal });
        for (const row of providerRows(statuses)) context.print(row);
      });
  });

  builtin('login', (command, context) => {
    command
      .helpGroup('Agents and models:')
      .description('Sign in to a provider')
      .addArgument(withCompletion(new Argument('<provider>', 'provider ID'), 'provider'))
      .option('--api-key', 'use API key login instead of OAuth')
      .action(async (provider: string, options: LoginOptions) => {
        await context.login(provider, options);
        context.print(`Logged in to ${provider}`);
      });
  });

  builtin('logout', (command, context) => {
    command
      .helpGroup('Agents and models:')
      .summary('Sign out of a provider')
      .description('Remove a saved provider credential')
      .addArgument(withCompletion(new Argument('<provider>', 'provider ID'), 'provider'))
      .action(async (provider: string) => {
        await context.slopq.logout(provider);
        context.print(`Logged out of ${provider}`);
      });
  });

  builtin('install', (command, context) => {
    command
      .helpGroup('Packages:')
      .summary('Install or update packages')
      .description('Install extension packages with npm')
      .argument('[spec...]', 'npm package, tarball, git URL or local path')
      .option('-u, --update', 'update installed registry packages to latest')
      .action(async (values: string[], { update }: { update?: boolean }) => {
        const options = { cwd: context.cwd, signal: context.signal };
        const output = await context.slopq.install(values, { ...options, update });
        if (output.trim()) context.print(output.trimEnd());
      });
  });

  builtin('uninstall', (command, context) => {
    command
      .helpGroup('Packages:')
      .summary('Uninstall packages')
      .description('Uninstall extension packages with npm')
      .argument('<name...>', 'package name')
      .action(async (values: string[]) => {
        const options = { cwd: context.cwd, signal: context.signal };
        const output = await context.slopq.uninstall(values, options);
        if (output.trim()) context.print(output.trimEnd());
      });
  });

  for (const command of runtime.commands) {
    try {
      installCommand(program, command, commandContext);
      commands.push(command);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(display(`slopq: warning: ${command.source}: ${message}`, process.stderr));
    }
  }

  await program.parseAsync(process.argv);
}

await main().catch((error: unknown) => {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode;
    return;
  }
  if (stdoutBroken && isBrokenPipe(error)) return;
  console.error(
    display(`slopq: ${error instanceof Error ? error.message : error}`, process.stderr),
  );
  process.exitCode = 1;
});
