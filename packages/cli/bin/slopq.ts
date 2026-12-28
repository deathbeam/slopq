#!/usr/bin/env node
import { join } from 'node:path';
import { text as readText } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

import { type LoginOptions, slopq } from '@slopq/cli';
import { Argument, Command, CommanderError, Help, Option } from 'commander';

import {
  agentOption,
  builtinCommands,
  cwdOption,
  installCommand,
  modelOption,
  withCompletion,
  withSignal,
} from '../src/commands.ts';
import { type CommandContext, getRuntime, type RegisteredCommand } from '../src/extensions.ts';
import { readBatches } from '../src/log.ts';
import { loadSession, type Session, sessionDir } from '../src/session.ts';
import { sanitizeText } from '../src/text.ts';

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
    if (!(error instanceof Error && 'code' in error && error.code === 'EPIPE')) throw error;
  }
}

async function promptText(text?: string, readTerminal = false) {
  if (readTerminal && text === undefined) return readText(process.stdin);
  const piped = process.stdin.isTTY ? '' : await readText(process.stdin);
  return text?.trim() && piped.trim() ? `${text}\n\n${piped}` : text?.trim() ? text : piped;
}

function imageOption() {
  return new Option('--image <path>', 'attach an image file, repeat for more').argParser(
    (value: string, previous: string[] = []) => [...previous, value],
  );
}

async function login(provider: string, options: LoginOptions & { signal?: AbortSignal }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('login requires an interactive terminal');
  options.signal?.throwIfAborted();
  const { createTerminalInteraction } = await import('../src/tui/auth-prompt.ts');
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
  const command = process.argv[2];
  const quiet = command === 'install' || command === 'uninstall';
  const runtime = await getRuntime((error) => {
    if (!quiet) console.error(display(`slopq: warning: ${error.message}`, process.stderr));
  });
  const commands: RegisteredCommand[] = [];
  const program = new Command();
  let rootAttachCommand: Command | undefined;
  const attachCommand: RegisteredCommand = {
    name: 'attach',
    source: '',
    registrar: (command, context) => {
      rootAttachCommand ??= command;
      command
        .summary('Attach to a session, defaulting to the newest used one here')
        .description(
          'Attach to a session, defaulting to the newest used top-level session in this directory',
        )
        .addArgument(withCompletion(new Argument('[id]', 'session ID'), 'related-session'))
        .action(async (id: string | undefined) => {
          const target =
            id ??
            (await context.slopq.ls({ cwd: context.cwd, signal: context.signal })).find(
              ({ parentId }) => parentId === undefined,
            )?.id;
          if (target === undefined) throw new Error('No top-level session found in this directory');
          const session = context.slopq.session(target);
          if (!process.stdin.isTTY || !process.stdout.isTTY)
            throw new Error(
              'attach requires an interactive terminal; use slopq events or slopq messages',
            );
          const { attach } = await import('../src/tui/attach.ts');
          let next: Session | undefined = session;
          while (next) next = await attach(next, rootAttachCommand!, context, runtime.registry);
        });
    },
  };
  const commandContext: CommandContext = {
    slopq,
    cwd: process.cwd(),
    signal: undefined,
    commands,
    print: (text) => console.log(display(text)),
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
    .exitOverride()
    .configureHelp({
      sortSubcommands: true,
      visibleCommands(command) {
        return Help.prototype.visibleCommands
          .call(this, command)
          .filter((item) => item.name() !== 'help' || command.commands.includes(item));
      },
    });

  for (const [name, registrar] of Object.entries(builtinCommands)) {
    const registered = { name, source: '', registrar };
    installCommand(program, registered, commandContext);
    commands.push(registered);
  }
  installCommand(program, attachCommand, commandContext);
  commands.push(attachCommand);

  program.commandsGroup('Sessions:');
  program
    .command('run')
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

  program
    .command('send')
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

  program
    .command('wait')
    .description('Wait for a session and its workers to finish')
    .argument('<id>', 'session ID')
    .action((id) => slopq.wait(id));

  program
    .command('events')
    .description('Print the event log as NDJSON')
    .argument('<id>', 'session ID')
    .option('--follow', 'keep reading new events')
    .action((id, options) => printLog(id, 'events', options.follow));

  program
    .command('messages')
    .description('Print the message log as NDJSON')
    .argument('<id>', 'session ID')
    .option('--follow', 'keep reading new messages')
    .action((id, options) => printLog(id, 'messages', options.follow));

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
  console.error(
    display(`slopq: ${error instanceof Error ? error.message : error}`, process.stderr),
  );
  process.exitCode = 1;
});
