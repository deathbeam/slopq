import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { ImageContent } from '@earendil-works/pi-ai';

import { isMissing, stateDir } from './config.ts';
import type { SessionMessage, TranscriptUpdate } from './session.ts';

const maxBase64Size = 4.5 * 1024 * 1024;
const maxImageSide = 2000;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const imageExtensions: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const imageNamePattern = /^[0-9a-f]{64}\.(?:png|jpg|gif|webp)$/;

type MimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export type LoadImageOptions = { name?: string; signal?: AbortSignal; cwd?: string };
type ImageBlock = { type: 'image'; data: string | null; mimeType: string; file?: string };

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

function tooLarge(name: string, reason: string) {
  return new Error(`Image ${name} is too large: ${reason}. Resize the image and try again.`);
}

function notImage(name: string) {
  return new Error(`Image ${name} is not a PNG, JPEG, GIF or WebP file.`);
}

function checkedHeader(data: Buffer, size: number, name: string): MimeType {
  const mimeType = detectMimeType(data.subarray(0, 12));
  if (!mimeType) throw notImage(name);
  if (base64Size(size) >= maxBase64Size)
    throw tooLarge(name, `base64 data must be below 4.5 MiB (${maxBase64Size} bytes)`);
  return mimeType;
}

async function checkedImage(data: Buffer, mimeType: MimeType, name: string): Promise<ImageContent> {
  const base64Data = data.toString('base64');
  const { getImageDimensions } = await import('@earendil-works/pi-tui');
  const dimensions = getImageDimensions(base64Data, mimeType);
  if (dimensions && (dimensions.widthPx > maxImageSide || dimensions.heightPx > maxImageSide))
    throw tooLarge(
      name,
      `${dimensions.widthPx}x${dimensions.heightPx}px exceeds the ${maxImageSide}x${maxImageSide}px limit`,
    );
  return { type: 'image', data: base64Data, mimeType };
}

function imagePath(name: unknown) {
  if (typeof name !== 'string' || !imageNamePattern.test(name))
    throw new Error('Invalid image file name');
  return join(stateDir(), 'images', name);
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

// shortcut: file completeness is not checked and unreadable dimensions are accepted, upgrade when providers reject such images.
export async function loadImage(
  source: string | Uint8Array,
  { name, signal, cwd }: LoadImageOptions = {},
): Promise<ImageContent> {
  signal?.throwIfAborted();
  if (source instanceof Uint8Array) {
    const label = name ?? 'data';
    const data = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
    return await checkedImage(data, checkedHeader(data, data.length, label), label);
  }
  const path = cwd === undefined ? source : resolve(cwd, source);
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw notImage(path);
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const mimeType = checkedHeader(header.subarray(0, bytesRead), stats.size, path);
    return await checkedImage(await handle.readFile({ signal }), mimeType, path);
  } finally {
    await handle.close();
  }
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
