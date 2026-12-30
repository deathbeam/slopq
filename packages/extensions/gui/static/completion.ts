export function completionBefore(text: string, cursor: number | null): string | null {
  if (cursor === null) return null;
  const before = text.slice(0, cursor);
  if (!before.startsWith('/') || before.startsWith('//')) return null;
  if (/[\r\n]/.test(before)) return null;
  if (before.search(/\s/) <= 1) return null;
  return before;
}

export function completionRange(
  text: string,
  before: string,
  prefix: string,
  value: string,
): { start: number; end: number } {
  const start = before.length - prefix.length;
  let end = before.length;
  const quote = value[value.length - 1];
  if ((quote === '"' || quote === "'") && prefix.startsWith(quote) && text[end] === quote) end++;
  return { start, end };
}
