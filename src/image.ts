import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';

import type { ImageContent } from '@earendil-works/pi-ai';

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
export async function loadImage(
  path: string,
  signal?: AbortSignal,
): Promise<ImageContent | undefined> {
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
