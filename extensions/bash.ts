import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { ExtensionAPI } from 'slopq';

const limit = 32 * 1024;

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
      // This limits accidental leaks, not file access. Use an external sandbox for isolation.
      const env: NodeJS.ProcessEnv = {};
      for (const key of ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR']) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
      }
      const child = spawn('/bin/bash', ['--noprofile', '--norc', '-c', command], {
        cwd: ctx.cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      function collect(chunk: string) {
        if (output.length <= limit) output += chunk.slice(0, limit + 1 - output.length);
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
        const text =
          output.length > limit ? `${output.slice(0, limit)}\n[output truncated]` : output;
        if (code !== 0) throw new Error(`Bash exited with ${killed || code}\n${text}`);
        return { content: [{ type: 'text', text }] };
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    },
  });
}
