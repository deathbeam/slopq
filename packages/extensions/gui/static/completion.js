export function completionBefore(text, cursor) {
  if (cursor === null) return null;
  const before = text.slice(0, cursor);
  if (!before.startsWith('/') || before.startsWith('//')) return null;
  if (/[\r\n]/.test(before)) return null;
  if (before.search(/\s/) <= 1) return null;
  return before;
}

export function completionRange(text, before, prefix, value) {
  const start = before.length - prefix.length;
  let end = before.length;
  const quote = value[value.length - 1];
  if ((quote === '"' || quote === "'") && prefix.startsWith(quote) && text[end] === quote) end++;
  return { start, end };
}
