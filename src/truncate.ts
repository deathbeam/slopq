import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import { contentText } from '@earendil-works/pi-ai/utils/text';

const limit = 50 * 1024;
const truncationMarker = '[output truncated]';

type Keep = 'start' | 'end';

function finish(text: string, note: string, keep: Keep) {
  const first = keep === 'start' ? text : note;
  const second = keep === 'start' ? note : text;
  return `${first}${first && !first.endsWith('\n') ? '\n' : ''}${second}`;
}

function errorNote(error: unknown) {
  return `[output truncated; could not save full output: ${error instanceof Error ? error.message : String(error)}]`;
}

function savedNote(path: string, limited = false) {
  return `[output truncated; full output: ${path}${limited ? '; only the first 10 MiB were saved' : ''}]`;
}

function outputPath() {
  return resolve(tmpdir(), `slopq-output-${randomUUID()}.txt`);
}

function cut(text: string, budget: number, keep: Keep) {
  const data = Buffer.from(text);
  if (keep === 'start') {
    let end = Math.min(data.length, Math.max(0, budget));
    while (end > 0 && end < data.length && (data[end] & 0xc0) === 0x80) end--;
    return data.subarray(0, end).toString();
  }
  const size = Math.max(0, budget);
  if (size >= data.length) return text;
  let start = data.length - size;
  while (start < data.length && (data[start] & 0xc0) === 0x80) start++;
  if (start > 0 && data[start - 1] !== 0x0a) {
    const newline = data.indexOf(0x0a, start);
    // Keep at least half the byte budget when the only newline is near the end.
    if (newline >= 0 && newline - start < size / 2) start = newline + 1;
  }
  return data.subarray(start).toString();
}

function save(text: string) {
  const path = outputPath();
  try {
    writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    return errorNote(error);
  }
  return savedNote(path);
}

export function appendTruncationNote(text: string) {
  return finish(text, truncationMarker, 'start');
}

export function capText(text: string) {
  return Buffer.byteLength(text) <= limit
    ? text
    : finish(cut(text, limit, 'start'), save(text), 'start');
}

export function createOutputCollector({
  save: spill = false,
  keep = 'start',
}: { save?: boolean; keep?: Keep } = {}) {
  let buffer = '';
  let size = 0;
  let truncated = false;
  let note = truncationMarker;
  let fd: number | undefined;
  let path = '';
  let saved = 0;
  function close(nextNote?: string) {
    if (nextNote) note = nextNote;
    if (fd === undefined) return;
    const current = fd;
    fd = undefined;
    try {
      closeSync(current);
    } catch (error) {
      note = errorNote(error);
    }
  }
  function writeFile(chunk: string) {
    if (fd === undefined) return;
    const part = cut(chunk, 10 * 1024 * 1024 - saved, 'start');
    try {
      appendFileSync(fd, part);
      saved += Buffer.byteLength(part);
      if (part.length < chunk.length) close(savedNote(path, true));
    } catch (error) {
      close(errorNote(error));
    }
  }
  return {
    write(chunk: string) {
      if (truncated && keep === 'start') {
        if (spill) writeFile(chunk);
        return fd !== undefined;
      }
      const full = buffer + chunk;
      size += Buffer.byteLength(chunk);
      if (!truncated && size <= limit) {
        buffer = full;
        return true;
      }
      if (!truncated) {
        truncated = true;
        if (spill) {
          try {
            path = outputPath();
            fd = openSync(path, 'wx', 0o600);
            note = savedNote(path);
            writeFile(full);
          } catch (error) {
            close(errorNote(error));
          }
        }
      } else if (spill) writeFile(chunk);
      if (keep === 'start') {
        buffer = cut(full, limit, keep);
      } else {
        buffer = full;
        if (size > 2 * limit) {
          buffer = cut(buffer, limit, keep);
          size = Buffer.byteLength(buffer);
        }
      }
      return keep === 'end' || fd !== undefined;
    },
    truncate() {
      truncated = true;
    },
    get truncated() {
      return truncated;
    },
    text() {
      close();
      if (!truncated) return buffer;
      return finish(keep === 'end' ? cut(buffer, limit, keep) : buffer, note, keep);
    },
    close: () => close(),
  };
}

export function capToolResult<T>(result: AgentToolResult<T>): AgentToolResult<T> | undefined {
  const blocks = result.content ?? [];
  const fullText = contentText(blocks);
  if (Buffer.byteLength(fullText) <= limit + 2 * 1024) return undefined;
  const note = save(fullText);
  const content: AgentToolResult<T>['content'] = [];
  let used = -1;
  for (const b of blocks) {
    if (b.type !== 'text') content.push(b);
    else if (used <= limit) {
      const size = Buffer.byteLength(b.text) + 1;
      const fits = used + size <= limit;
      content.push(
        fits ? b : { ...b, text: finish(cut(b.text, limit - used - 1, 'start'), note, 'start') },
      );
      used = fits ? used + size : limit + 1;
    }
  }
  const { structuredContent: _, ...capped } = result;
  return { ...capped, content };
}
