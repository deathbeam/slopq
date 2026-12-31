#!/usr/bin/env node
import { text as readText } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

import { contentText } from '@earendil-works/pi-ai/utils/text';
import { type LoginOptions, slopq } from '@slopq/cli';
import { Argument, Command, CommanderError, Option } from 'commander';

import type {
  ListSessionsOptions,
  LogOptions,
  NewOptions,
  PromptOptions,
  SearchResult,
} from '../src/api.ts';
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
import { withoutImageData } from '../src/image.ts';
import type { ProviderStatus } from '../src/models.ts';
import {
  compareSessions,
  type LogType,
  logTypes,
  reportLabel,
  type Sender,
  type SessionSummary,
  sessionStates,
  type SetSessionOptions,
} from '../src/session.ts';
import { displayPath, oneLine, sanitizeText, sessionSubject, table } from '../src/text.ts';
import { shortenText } from '../src/transcript.ts';

const activeStates = new Set(['running', 'pending', 'waiting']);
const sessionColumns = ['id', 'agent', 'state', 'age', 'cwd', 'title'];
const searchColumns = [...sessionColumns, 'excerpt'];

type SessionFilterOptions = Omit<ListSessionsOptions, 'after' | 'before' | 'signal'> & {
  after?: string;
  before?: string;
};

const stdoutClosed = new AbortController();

function isBrokenPipe(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'EPIPE';
}

function ignoreBrokenPipe(error: Error) {
  if (isBrokenPipe(error)) {
    stdoutClosed.abort();
    return;
  }
  process.stdout.off('error', ignoreBrokenPipe);
  process.stdout.emit('error', error);
}

function display(text: string, stream: NodeJS.WriteStream = process.stdout) {
  return stream.isTTY ? sanitizeText(text) : text;
}

function messageLabel(message: { role: 'user' | 'assistant'; sender?: Sender }) {
  if (message.role === 'assistant') return '[assistant]';
  if (!message.sender) return '[user]';
  if (message.sender.reason === undefined) return '[parent]';
  return reportLabel(message.sender);
}

async function* logOutputs(
  id: string,
  { json, type, watch, signal }: LogOptions & { json?: boolean },
  context: CommandContext,
) {
  if (!json) {
    for await (const update of context.slopq.logs(id, {
      type: ['message'],
      watch,
      signal,
    })) {
      const { message } = update;
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      const text = contentText(message.content);
      // A cancelled worker reports without text.
      if (!text && !(message.role === 'user' && message.sender?.reason)) continue;
      yield display(`${messageLabel(message)}\n${text}\n`);
    }
    return;
  }
  for await (const update of context.slopq.logs(id, { type, watch, signal })) {
    yield display(JSON.stringify(withoutImageData(update)));
  }
}

async function printLogs(
  id: string,
  options: LogOptions & { json?: boolean },
  context: CommandContext,
  shell: boolean,
) {
  if (!shell) {
    for await (const output of logOutputs(id, { ...options, signal: context.signal }, context))
      context.print(output);
    return;
  }
  try {
    await pipeline(
      async function* ({ signal }: { signal?: AbortSignal } = {}) {
        for await (const output of logOutputs(id, { ...options, signal }, context))
          yield `${output}\n`;
      },
      process.stdout,
      { end: false },
    );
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

function sessionRowKey(summary: SessionSummary) {
  const [id, agent, state, , cwd, title] = sessionFields(summary);
  return JSON.stringify([id, agent, state, cwd, title]);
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

function searchGroups(results: readonly SearchResult[]) {
  const lines: string[] = [];
  for (const result of results) {
    if (lines.length) lines.push('');
    const [id, agent, state, age, cwd, title] = sessionFields(result);
    const header = [id, agent, ...(state === 'idle' ? [] : [state]), age, cwd].join('  ');
    lines.push(sanitizeText(oneLine(header)));
    if (title) lines.push(title);
    const rows = result.matches.length
      ? result.matches.map(({ role, sender, excerpt }) => ({
          label: sanitizeText(
            messageLabel({
              role,
              sender: sender && { ...sender, id: sender.id.slice(0, 8) },
            }),
          ),
          excerpt,
        }))
      : [{ label: `[${result.match}]`, excerpt: result.excerpt }];
    const labelWidth = Math.max(...rows.map((row) => row.label.length));
    for (const row of rows)
      lines.push(`  ${row.label.padEnd(labelWidth + 2)}${shortenText(row.excerpt, 80)}`);
    if (result.total > result.matches.length)
      lines.push(`  +${result.total - result.matches.length} more`);
  }
  return lines;
}

async function watchSessions(
  context: CommandContext,
  filters: ListSessionsOptions,
  active: boolean,
  signal: AbortSignal,
  json: boolean,
) {
  const watchSignal = AbortSignal.any([signal, stdoutClosed.signal]);
  const sessions = new Map<string, SessionSummary>();
  const compare = compareSessions(filters.parent);
  let keys = new Map<string, string>();
  let pending: NodeJS.Immediate | undefined;
  let drawn = '';
  function render() {
    const sorted = [...sessions.values()].sort(compare);
    const rows = active ? activeSessions(sorted) : sorted;
    if (json) {
      const next = new Map(rows.map((row) => [row.id, JSON.stringify(row)]));
      for (const row of rows) {
        const value = next.get(row.id)!;
        if (keys.get(row.id) === value) continue;
        context.print(value);
        keys.set(row.id, value);
      }
      for (const id of keys.keys())
        if (!next.has(id)) {
          context.print(JSON.stringify({ id, removed: true }));
          keys.delete(id);
        }
      return;
    }
    if (process.stdout.isTTY) {
      const frame = sessionRows(rows)
        .slice(0, Math.max(1, process.stdout.rows || 24))
        .map((line) => `${line}\x1b[K`)
        .join('\n');
      if (frame === drawn) return;
      process.stdout.write(`\x1b[H${frame}\x1b[J`);
      drawn = frame;
    } else {
      const next = new Map(rows.map((row) => [row.id, sessionRowKey(row)]));
      for (const row of rows) {
        if (keys.get(row.id) === next.get(row.id)) continue;
        const [line] = sessionRows([row]);
        if (line !== undefined) context.print(line);
      }
      keys = next;
    }
  }
  function resize() {
    drawn = '';
    render();
  }
  const terminal = process.stdout.isTTY && !json;
  if (terminal) {
    process.stdout.write('\x1b[?1049h\x1b[?7l\x1b[?25l');
    process.stdout.on('resize', resize);
  }
  const timer = terminal ? setInterval(render, 1000) : undefined;
  try {
    for await (const item of context.slopq.ls({ ...filters, watch: true, signal: watchSignal })) {
      if (watchSignal.aborted) break;
      if ('removed' in item) sessions.delete(item.id);
      else sessions.set(item.id, item);
      if (pending === undefined)
        pending = setImmediate(() => {
          pending = undefined;
          render();
        });
    }
  } finally {
    if (pending !== undefined) clearImmediate(pending);
    if (timer !== undefined) clearInterval(timer);
    if (terminal) {
      process.stdout.off('resize', resize);
      process.stdout.write('\x1b[?7h\x1b[?25h\x1b[?1049l');
    }
  }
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
    const environment = [
      ['SLOPQ_SESSION', "current session ID in an agent's bash"],
      ['SLOPQ_AGENT', "agent name in an agent's bash"],
    ] as const;
    const examples = program.commands.flatMap((command) => getExamples(command) ?? []);
    function format(rows: readonly (readonly [string, string])[]) {
      const width = Math.max(...rows.map(([name]) => name.length));
      return rows
        .map(([name, description]) => `  ${name.padEnd(width)}  ${description}`)
        .join('\n');
    }
    const environmentText = `\nEnvironment:\n${format(environment)}`;
    if (!examples.length) return environmentText;
    return `${environmentText}\n\nExamples:\n${format(examples)}`;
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
    .addOption(new Option('--json', 'print one JSON object'))
    .action(async (text, { image, json, ...options }: { image?: string[]; json?: boolean }) => {
      const prompt = await promptText(text);
      await withSignal(async (signal) => {
        const answer = await slopq.run(prompt, { ...options, images: image, signal });
        commandContext.print(json ? JSON.stringify(answer) : answer.text);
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
      .addOption(new Option('--title <title>', 'name the session'));
    if (session === undefined)
      command.addOption(
        withCompletion(
          new Option(
            '--parent <id>',
            'create a worker of this parent; inherits its model unless another is set',
          ),
          'any-session',
        ),
      );
    command.action(async (options: NewOptions) => {
      const inherited =
        session && command.getOptionValueSource('agent') === 'default'
          ? { model: session.model }
          : {};
      const id = await context.slopq.new({
        ...inherited,
        ...options,
        cwd: options.cwd ?? session?.cwd ?? context.cwd,
      });
      await context.open(id);
    });
  });

  builtin('fork', (command, context) => {
    command
      .helpGroup('Sessions:')
      .summary('Fork a session')
      .description('Create a new session with the same conversation')
      .addArgument(sessionArgument(context))
      .action(async (id: string) =>
        context.open(await context.slopq.fork(id, { signal: context.signal })),
      );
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
    .addOption(
      withCompletion(
        new Option(
          '--parent <id>',
          'send as this parent and request a report; the target must be its direct worker',
        ),
        'any-session',
      ),
    )
    .action(async (id, text, options: { image?: string[]; parent?: string }) => {
      const requestId = await slopq.send(id, await promptText(text, true), {
        images: options.image,
        parent: options.parent,
      });
      if (requestId) console.log(requestId);
    });

  withExamples(program.command('wait'), [
    ['slopq wait <id> && slopq result <id>', 'Wait and print the answer'],
  ])
    .description('Wait for a session and its workers to finish')
    .argument('<id>', 'session ID')
    .action((id) => slopq.wait(id));

  builtin('result', (command, context) => {
    command
      .helpGroup('Sessions:')
      .summary('Print the latest answer')
      .description('Print the latest final answer without waiting')
      .addOption(new Option('--json', 'print one JSON object'))
      .addArgument(sessionArgument(context))
      .action(async (id: string, { json }: { json?: boolean }) => {
        const { signal } = context;
        const answer = await context.slopq.result(id, { signal });
        context.print(json ? JSON.stringify(answer) : answer.text);
      });
  });

  builtin('ls', (command, context) => {
    withExamples(command, [['slopq ls --active', 'See what is running']])
      .helpGroup('Sessions:')
      .description('List sessions');
    sessionFilterOptions(command, context, { active: true });
    command.addOption(new Option('--json', 'print one JSON object per line'));
    if (context.session === undefined)
      command.addOption(
        new Option(
          '--watch',
          'watch for new or changed sessions; in a pipe print only new or changed rows',
        ),
      );
    command.action(async ({ active, after, before, json, watch, ...options }) => {
      const filters = await sessionFilters(context, { after, before, ...options });
      if (!watch) {
        const sessions = await Array.fromAsync(context.slopq.ls(filters));
        const rows = active ? activeSessions(sessions) : sessions;
        if (json) {
          for (const row of rows) context.print(JSON.stringify(row));
          return;
        }
        for (const row of sessionRows(rows)) context.print(row);
        return;
      }
      await withSignal((signal) => watchSessions(context, filters, active, signal, json));
    });
  });

  builtin('search', (command, context) => {
    command
      .helpGroup('Sessions:')
      .summary('Search sessions')
      .description('Search sessions by folder, title or first prompt, and message text')
      .argument('<text>', 'text to find, case-insensitive');
    sessionFilterOptions(command, context)
      .addOption(new Option('--json', 'print one JSON object per line'))
      .action(async (text: string, { after, before, json, ...options }) => {
        const results = await context.slopq.search(
          text,
          await sessionFilters(context, { after, before, ...options }),
        );
        if (json) {
          for (const result of results) context.print(JSON.stringify(result));
          return;
        }
        const rows = process.stdout.isTTY
          ? searchGroups(results)
          : table(
              searchColumns,
              results.map((result) => [...sessionFields(result), result.excerpt]),
            );
        for (const row of rows) context.print(row);
      });
  });

  builtin('cancel', (command, context) => {
    command
      .helpGroup('Sessions:')
      .description('Cancel the active run; queued messages stay and the session remains usable')
      .addArgument(sessionArgument(context))
      .action((id: string) => context.slopq.cancel(id));
  });

  builtin('clear', (command, context) => {
    command
      .helpGroup('Sessions:')
      .description('Clear session history')
      .addArgument(sessionArgument(context))
      .action((id: string) => context.slopq.clear(id, { signal: context.signal }));
  });

  builtin('rm', (command, context) => {
    command
      .helpGroup('Sessions:')
      .description(
        'Delete sessions and all their workers; history disappears from search and usage',
      )
      .addArgument(sessionArgument(context, { variadic: true }))
      .addHelpText('after', 'Stored images and isolated worker worktrees stay on disk.')
      .action((ids: string[]) => context.slopq.rm(ids));
  });

  builtin('get', (command, context) => {
    command
      .helpGroup('Sessions:')
      .summary('Show one session')
      .description('Show the state, metadata and last activity of a session')
      .addOption(new Option('--json', 'print one JSON object'))
      .addArgument(sessionArgument(context))
      .action(async (id: string, options: { json?: boolean }) => {
        const details = await context.slopq.get(id);
        if (options.json) return context.print(JSON.stringify(details));
        const rows = [
          ['id', details.id],
          ['state', details.state],
          ['agent', details.agent],
          ['model', details.model],
          ['cwd', displayPath(details.cwd)],
          ['parent', details.parentId ?? ''],
          ['title', details.title ?? ''],
          ['tools', details.tools.join(', ')],
          ['last activity', new Date(details.activity).toISOString()],
          ...(details.error === undefined ? [] : [['error', details.error]]),
        ];
        for (const row of table(['field', 'value'], rows)) context.print(row);
      });
  });

  builtin('set', (command, context) => {
    command
      .helpGroup('Sessions:')
      .summary('Set session fields')
      .description('Set the title, model or agent of a session')
      .addOption(new Option('--title <title>', 'set the session title'))
      .addOption(modelOption())
      .addOption(agentOption())
      .addArgument(sessionArgument(context))
      .action((id: string, options: SetSessionOptions) => context.slopq.set(id, options));
  });

  builtin('logs', (command, context) => {
    const typeOption = new Option(
      '--type <type>',
      'print only this update type (repeatable); implies --json',
    ).choices([...logTypes]);
    const validateType = typeOption.parseArg!;
    typeOption.argParser((value: string, previous: LogType[] = []) => [
      ...previous,
      validateType(value, value) as unknown as LogType,
    ]);
    withExamples(command, [['slopq logs "$id" --type message', 'Print only messages as NDJSON']])
      .helpGroup('Sessions:')
      .summary('Print a conversation')
      .description(
        `Print message text, or session updates as NDJSON with --json or --type${context.session === undefined ? '; --watch follows new output' : ''}`,
      )
      .addOption(new Option('--json', 'print session updates as NDJSON'))
      .addOption(typeOption)
      .addArgument(sessionArgument(context));
    if (context.session === undefined)
      command.addOption(new Option('--watch', 'follow new output'));
    command.action(async (id: string, options: LogOptions & { json?: boolean }) => {
      if (options.type?.length) options.json = true;
      await printLogs(id, options, context, context === commandContext);
    });
  });

  builtin('agents', (command, context) => {
    command
      .helpGroup('Agents and models:')
      .description('List agents')
      .addOption(cwdOption(context))
      .action(async ({ cwd = context.cwd }) => {
        const rows = (await context.slopq.agents({ cwd })).map(({ id, path }) => [
          id,
          displayPath(path),
        ]);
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
  if (stdoutClosed.signal.aborted && isBrokenPipe(error)) return;
  console.error(
    display(`slopq: ${error instanceof Error ? error.message : error}`, process.stderr),
  );
  process.exitCode = 1;
});
