import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { ImageContent } from '@earendil-works/pi-ai';
import { imageSize } from 'image-size';

const maxBase64Size = 4.5 * 1024 * 1024;
const maxImageSide = 2000;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type MimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export type LoadImageOptions = { name?: string; signal?: AbortSignal; cwd?: string };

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
  let dimensions: { width: number; height: number } | undefined;
  try {
    dimensions = imageSize(data);
  } catch {
    // Unreadable dimensions are accepted; see the shortcut below.
  }
  if (dimensions && (dimensions.width > maxImageSide || dimensions.height > maxImageSide))
    throw tooLarge(
      name,
      `${dimensions.width}x${dimensions.height}px exceeds the ${maxImageSide}x${maxImageSide}px limit`,
    );
  return { type: 'image', data: base64Data, mimeType };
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
