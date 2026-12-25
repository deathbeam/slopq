import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { createOutputCollector, type ExtensionAPI, readSettings } from 'slopq';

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

const maxBase64Size = 4.5 * 1024 * 1024;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type MimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

function base64Size(size: number) {
  return 4 * Math.ceil(size / 3);
}

function ascii(data: Buffer, offset: number, length: number) {
  return data.toString('ascii', offset, offset + length);
}

function detectMimeType(data: Buffer): MimeType | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
    return 'image/jpeg';
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(data, 0, 6))) return 'image/gif';
  if (ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 4) === 'WEBP') return 'image/webp';
  return undefined;
}

function tooLarge(path: string) {
  return new Error(
    `Image ${path} is too large: base64 data must be below 4.5 MiB (${maxBase64Size} bytes). Resize the image and try again.`,
  );
}

// shortcut: neither pixel dimensions nor file completeness is checked, upgrade when providers reject such images.
async function loadImage(path: string, signal?: AbortSignal): Promise<ImageContent | undefined> {
  signal?.throwIfAborted();
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    const stats = await stat(path);
    signal?.throwIfAborted();
    if (!stats.isFile()) return undefined;
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
  try {
    signal?.throwIfAborted();
    const stats = await handle.stat();
    signal?.throwIfAborted();
    if (!stats.isFile()) return undefined;
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    signal?.throwIfAborted();
    const mimeType = detectMimeType(header.subarray(0, bytesRead));
    if (!mimeType) return undefined;
    if (base64Size(stats.size) >= maxBase64Size) throw tooLarge(path);
    const data = await handle.readFile({ signal });
    signal?.throwIfAborted();
    if (base64Size(data.length) >= maxBase64Size) throw tooLarge(path);
    return { type: 'image', data: data.toString('base64'), mimeType };
  } finally {
    await handle.close();
  }
}

function bashArgv(command: string): [string, string[]] {
  const { bash } = readSettings();
  if (bash !== undefined && (!bash || typeof bash !== 'object' || Array.isArray(bash)))
    throw new Error('Invalid settings: bash must be an object');
  const wrapper =
    bash && typeof bash === 'object' && !Array.isArray(bash)
      ? (bash as Record<string, unknown>).wrapper
      : undefined;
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

export default function register(api: ExtensionAPI) {
  api.registerTool<{ command: string; images?: string[] }>({
    name: 'bash',
    label: 'Bash',
    description: 'Run a Bash command in the session directory.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1 },
        images: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          maxItems: 4,
          description:
            'PNG, JPEG, GIF or WebP paths with base64 data below 4.5 MiB per image, attached after the command succeeds.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    async execute(_toolCallId, { command, images }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const [executable, args] = bashArgv(command);
      const child = spawn(executable, args, {
        cwd: ctx.cwd,
        env: { ...process.env, ...nonInteractive, SLOPQ_AGENT: ctx.session.agent },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const output = createOutputCollector({ save: true, keep: 'end' });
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
        const [code, killed] = await once(child, 'close').finally(() => {
          signal?.removeEventListener('abort', cancel);
        });
        if (signal?.aborted) throw new Error('Bash cancelled');
        const text = output.text();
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
            const image = await loadImage(resolved, signal);
            if (!image) {
              content.push({
                type: 'text',
                text: `Image ${path} could not be opened or is not a PNG, JPEG, GIF or WebP file.`,
              });
              continue;
            }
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
