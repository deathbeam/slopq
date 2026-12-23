import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createOutputCollector, type ExtensionAPI, loadImage } from 'slopq';

const defaultLimit = 100;

interface ReadArgs {
  path: string;
  offset?: number;
  limit?: number;
}

interface LsArgs {
  path?: string;
  limit?: number;
}

interface FindArgs {
  pattern: string;
  path?: string;
  limit?: number;
}

interface GrepArgs extends FindArgs {
  glob?: string;
  literal?: boolean;
  ignoreCase?: boolean;
}

function result(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

async function ripgrep(
  args: string[],
  root: string,
  signal: AbortSignal | undefined,
  limit: number,
) {
  signal?.throwIfAborted();
  const child = spawn('rg', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const cancel = () => {
    child.kill('SIGKILL');
  };
  const output = createOutputCollector();
  const errors = createOutputCollector();
  let lines = 0;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    for (const char of chunk) {
      if (lines >= limit) {
        output.truncate();
        cancel();
        return;
      }
      if (!output.write(char)) {
        cancel();
        return;
      }
      if (char === '\n') lines++;
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    if (!errors.write(chunk)) cancel();
  });
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();

  try {
    const { code, signal: exitSignal } = await closed;
    signal?.throwIfAborted();
    if (spawnError) {
      if ('code' in spawnError && spawnError.code === 'ENOENT')
        throw new Error('ripgrep (rg) was not found on PATH', { cause: spawnError });
      throw new Error(`Could not start ripgrep: ${spawnError.message}`, { cause: spawnError });
    }
    if (code === 0 || code === 1) return output.text();
    if (output.truncated && code === null && exitSignal === 'SIGKILL') return output.text();
    const detail = errors.text().trim();
    throw new Error(
      `ripgrep failed for ${root}: ${detail || `exit ${code ?? exitSignal ?? 'unknown'}`}`,
    );
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export default function register(api: ExtensionAPI) {
  api.registerTool<ReadArgs>({
    name: 'read',
    label: 'Read',
    description:
      'Read UTF-8 text or PNG, JPEG, GIF and WebP images with base64 data below 4.5 MiB. Relative paths resolve against the session directory. For text, offset is 1-based, limit caps lines, and output stops at 50 KiB with a truncation marker. Images ignore offset and limit.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1 },
        offset: { type: 'integer', minimum: 1, default: 1 },
        limit: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(_toolCallId, { path, offset = 1, limit }, signal, _onUpdate, ctx) {
      const resolved = resolve(ctx.cwd, path);
      const image = await loadImage(resolved, signal);
      if (image) {
        return {
          content: [{ type: 'text', text: `Read image file ${path} [${image.mimeType}]` }, image],
        };
      }
      const input = createReadStream(resolved, { encoding: 'utf8', signal });
      let line = 1;
      let selected = 0;
      const output = createOutputCollector();

      for await (const chunk of input) {
        for (const char of chunk) {
          if (line < offset) {
            if (char === '\n') line++;
            continue;
          }
          if (limit !== undefined && selected >= limit) {
            output.truncate();
            break;
          }
          if (!output.write(char)) break;
          if (char === '\n') {
            line++;
            selected++;
          }
        }
        if (output.truncated) break;
      }
      signal?.throwIfAborted();

      return result(output.text());
    },
  });

  api.registerTool<LsArgs>({
    name: 'ls',
    label: 'List files',
    description:
      'List immediate directory entries, including hidden entries, sorted by name. Directories end in /. Relative paths resolve against the session directory.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, default: '.' },
        limit: { type: 'integer', minimum: 1, default: defaultLimit },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, { path = '.', limit = defaultLimit }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const entries = await readdir(resolve(ctx.cwd, path), { withFileTypes: true });
      signal?.throwIfAborted();
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const output = createOutputCollector();
      for (const [index, entry] of entries.entries()) {
        if (index >= limit) {
          output.truncate();
          break;
        }
        if (!output.write(`${entry.name}${entry.isDirectory() ? '/' : ''}\n`)) break;
      }
      return result(output.text() || 'No entries.');
    },
  });

  api.registerTool<FindArgs>({
    name: 'find',
    label: 'Find files',
    description:
      'Find files recursively with a ripgrep glob. Returns absolute paths and follows standard ripgrep hidden and ignore rules. Relative paths resolve against the session directory.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1 },
        path: { type: 'string', minLength: 1, default: '.' },
        limit: { type: 'integer', minimum: 1, default: defaultLimit },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    async execute(
      _toolCallId,
      { pattern, path = '.', limit = defaultLimit },
      signal,
      _onUpdate,
      ctx,
    ) {
      const root = resolve(ctx.cwd, path);
      const output = await ripgrep(
        ['--no-config', '--no-follow', '--files', '--glob', pattern, '--', root],
        root,
        signal,
        limit,
      );
      return result(output || 'No files.');
    },
  });

  api.registerTool<GrepArgs>({
    name: 'grep',
    label: 'Search text',
    description:
      'Search files with a regex or literal string. Returns absolute file:line:text matches, or a notice without line or text for a binary file, and follows standard ripgrep hidden and ignore rules. Relative paths resolve against the session directory.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1 },
        path: { type: 'string', minLength: 1, default: '.' },
        glob: { type: 'string', minLength: 1 },
        literal: { type: 'boolean', default: false },
        ignoreCase: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, default: defaultLimit },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    async execute(
      _toolCallId,
      { pattern, path = '.', glob, literal = false, ignoreCase = false, limit = defaultLimit },
      signal,
      _onUpdate,
      ctx,
    ) {
      const root = resolve(ctx.cwd, path);
      const args = [
        '--no-config',
        '--no-follow',
        '--with-filename',
        '--line-number',
        ...(literal ? ['--fixed-strings'] : []),
        ...(ignoreCase ? ['--ignore-case'] : []),
        ...(glob === undefined ? [] : ['--glob', glob]),
        '-e',
        pattern,
        '--',
        root,
      ];
      const output = await ripgrep(args, root, signal, limit);
      return result(output || 'No matches.');
    },
  });
}
