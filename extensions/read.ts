import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import type { ExtensionAPI } from 'slopq';

const cap = 32 * 1024;
const marker = '[read truncated]';

interface ReadArgs {
  path: string;
  offset?: number;
  limit?: number;
}

export default function register(api: ExtensionAPI) {
  api.registerTool<ReadArgs>({
    name: 'read',
    label: 'Read',
    description:
      'Read UTF-8 text. Relative paths resolve against the session directory. offset is 1-based; limit caps lines. Reads up to 32 KiB plus a truncation marker.',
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
      const input = createReadStream(resolve(ctx.cwd, path), { encoding: 'utf8', signal });
      let line = 1;
      let selected = 0;
      let bytes = 0;
      let output = '';
      let truncated = false;

      for await (const chunk of input) {
        for (const char of chunk) {
          if (line < offset) {
            if (char === '\n') line++;
            continue;
          }
          if (limit !== undefined && selected >= limit) {
            truncated = true;
            break;
          }
          const size = Buffer.byteLength(char);
          if (bytes + size > cap) {
            truncated = true;
            break;
          }
          output += char;
          bytes += size;
          if (char === '\n') {
            line++;
            selected++;
          }
        }
        if (truncated) break;
      }
      signal?.throwIfAborted();

      const suffix = output.endsWith('\n') ? marker : `\n${marker}`;
      return {
        content: [{ type: 'text', text: truncated ? `${output}${suffix}` : output }],
      };
    },
  });
}
