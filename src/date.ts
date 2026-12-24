// The negative lookahead preserves decimal durations such as 1.5h.
const numericDate = /^(?:(\d{4})-(\d{2})-(\d{2})(?=$|[ T])|(?!\d+\.\d+\s*[a-z])\d+[\s./-]+\d+)/i;

function invalid(value: string) {
  return new Error(
    `Invalid date ${JSON.stringify(value)}. Use a duration like 24h, a date like 2026-12-20, or a weekday like last friday.`,
  );
}

export async function parseWhen(value: string, reference = new Date()): Promise<number> {
  const text = value.trim();
  if (!text) throw invalid(value);
  const numeric = numericDate.exec(text);
  if (numeric && numeric[1] === undefined) throw invalid(value);
  const { parse } = await import('chrono-node/en');
  let input = text;
  let results = parse(input, reference, { forwardDate: false });
  let elapsed = /ago$/i.test(text);
  if (results.length === 0) {
    input = `${text} ago`;
    results = parse(input, reference, { forwardDate: false });
    elapsed = true;
  }
  if (results.length !== 1) throw invalid(value);
  const result = results[0];
  if (result.index !== 0 || result.text.length !== input.length || result.end) throw invalid(value);

  if (
    numeric &&
    (result.start.get('year') !== Number(numeric[1]) ||
      result.start.get('month') !== Number(numeric[2]) ||
      result.start.get('day') !== Number(numeric[3]))
  )
    throw invalid(value);
  if (result.start.isCertain('timezoneOffset') && !result.start.isCertain('hour'))
    throw invalid(value);

  // shortcut: chrono overflows short months, so "1 month ago" on March 31 is March 3; clamp if dates ever decide deletion
  let instant: number;
  if (elapsed || result.start.isCertain('hour')) {
    instant = result.start.date().getTime();
  } else {
    const year = result.start.get('year');
    const month = result.start.get('month');
    const day = result.start.get('day');
    if (year === null || month === null || day === null) throw invalid(value);
    let midnight = new Date(year, month - 1, day);
    if (/^\S+$/.test(text) && result.start.isCertain('weekday') && !result.start.isCertain('day')) {
      const today = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate());
      if (midnight > today) midnight = new Date(year, month - 1, day - 7);
    }
    instant = midnight.getTime();
  }
  if (!Number.isFinite(instant) || instant > reference.getTime()) throw invalid(value);
  return instant;
}
