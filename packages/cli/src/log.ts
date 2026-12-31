import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { isMissing, stateDir } from './config.ts';
import type { EventInput, SessionEvent, SessionMessage, TranscriptUpdate } from './session.ts';

export const logPollMs = 50;
const blockSize = 64 * 1024;
const firstRecordBlockSize = 4096;

const imageExtensions: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const imageNamePattern = /^[0-9a-f]{64}\.(?:png|jpg|gif|webp)$/;

type ImageBlock = { type: 'image'; data: string | null; mimeType: string; file?: string };

function imagePath(name: unknown) {
  if (typeof name !== 'string' || !imageNamePattern.test(name))
    throw new Error('Invalid image file name');
  return join(stateDir(), 'images', name);
}

// Scan backward to the last two LFs. Only decode the complete record, never the torn suffix.
function* scanTail<T>(path: string, size: number) {
  const chunks = [];
  let end = 0;
  for (let offset = size; offset > 0;) {
    const length = Math.min(blockSize, offset);
    offset -= length;
    let chunk = Buffer.allocUnsafe(length);
    const bytesRead: number = yield { chunk, offset };
    if (bytesRead !== length) throw new Error(`Short read: ${path}`);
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
}

function updateImages<T extends SessionMessage>(
  message: T,
  update: (block: ImageBlock) => unknown,
): T {
  if (!Array.isArray(message.content) || !message.content.some((block) => block.type === 'image'))
    return message;
  const content = message.content.map((block) =>
    block.type === 'image' ? update(block as ImageBlock) : block,
  );
  return { ...message, content } as T;
}

export function readStoredImage(name: string) {
  const path = imagePath(name);
  const extension = name.slice(name.indexOf('.') + 1);
  const type = Object.keys(imageExtensions).find(
    (mimeType) => imageExtensions[mimeType] === extension,
  )!;
  return { body: readFileSync(path), type };
}

export function saveImages<T extends SessionMessage>(
  message: T,
  { refresh = true }: { refresh?: boolean } = {},
): T {
  return updateImages(message, (block) => {
    if (block.file !== undefined || typeof block.data !== 'string' || !block.data) return block;
    let temporary: string | undefined;
    try {
      const extension = imageExtensions[block.mimeType];
      if (!extension) return block;
      const bytes = Buffer.from(block.data, 'base64');
      if (bytes.toString('base64') !== block.data) return block;
      const name = `${createHash('sha256').update(bytes).digest('hex')}.${extension}`;
      const path = imagePath(name);
      if (!refresh && existsSync(path)) return { ...block, data: null, file: name };
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      temporary = join(dir, `.${randomUUID()}`);
      writeFileSync(temporary, bytes, { mode: 0o600 });
      renameSync(temporary, path);
      temporary = undefined;
      return { ...block, data: null, file: name };
    } catch {
      try {
        if (temporary) rmSync(temporary, { force: true });
      } catch {}
      return block;
    }
  });
}

export function withoutImageData(update: TranscriptUpdate): TranscriptUpdate {
  if (update.type !== 'message') return update;
  const { message } = update;
  if (!Array.isArray(message.content) || !message.content.some((block) => block.type === 'image'))
    return update;
  const saved = saveImages(message, { refresh: false });
  const content = (saved.content as typeof message.content).map((block) =>
    block.type === 'image' ? { ...block, data: null } : block,
  );
  return { ...update, message: { ...saved, content } } as TranscriptUpdate;
}

export function loadImages<T extends SessionMessage>(message: T): T {
  return updateImages(message, (block) => {
    if (block.data !== null || block.file === undefined) return block;
    try {
      const data = readFileSync(imagePath(block.file)).toString('base64');
      const { file: _file, ...rest } = block;
      return { ...rest, data };
    } catch (error) {
      if (!isMissing(error)) throw error;
      return { type: 'text', text: '[image no longer available]' };
    }
  });
}

// Resume at the last committed byte, never a torn tail the owner may replace.
export async function* readBatches(
  path: string,
  {
    offset = 0,
    watch = false,
    signal,
  }: { offset?: number; watch?: boolean; signal?: AbortSignal } = {},
) {
  if (signal?.aborted) return;
  let file = await open(path, 'r');
  try {
    while (!signal?.aborted) {
      let current;
      if (watch) {
        try {
          current = await stat(path);
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
      const { size, dev, ino } = await file.stat();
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
      if (signal?.aborted || !watch) return;
      if (!current) return;
      if (current.dev !== dev || current.ino !== ino) {
        const previous = file;
        try {
          file = await open(path, 'r');
        } catch (error) {
          if (isMissing(error)) return;
          throw error;
        }
        offset = 0;
        await previous.close();
        continue;
      }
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

export async function firstRecord(
  path: string,
  signal?: AbortSignal,
): Promise<SessionMessage | undefined> {
  const file = await open(path, 'r');
  try {
    const chunks = [];
    for (;;) {
      signal?.throwIfAborted();
      const buffer = Buffer.allocUnsafe(firstRecordBlockSize);
      const { bytesRead } = await file.read(buffer);
      const chunk = buffer.subarray(0, bytesRead);
      if (!chunk.length) return;
      const lf = chunk.indexOf(10);
      if (lf !== -1)
        return JSON.parse(Buffer.concat([...chunks, chunk.subarray(0, lf)]).toString('utf8'));
      chunks.push(chunk);
    }
  } finally {
    await file.close();
  }
}

export function lastRecord<T extends SessionMessage | SessionEvent>(path: string) {
  const fd = openSync(path, 'r');
  try {
    const scan = scanTail<T>(path, fstatSync(fd).size);
    let step = scan.next();
    while (!step.done) {
      const { chunk, offset } = step.value;
      step = scan.next(readSync(fd, chunk, 0, chunk.length, offset));
    }
    return step.value;
  } finally {
    closeSync(fd);
  }
}

export async function lastMessage(path: string, signal?: AbortSignal) {
  const file = await open(path, 'r');
  try {
    const scan = scanTail<SessionMessage>(path, (await file.stat()).size);
    let step = scan.next();
    while (!step.done) {
      signal?.throwIfAborted();
      const { chunk, offset } = step.value;
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      step = scan.next(bytesRead);
    }
    return step.value;
  } finally {
    await file.close();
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
    appendFileSync(path, `${JSON.stringify({ seq: ++seq, time: Date.now(), ...event })}\n`);
}
