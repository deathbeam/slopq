#!/usr/bin/env node
import { constants } from 'node:os';
import { text as readText } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { slopq } from 'slopq';
import { type SessionState, thinkingLevel } from '../src/session.ts';
import { createSlopq } from '../src/slopq.ts';
import { displayPath, fileRows, safe, sessionRows, view } from '../src/view.ts';

const usage = `Usage:
  slopq new [--agent name] [options]
  slopq ls [--cwd path] [--state state]... [--parent id]
  slopq agents [--cwd path]           List effective agents
  slopq skills [--cwd path]           List effective skills
  slopq instructions [--cwd path]     List AGENTS.md files in prompt order
  slopq exec ID -- CMD [args...]
  slopq run [text] [--agent name] [options]
  slopq send ID [text]                Reads stdin when text is omitted
  slopq wait ID                       Wait for this session to finish
  slopq last ID                       Print the latest final answer without waiting
  slopq events ID [--follow]          Print raw NDJSON
  slopq attach ID                     Type to send, Ctrl-D to detach
  slopq interrupt ID
  slopq clear ID
  slopq rm ID...

Options for new and run:
  --agent name             Agent to use (default: "default")
  --model provider/model   Overrides agent model and SLOPQ_MODEL
  --thinking level         Overrides agent thinking and SLOPQ_THINKING
  --cwd path               Working directory
  --dir path               Additional directory (repeatable)

run reads piped stdin whenever stdin is not a terminal. With both text and
nonblank piped input, it sends the text, a blank line, then the input.`;

function display(text: string, stream: NodeJS.WriteStream = process.stdout) {
  return stream.isTTY ? safe(text) : text;
}

function inventoryArgs(args: string[]) {
  try {
    return parseArgs({ args, options: { cwd: { type: 'string' } } }).values.cwd;
  } catch {
    throw new Error(usage);
  }
}

async function main([command, ...args]: string[]) {
  if (command === '--help') return console.log(usage);
  if (command === 'ls') {
    let values: { cwd?: string; state?: string[]; parent?: string };
    try {
      values = parseArgs({
        args,
        options: {
          cwd: { type: 'string' },
          state: { type: 'string', multiple: true },
          parent: { type: 'string' },
        },
      }).values;
    } catch {
      throw new Error(usage);
    }
    for (const row of sessionRows(
      slopq.ls({
        cwd: values.cwd,
        state: values.state as SessionState[] | undefined,
        parentId: values.parent,
      }),
    ))
      console.log(display(row));
    return;
  }
  if (command === 'agents' || command === 'skills') {
    for (const row of fileRows(slopq[command]({ cwd: inventoryArgs(args) }))) console.log(row);
    return;
  }
  if (command === 'instructions') {
    for (const path of slopq.instructions({ cwd: inventoryArgs(args) }))
      console.log(displayPath(path));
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
  if (command === 'rm') {
    if (!args.length) throw new Error(usage);
    for (const id of args) await slopq.rm(id);
    return;
  }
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
      agent: { type: 'string' },
      model: { type: 'string' },
      thinking: { type: 'string' },
      cwd: { type: 'string' },
      dir: { type: 'string', multiple: true },
    },
  });
  if (positionals.length > (command === 'new' ? 0 : 1)) throw new Error(usage);
  const options = { ...values, thinking: thinkingLevel(values.thinking) };
  if (command === 'new') return console.log(slopq.new(options));
  const text = positionals[0];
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
    console.log(display(await foreground.run(prompt, { ...options, signal: controller.signal })));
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
