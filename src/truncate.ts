import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import { contentText } from '@earendil-works/pi-ai/utils/text';

const limit = 50 * 1024;

function finish(h: string, n: string) {
  return `${h}${h && !h.endsWith('\n') ? '\n' : ''}${n}`;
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

function cut(text: string, budget: number) {
  const data = Buffer.from(text);
  let end = Math.min(data.length, Math.max(0, budget));
  while (end > 0 && end < data.length && (data[end] & 0xc0) === 0x80) end--;
  return data.subarray(0, end).toString();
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

export function capText(text: string) {
  return Buffer.byteLength(text) <= limit ? text : finish(cut(text, limit), save(text));
}

export function createOutputCollector({ save: spill = false } = {}) {
  let head = '';
  let size = 0;
  let truncated = false;
  let note = '[output truncated]';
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
    const part = cut(chunk, 10 * 1024 * 1024 - saved);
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
      if (truncated) {
        if (spill) writeFile(chunk);
        return false;
      }
      const full = head + chunk;
      size += Buffer.byteLength(chunk);
      if (size <= limit) {
        head = full;
        return true;
      }
      truncated = true;
      head = cut(full, limit);
      if (!spill) return false;
      try {
        path = outputPath();
        fd = openSync(path, 'wx', 0o600);
        note = savedNote(path);
        writeFile(full);
      } catch (error) {
        close(errorNote(error));
      }
      return false;
    },
    truncate() {
      truncated = true;
    },
    get truncated() {
      return truncated;
    },
    text() {
      close();
      return truncated ? finish(head, note) : head;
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
      content.push(fits ? b : { ...b, text: finish(cut(b.text, limit - used - 1), note) });
      used = fits ? used + size : limit + 1;
    }
  }
  const { structuredContent: _, ...capped } = result;
  return { ...capped, content };
}
