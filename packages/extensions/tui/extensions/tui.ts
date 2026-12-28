import { type ExtensionAPI, type Session, withCompletion, withExamples } from '@slopq/cli';

export default function register(api: ExtensionAPI) {
  api.registerCommand('attach', (command, context) => {
    withExamples(command, [
      ['slopq attach "$(slopq new)"', 'Start a chat'],
      ['slopq attach', 'Continue the last chat here'],
    ])
      .summary('Attach to a session')
      .description(
        'Attach to a session, defaulting to the newest used top-level session in this directory',
      )
      .addArgument(withCompletion(command.createArgument('[id]', 'session ID'), 'related-session'))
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
        const { attach } = await import('../src/attach.ts');
        let next: Session | undefined = session;
        while (next) next = await attach(next, context, api.registry);
      });
  });
}
