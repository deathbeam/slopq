import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createOutputCollector, type ExtensionAPI } from 'slopq';

// Nobody can answer a prompt, close an editor or quit a pager here.
const nonInteractive = {
  EDITOR: 'true',
  VISUAL: 'true',
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  GIT_MERGE_AUTOEDIT: 'no',
  PAGER: 'cat',
  MANPAGER: 'cat',
  GIT_PAGER: 'cat',
  GH_PAGER: 'cat',
  AWS_PAGER: '',
  SYSTEMD_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '/bin/false',
  SSH_ASKPASS: '/bin/false',
  SSH_ASKPASS_REQUIRE: 'never',
  GCM_INTERACTIVE: 'never',
  GH_PROMPT_DISABLED: '1',
  DEBIAN_FRONTEND: 'noninteractive',
  PIP_NO_INPUT: '1',
  npm_config_yes: 'true',
};

export default function register(api: ExtensionAPI) {
  api.registerTool<{ command: string }>({
    name: 'bash',
    label: 'Bash',
    description: 'Run a Bash command in the session directory.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', minLength: 1 } },
      required: ['command'],
      additionalProperties: false,
    },
    async execute(_toolCallId, { command }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const child = spawn('/bin/bash', ['--noprofile', '--norc', '-c', command], {
        cwd: ctx.cwd,
        env: { ...process.env, ...nonInteractive },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const output = createOutputCollector({ save: true });
      function collect(chunk: string) {
        output.write(chunk);
      }
      child.stdout.setEncoding('utf8').on('data', collect);
      child.stderr.setEncoding('utf8').on('data', collect);
      function cancel() {
        // The shell may already have exited while descendants still hold the pipes.
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH'))
            child.emit('error', error);
        }
        child.stdout.destroy();
        child.stderr.destroy();
      }
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const [code, killed] = await once(child, 'close');
        if (signal?.aborted) throw new Error('Bash cancelled');
        if (code !== 0) throw new Error(`Bash exited with ${killed || code}\n${output.text()}`);
        return { content: [{ type: 'text', text: output.text() }] };
      } finally {
        output.close();
        signal?.removeEventListener('abort', cancel);
      }
    },
  });
}
