#!/usr/bin/env node
import { constants } from 'node:os';
import { text as readText } from 'node:stream/consumers';
import { Command, CommanderError } from 'commander';
import { slopq } from 'slopq';
import {
  addSessionOptions,
  builtinCommands,
  type CommandRouter,
  installCommand,
} from '../src/commands.ts';
import { type CommandContext, getRuntime, type RegisteredCommand } from '../src/extensions.ts';
import { sessionConfig } from '../src/session.ts';
import { sanitizeText } from '../src/text.ts';
import { view } from '../src/view.ts';

function display(text: string, stream: NodeJS.WriteStream = process.stdout) {
  return stream.isTTY ? sanitizeText(text) : text;
}

async function login(provider: string, options: { apiKey?: boolean }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('login requires an interactive terminal');
  const { createTerminalInteraction } = await import('../src/tui/auth-prompt.ts');
  const interaction = createTerminalInteraction();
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
  const runtime = await getRuntime((error) => {
    console.error(display(`slopq: warning: ${error.message}`, process.stderr));
  });
  const installed = new Map<string, RegisteredCommand>();
  const commandContext: CommandContext = {
    slopq,
    cwd: process.cwd(),
    signal: undefined,
    print: (text) => console.log(display(text)),
    login,
  };
  const program = new Command();
  const router: CommandRouter = { program, runtime, commands: installed };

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

  addSessionOptions(program.command('new').description('Create a session and print its ID')).action(
    (options) => {
      console.log(slopq.new(options));
    },
  );

  installCommand(program, 'ls', builtinCommands.ls, commandContext);
  installCommand(program, 'agents', builtinCommands.agents, commandContext);
  installCommand(program, 'skills', builtinCommands.skills, commandContext);
  installCommand(program, 'instructions', builtinCommands.instructions, commandContext);
  installCommand(program, 'models', builtinCommands.models, commandContext);
  installCommand(program, 'providers', builtinCommands.providers, commandContext);

  program
    .command('exec')
    .description('Run a command in the session directory. Requires a literal -- after ID.')
    .argument('<id>', 'session ID')
    .argument('<command...>', 'command and arguments after --')
    .passThroughOptions()
    .action((id, command) => {
      if (command[0] !== '--') throw new Error('Expected -- before command');
      if (command.length < 2) throw new Error('Expected command after --');
      const child = slopq.exec(id, command.slice(1), { stdio: 'inherit' });
      if (child.error) throw child.error;
      // Node ignores some signals (notably SIGPIPE), so set a fallback before forwarding.
      process.exitCode = child.status ?? (child.signal ? 128 + constants.signals[child.signal] : 1);
      if (child.signal) process.kill(process.pid, child.signal);
    });

  addSessionOptions(
    program
      .command('run')
      .description('Print only the final answer without saving a session')
      .argument('[text]', 'prompt text'),
  ).action(async (text, options) => {
    sessionConfig(options);
    const piped = process.stdin.isTTY ? '' : await readText(process.stdin);
    const prompt =
      text?.trim() && piped.trim() ? `${text}\n\n${piped}` : text?.trim() ? text : piped;
    const controller = new AbortController();
    const cancel = (signal: NodeJS.Signals) =>
      controller.abort(new Error(`Interrupted by ${signal}`));
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    try {
      console.log(display(await slopq.run(prompt, { ...options, signal: controller.signal })));
    } finally {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  });

  program
    .command('send')
    .description('Send a prompt to a session (reads stdin when text is omitted)')
    .argument('<id>', 'session ID')
    .argument('[text]', 'prompt text')
    .action(async (id, text) => {
      const requestId = await slopq.send(id, text ?? (await readText(process.stdin)));
      if (requestId) console.log(requestId);
    });

  program
    .command('wait')
    .description('Wait for this session and its active workers to finish')
    .argument('<id>', 'session ID')
    .action((id) => slopq.wait(id));

  installCommand(program, 'last', builtinCommands.last, commandContext);

  program
    .command('events')
    .description('Print raw NDJSON')
    .argument('<id>', 'session ID')
    .option('--follow', 'keep reading new events')
    .action((id, options) => view(id, { follow: options.follow }));

  program
    .command('attach')
    .description('Type to send, Ctrl+C to detach')
    .argument('<id>', 'session ID')
    .action((id) => view(id, { router }));

  installCommand(program, 'interrupt', builtinCommands.interrupt, commandContext);
  installCommand(program, 'clear', builtinCommands.clear, commandContext);
  installCommand(program, 'login', builtinCommands.login, commandContext);
  installCommand(program, 'logout', builtinCommands.logout, commandContext);
  installCommand(program, 'rm', builtinCommands.rm, commandContext);

  for (const command of runtime.commands) {
    try {
      installCommand(program, command.name, command.registrar, commandContext);
      installed.set(command.name, command);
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
