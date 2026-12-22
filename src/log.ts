import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  truncateSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EventInput, SessionEvent, SessionMessage } from './session.ts';

export const logPollMs = 50;
const blockSize = 64 * 1024;

// Resume at the last committed byte, never a torn tail the owner may replace.
export async function* readBatches(
  path: string,
  {
    offset = 0,
    follow = false,
    signal,
  }: { offset?: number; follow?: boolean | (() => boolean); signal?: AbortSignal } = {},
) {
  if (signal?.aborted) return;
  const file = await open(path, 'r');
  try {
    while (!signal?.aborted) {
      const { size } = await file.stat();
      let length = blockSize;
      while (offset < size && !signal?.aborted) {
        const buffer = Buffer.allocUnsafe(Math.min(length, size - offset));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
        if (!end) {
          if (bytesRead < length || offset + bytesRead === size) break;
          length *= 2;
          continue;
        }
        offset += end;
        length = blockSize;
        if (signal?.aborted) return;
        yield { data: buffer.subarray(0, end), offset };
      }
      if (signal?.aborted || !(typeof follow === 'function' ? follow() : follow)) return;
      await sleep(logPollMs);
    }
  } finally {
    await file.close();
  }
}

export function parseRecords<T extends SessionEvent | SessionMessage>(data: Buffer): T[] {
  return data
    .toString('utf8', 0, data.length - 1)
    .split('\n')
    .map((line) => JSON.parse(line));
}

export function firstRecord(path: string): SessionMessage | undefined {
  const fd = openSync(path, 'r');
  try {
    const chunks = [];
    for (;;) {
      const buffer = Buffer.allocUnsafe(blockSize);
      const chunk = buffer.subarray(0, readSync(fd, buffer));
      if (!chunk.length) return;
      const lf = chunk.indexOf(10);
      if (lf !== -1)
        return JSON.parse(Buffer.concat([...chunks, chunk.subarray(0, lf)]).toString('utf8'));
      chunks.push(chunk);
    }
  } finally {
    closeSync(fd);
  }
}

// Scan backward to the last two LFs. Only decode the complete record, never the torn suffix.
export function lastRecord<T extends SessionMessage | SessionEvent>(path: string) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const chunks = [];
    let end = 0;
    for (let offset = size; offset > 0; ) {
      const length = Math.min(blockSize, offset);
      offset -= length;
      let chunk = Buffer.allocUnsafe(length);
      if (readSync(fd, chunk, 0, length, offset) !== length) throw new Error(`Short read: ${path}`);
      if (!end) {
        const lf = chunk.lastIndexOf(10);
        if (lf === -1) continue;
        end = offset + lf + 1;
        chunk = chunk.subarray(0, lf);
      }
      const start = chunk.lastIndexOf(10) + 1;
      chunks.push(chunk.subarray(start));
      if (start) break;
    }
    const record: T | undefined = end
      ? JSON.parse(Buffer.concat(chunks.reverse()).toString('utf8'))
      : undefined;
    return { record, end, torn: end !== size };
  } finally {
    closeSync(fd);
  }
}

// Only the owner repairs a torn final record, before appending again.
export function repairAndReadLog(path: string) {
  const data = readFileSync(path);
  const end = data.lastIndexOf(10) + 1;
  if (end < data.length) truncateSync(path, end);
  return data.toString('utf8', 0, end);
}

export function createEventWriter(dir: string) {
  const path = join(dir, 'events.jsonl');
  const { record, end, torn } = lastRecord<SessionEvent>(path);
  if (torn) truncateSync(path, end);
  let seq = record?.seq ?? 0;
  return (event: EventInput) =>
    appendFileSync(path, `${JSON.stringify({ seq: ++seq, ...event })}\n`);
}
