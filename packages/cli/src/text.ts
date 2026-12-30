import { homedir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';

import type { AssistantMessage } from '@earendil-works/pi-ai';

import { shortenText } from './transcript.ts';

// Even an escape sequence split across deltas must not reach the terminal.
export function sanitizeText(text: string) {
  return stripVTControlCharacters(text).replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu,
    '',
  );
}

export function hasContent(block: AssistantMessage['content'][number]): boolean {
  if (block.type === 'toolCall') return true;
  if (block.type === 'text') return block.text.length > 0 || Boolean(block.textSignature);
  return block.thinking.length > 0 || Boolean(block.thinkingSignature) || block.redacted === true;
}

export function oneLine(field: string) {
  return field.replace(/[\t-\r\x85\u2028\u2029]/g, ' ');
}

export function displayPath(path: string) {
  if (!process.stdout.isTTY) return oneLine(path);
  const text = sanitizeText(oneLine(path));
  const home = (process.env.HOME || homedir()).replace(/\/+$/, '');
  return home && `${text}/`.startsWith(`${home}/`) ? `~${text.slice(home.length)}` : text;
}

export function table(columns: readonly string[], rows: readonly (readonly string[])[]) {
  if (!rows.length) return [];
  if (!process.stdout.isTTY) return rows.map((row) => row.map(oneLine).join('\t'));
  const cells = [columns.map((column) => column.toLowerCase()), ...rows].map((row) =>
    row.map((cell) => sanitizeText(oneLine(cell))),
  );
  const widths = columns.map((_, column) =>
    Math.max(...cells.map((row) => (row[column] ?? '').length)),
  );
  return cells.map((row) =>
    row
      .map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] + 2)))
      .join('')
      .trimEnd(),
  );
}

export function sessionSubject(prompt: string, max = 80) {
  return shortenText(sanitizeText(oneLine(prompt)).trim().replace(/\s+/gu, ' '), max);
}
