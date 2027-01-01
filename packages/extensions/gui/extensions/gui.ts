import {
  type CommandContext,
  type ExtensionAPI,
  withCompletion,
  withExamples,
  withSignal,
} from '@slopq/cli';
import type { Command } from 'commander';

export default function register(api: ExtensionAPI) {
  function gui(command: Command, context: CommandContext) {
    withExamples(command, [
      ['slopq gui', 'Open the GUI on the newest session'],
      ['slopq gui "$id"', 'Open the GUI on a session'],
    ])
      .summary('Open the browser GUI')
      .description(
        'Serve a browser GUI for sessions on 127.0.0.1, preferring port 1337, print its URL and open it. Ctrl+C stops the server; sessions keep running',
      )
      .addArgument(withCompletion(command.createArgument('[id]', 'session ID'), 'related-session'))
      .option('--no-open', 'print the URL without opening a browser')
      .action(async (id: string | undefined, options: { open?: boolean }) => {
        if (id !== undefined) await context.slopq.get(id);
        await withSignal(async (signal) => {
          const { runGui } = await import('../src/server.ts');
          const stop = context.signal ? AbortSignal.any([signal, context.signal]) : signal;
          await runGui({
            slopq: context.slopq,
            registry: api.registry,
            cwd: context.cwd,
            initialId: id,
            signal: stop,
            commands: context.commands.filter((item) => item.registrar !== gui),
            print: (text) => context.print(text),
            open: options.open !== false,
          });
        });
      });
  }
  api.registerCommand('gui', gui);
}
