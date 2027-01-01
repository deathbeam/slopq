import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';

import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import {
  createOutputCollector,
  type ExtensionAPI,
  loadImage,
  readAgent,
  readSettings,
} from '@slopq/cli';

const defaultTimeout = 300;
const maxTimeout = 86400;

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

interface BashArgs {
  command: string;
  description: string;
  images?: string[];
  timeout?: number;
}

function readBashSettings() {
  const { bash } = readSettings();
  if (bash !== undefined && (!bash || typeof bash !== 'object' || Array.isArray(bash)))
    throw new Error('Invalid settings: bash must be an object');
  return (bash ?? {}) as Record<string, unknown>;
}

function bashArgv(command: string, bash: Record<string, unknown>): [string, string[]] {
  const { wrapper } = bash;
  if (wrapper === undefined) return ['/bin/bash', ['--noprofile', '--norc', '-c', command]];
  if (
    !Array.isArray(wrapper) ||
    !wrapper.length ||
    !wrapper.every((part) => typeof part === 'string' && part.length > 0)
  )
    throw new Error(
      'Invalid settings: bash.wrapper must be a non-empty array of non-empty strings',
    );
  return [wrapper[0], [...wrapper.slice(1), '/bin/bash', '--noprofile', '--norc', '-c', command]];
}

function resolveTimeout(bash: Record<string, unknown>, timeout: number | undefined) {
  const configured = bash.timeout;
  if (
    configured !== undefined &&
    (typeof configured !== 'number' ||
      !Number.isInteger(configured) ||
      configured < 1 ||
      configured > maxTimeout)
  )
    throw new Error(`Invalid settings: bash.timeout must be an integer from 1 to ${maxTimeout}`);
  return timeout ?? configured ?? defaultTimeout;
}

function prepareBashArgs(args: unknown): BashArgs {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args as BashArgs;
  const params = { ...(args as Record<string, unknown>) };
  if (typeof params.description !== 'string') params.description = '';
  return params as unknown as BashArgs;
}

export default function register(api: ExtensionAPI) {
  api.registerTool<BashArgs>({
    name: 'bash',
    label: 'Bash',
    description: 'Run a Bash command in the session directory.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1 },
        description: {
          type: 'string',
          description:
            "Say what the command does in about 5 to 10 plain words, in the user's language, without repeating the command, flags or paths.",
        },
        images: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          maxItems: 4,
          description:
            'PNG, JPEG, GIF or WebP paths with base64 data below 4.5 MiB and each side at most 2000 px per image, attached after the command succeeds.',
        },
        timeout: {
          type: 'integer',
          minimum: 1,
          maximum: maxTimeout,
          description: `Timeout in seconds, from 1 to ${maxTimeout}. Defaults to the bash.timeout setting, or ${defaultTimeout} if that is not set. Long commands need a larger value.`,
        },
      },
      required: ['command', 'description'],
      additionalProperties: false,
    },
    prepareArguments: prepareBashArgs,
    async execute(_toolCallId, { command, images, timeout }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const bash = readBashSettings();
      const [executable, args] = bashArgv(command, bash);
      const limit = resolveTimeout(bash, timeout);
      let readOnly = true;
      try {
        readOnly = readAgent(ctx.session.agent, ctx.cwd).agent.readOnly === true;
      } catch {
        // An unreadable agent cannot prove the session is writable, so fail closed.
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...nonInteractive,
        SLOPQ_AGENT: ctx.session.agent,
      };
      if (readOnly) env.SLOPQ_READ_ONLY = '1';
      else delete env.SLOPQ_READ_ONLY;
      if (ctx.session.id === undefined) delete env.SLOPQ_SESSION;
      else env.SLOPQ_SESSION = ctx.session.id;
      const child = spawn(executable, args, {
        cwd: ctx.cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const output = createOutputCollector();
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
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        cancel();
      }, limit * 1000);
      signal?.addEventListener('abort', cancel, { once: true });
      process.once('exit', cancel);
      try {
        const [code, killed] = await once(child, 'close').finally(() => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          process.off('exit', cancel);
        });
        if (signal?.aborted) throw new Error('Bash cancelled');
        const text = output.text();
        if (timedOut) {
          throw new Error(
            `Bash timed out after ${limit} seconds. Use a larger timeout if the command needs more time.\n${text}`,
          );
        }
        if (code !== 0) {
          const notice =
            images === undefined
              ? ''
              : `${text.endsWith('\n') ? '' : '\n'}Images were not attached because the command failed. Use a second call to view them.`;
          throw new Error(`Bash exited with ${killed || code}\n${text}${notice}`);
        }
        if (images === undefined) return { content: [{ type: 'text', text }] };
        const content: (TextContent | ImageContent)[] = [{ type: 'text', text }];
        for (const path of images) {
          const resolved = resolve(ctx.cwd, path);
          try {
            const image = await loadImage(resolved, { signal });
            content.push(
              { type: 'text', text: `Read image file ${path} [${image.mimeType}]` },
              image,
            );
          } catch (error) {
            signal?.throwIfAborted();
            content.push({
              type: 'text',
              text: error instanceof Error ? error.message : String(error),
            });
          }
        }
        signal?.throwIfAborted();
        return { content };
      } finally {
        output.close();
      }
    },
  });
}
