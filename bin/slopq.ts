#!/usr/bin/env node
import { constants } from 'node:os';
import { text as readText } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { slopq } from 'slopq';
import { thinkingLevel } from '../src/session.ts';
import { createSlopq } from '../src/slopq.ts';
import { safe, sessionRow, view } from '../src/view.ts';

const usage = `Usage:
  slopq new [role] [options]
  slopq ls
  slopq exec ID -- CMD [args...]
  slopq run [role] [text] [options]
  slopq send ID [text]                Reads stdin when text is omitted
  slopq wait ID                       Wait for this session to finish
  slopq last ID                       Print the latest final answer without waiting
  slopq events ID [--follow]          Print raw NDJSON
  slopq attach ID                     Type to send, Ctrl-D to detach
  slopq interrupt ID
  slopq clear ID

Options for new and run:
  --model provider/model   Overrides role model and SLOPQ_MODEL
  --thinking level         Overrides role thinking and SLOPQ_THINKING
  --cwd path               Working directory
  --dir path               Additional directory (repeatable)

run reads piped text when omitted. With piped input a single argument is
the role; otherwise it is the text. The default role is "default".`;

function display(text: string, stream: NodeJS.WriteStream = process.stdout) {
  return stream.isTTY ? safe(text) : text;
}

async function main([command, ...args]: string[]) {
  if (command === '--help') return console.log(usage);
  if (command === 'ls' && !args.length) {
    for (const session of slopq.ls()) console.log(display(sessionRow(session)));
    return;
  }
  if (command === 'exec' && args[1] === '--' && args[2]) {
    const child = slopq.exec(args[0], args.slice(2), { stdio: 'inherit' });
    if (child.error) throw child.error;
    // Node ignores some signals (notably SIGPIPE), so set a fallback before forwarding.
    process.exitCode = child.status ?? (child.signal ? 128 + constants.signals[child.signal] : 1);
    if (child.signal) process.kill(process.pid, child.signal);
    return;
  }
  if (command === 'wait' && args.length === 1) return slopq.wait(args[0]);
  if (command === 'last' && args.length === 1) return console.log(display(slopq.last(args[0])));
  if (command === 'interrupt' && args.length === 1) return slopq.interrupt(args[0]);
  if (command === 'clear' && args.length === 1) return slopq.clear(args[0]);
  if (command === 'attach' && args.length === 1) return view(args[0], { attach: true });
  if (command === 'events') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { follow: { type: 'boolean' } },
    });
    if (positionals.length !== 1) throw new Error(usage);
    return view(positionals[0], values);
  }
  if (command === 'send') {
    const { positionals } = parseArgs({ args, allowPositionals: true });
    if (!positionals.length || positionals.length > 2) throw new Error(usage);
    const [id, text] = positionals;
    const requestId = await slopq.send(id, text ?? (await readText(process.stdin)));
    if (requestId) console.log(requestId);
    return;
  }
  if (command !== 'new' && command !== 'run') throw new Error(usage);
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      model: { type: 'string' },
      thinking: { type: 'string' },
      cwd: { type: 'string' },
      dir: { type: 'string', multiple: true },
    },
  });
  if (positionals.length > (command === 'new' ? 1 : 2)) throw new Error(usage);
  const options = { ...values, thinking: thinkingLevel(values.thinking) };
  if (command === 'new') return console.log(slopq.new(positionals[0], options));
  let role: string | undefined = positionals[0];
  let text = positionals[1];
  if (text === undefined && !process.stdin.isTTY) text = await readText(process.stdin);
  if (!text && positionals.length === 1) [role, text] = [undefined, role];
  const controller = new AbortController();
  const cancel = (signal: NodeJS.Signals) =>
    controller.abort(new Error(`Interrupted by ${signal}`));
  // Leave default signal handling in place until extension registration finishes.
  const foreground = createSlopq(undefined, () => {
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
  });
  try {
    console.log(
      display(await foreground.run(role, text, { ...options, signal: controller.signal })),
    );
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(
    display(`slopq: ${error instanceof Error ? error.message : error}`, process.stderr),
  );
  process.exitCode = 1;
});
