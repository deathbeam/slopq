import { stripVTControlCharacters } from 'node:util';

// Even an escape sequence split across deltas must not reach the terminal.
export function safe(text: string) {
  return stripVTControlCharacters(text).replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu,
    '',
  );
}

export const toolName = (event: { toolName?: string }) => safe(event.toolName ?? 'tool');
export const errorText = (message?: string) => safe(message ?? 'unknown error');

export function oneLine(field: string) {
  return field.replace(/[\t-\r\x85\u2028\u2029]/g, ' ');
}
