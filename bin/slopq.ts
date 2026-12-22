#!/usr/bin/env node
import { constants } from 'node:os';
import { text as readText } from 'node:stream/consumers';
import { Command, CommanderError } from 'commander';
import { slopq } from 'slopq';
import { createSlopq } from '../src/api.ts';
import { displayPath, fileRows, sessionRows, view } from '../src/output.ts';
import { type SessionState, thinkingLevel } from '../src/session.ts';
import { safe } from '../src/text.ts';

function display(text: string, stream: NodeJS.WriteStream = process.stdout) {
  return stream.isTTY ? safe(text) : text;
}

function collect(value: string, previous: string[] = []) {
  return [...previous, value];
}

interface SessionCliOptions {
  agent: string;
  model?: string;
  thinking?: string;
  cwd?: string;
  dir?: string[];
}

function addSessionOptions(command: Command) {
  return command
    .option('--agent <name>', 'agent to use', 'default')
    .option('--model <provider/model>', 'override agent model')
    .option('--thinking <level>', 'override agent thinking')
    .option('--cwd <path>', 'working directory')
    .option('--dir <path>', 'additional directory (repeatable)', collect);
}

function sessionOptions(options: SessionCliOptions) {
  return {
    ...options,
    thinking: options.thinking === undefined ? undefined : thinkingLevel(options.thinking),
  };
}

const program = new Command();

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
    console.log(slopq.new(sessionOptions(options)));
  },
);

program
  .command('ls')
  .description('List sessions')
  .option('--cwd <path>', 'filter by exact working directory')
  .option('--state <state>', 'match a session state (repeatable)', collect)
  .option('--parent <id>', 'match direct workers of a parent')
  .action((options) => {
    for (const row of sessionRows(
      slopq.ls({
        cwd: options.cwd,
        state: options.state as SessionState[] | undefined,
        parentId: options.parent,
      }),
    ))
      console.log(display(row));
  });

for (const [name, description] of [
  ['agents', 'List effective agents'],
  ['skills', 'List effective skills'],
] as const) {
  program
    .command(name)
    .description(description)
    .option('--cwd <path>', 'working directory')
    .action((options) => {
      for (const row of fileRows(slopq[name]({ cwd: options.cwd }))) console.log(row);
    });
}

program
  .command('instructions')
  .description('List AGENTS.md files in prompt order')
  .option('--cwd <path>', 'working directory')
  .action((options) => {
    for (const path of slopq.instructions({ cwd: options.cwd })) console.log(displayPath(path));
  });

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
  const session = sessionOptions(options);
  const piped = process.stdin.isTTY ? '' : await readText(process.stdin);
  const prompt = text?.trim() && piped.trim() ? `${text}\n\n${piped}` : text?.trim() ? text : piped;
  const controller = new AbortController();
  const cancel = (signal: NodeJS.Signals) =>
    controller.abort(new Error(`Interrupted by ${signal}`));
  // Leave default signal handling in place until extension registration finishes.
  const foreground = createSlopq(undefined, () => {
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
  });
  try {
    console.log(display(await foreground.run(prompt, { ...session, signal: controller.signal })));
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
  .description('Wait for this session to finish')
  .argument('<id>', 'session ID')
  .action((id) => slopq.wait(id));

program
  .command('last')
  .description('Print the latest final answer without waiting')
  .argument('<id>', 'session ID')
  .action((id) => console.log(display(slopq.last(id))));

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
  .action((id) => view(id, { attach: true }));

program
  .command('interrupt')
  .description('Interrupt the active run')
  .argument('<id>', 'session ID')
  .action((id) => slopq.interrupt(id));

program
  .command('clear')
  .description('Clear model history')
  .argument('<id>', 'session ID')
  .action((id) => slopq.clear(id));

program
  .command('rm')
  .description('Delete sessions and their workers')
  .argument('<id...>', 'session IDs')
  .action(async (ids: string[]) => {
    for (const id of ids) await slopq.rm(id);
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode;
    return;
  }
  console.error(
    display(`slopq: ${error instanceof Error ? error.message : error}`, process.stderr),
  );
  process.exitCode = 1;
});
