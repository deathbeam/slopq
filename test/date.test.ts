import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseWhen } from '../packages/slopq/src/date.ts';

function fixedTZ(t: TestContext) {
  const previous = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
}

test('parseWhen handles durations, local dates, times and recent weekdays', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 11, 25, 15, 30); // Friday
  const cases = [
    ['30m', reference.getTime() - 30 * 60_000],
    ['24h', reference.getTime() - 24 * 3_600_000],
    ['3d', reference.getTime() - 3 * 86_400_000],
    ['2w', reference.getTime() - 14 * 86_400_000],
    ['2 weeks', reference.getTime() - 14 * 86_400_000],
    ['2 weeks ago', reference.getTime() - 14 * 86_400_000],
    ['2026-12-20', new Date(2026, 11, 20).getTime()],
    ['2026-12-20 14:05', new Date(2026, 11, 20, 14, 5).getTime()],
    ['friday', new Date(2026, 11, 25).getTime()],
    ['fri.', new Date(2026, 11, 25).getTime()],
    ['last friday', new Date(2026, 11, 18).getTime()],
    ['monday', new Date(2026, 11, 21).getTime()],
    ['mon', new Date(2026, 11, 21).getTime()],
  ] as const;
  for (const [text, expected] of cases)
    assert.equal(await parseWhen(text, reference), expected, text);
});

test('parseWhen rejects partial, ranged, empty and future inputs with useful errors', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 11, 25, 15, 30);
  for (const text of [
    '',
    'lst friday',
    'friday foo',
    '2026-12-20 to 2026-12-21',
    '2026-12-20 14:00 to 15:00',
    '2026-12-20 14:00 junk',
    'tomorrow',
    'next friday',
    '2027-01-01',
    '2026-12-25 16:00',
  ]) {
    await assert.rejects(parseWhen(text, reference), (error: Error) => {
      assert.match(error.message, /Invalid date/);
      assert.match(error.message, /24h/);
      assert.match(error.message, /2026-12-20/);
      assert.match(error.message, /last friday/);
      if (text) assert.ok(error.message.includes(text));
      return true;
    });
  }
});

test('parseWhen uses local midnight and elapsed hours across a clock change', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 10, 1, 12); // After the autumn clock change
  assert.equal(await parseWhen('2026-11-01', reference), Date.parse('2026-11-01T04:00:00Z'));
  assert.equal(await parseWhen('2026-03-08', reference), Date.parse('2026-03-08T05:00:00Z'));
  assert.equal(await parseWhen('24h', reference), reference.getTime() - 86_400_000);
  assert.equal(await parseWhen('3d', reference), reference.getTime() - 3 * 86_400_000);
});

test('parseWhen accepts only unambiguous ISO numeric dates', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 11, 25, 15, 30);
  for (const text of ['2026-13-01', '12/01/2026', '1.12.2026', '2026/12/20', '2026-1-01'])
    await assert.rejects(parseWhen(text, reference), /Invalid date/, text);
  assert.equal(await parseWhen('2024-02-29', reference), new Date(2024, 1, 29).getTime());
  assert.equal(
    await parseWhen('2026-12-20 14:05', reference),
    new Date(2026, 11, 20, 14, 5).getTime(),
  );
});

test('parseWhen rejects a timezone without a time and accepts attached ago', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 11, 25, 15, 30);
  await assert.rejects(parseWhen('2026-12-20 UTC', reference), /Invalid date/);
  await assert.rejects(parseWhen('2026-12-20 +05:00', reference), /Invalid date/);
  assert.equal(
    await parseWhen('2026-12-20 14:05 UTC', reference),
    Date.parse('2026-12-20T14:05:00Z'),
  );
  for (const text of ['2weeksago', '2 weeksago', '2 weeks ago'])
    assert.equal(await parseWhen(text, reference), reference.getTime() - 14 * 86_400_000, text);
});

test('parseWhen accepts mixed phrases and month-name dates', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 11, 24, 15, 30);
  assert.equal(
    await parseWhen('1 month 3 days ago', reference),
    new Date(2026, 10, 21, 15, 30).getTime(),
  );
  assert.equal(
    await parseWhen('1 month 2 weeks ago', reference),
    new Date(2026, 10, 10, 15, 30).getTime(),
  );
  assert.equal(await parseWhen('December 2026', reference), new Date(2026, 11, 1).getTime());
});

test('parseWhen treats mon as a weekday, not a month unit', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 11, 24, 15, 30);
  const expected = await parseWhen('last monday', reference);
  assert.equal(await parseWhen('last mon', reference), expected);
  assert.equal(await parseWhen('past mon', reference), expected);
  await assert.rejects(parseWhen('3 mon', reference), /Invalid date/);
});

test('parseWhen weekday names and abbreviations agree for every day of a month', async (t) => {
  fixedTZ(t);
  const weekdays = [
    ['sunday', ['sun', 'sun.']],
    ['monday', ['mon', 'mon.']],
    ['tuesday', ['tue', 'tue.']],
    ['wednesday', ['wed', 'wed.']],
    ['thursday', ['thu', 'thu.', 'thur', 'thur.', 'thurs', 'thurs.']],
    ['friday', ['fri', 'fri.']],
    ['saturday', ['sat', 'sat.']],
  ] as const;
  for (let day = 1; day <= 31; day++) {
    const reference = new Date(2026, 11, day, 15, 30);
    for (const [fullName, abbreviations] of weekdays) {
      const expected = await parseWhen(fullName, reference);
      const expectedLast = await parseWhen(`last ${fullName}`, reference);
      for (const name of [fullName, ...abbreviations]) {
        assert.equal(await parseWhen(name, reference), expected, `${name} on ${reference}`);
        assert.equal(
          await parseWhen(`last ${name}`, reference),
          expectedLast,
          `last ${name} on ${reference}`,
        );
      }
    }
  }
});

test('parseWhen rejects non-ISO numeric dates but keeps times and month names', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 11, 25, 23, 30);
  for (const text of ['12/20', '12/2026', '2026 12 20', '2026-12-20-12-20'])
    await assert.rejects(parseWhen(text, reference), /Invalid date/, text);
  const cases = [
    ['5pm', new Date(2026, 11, 25, 17, 0).getTime()],
    ['14:05', new Date(2026, 11, 25, 14, 5).getTime()],
    ['24h', reference.getTime() - 24 * 3_600_000],
    ['1.5h', reference.getTime() - 90 * 60_000],
    ['dec 20', new Date(2026, 11, 20).getTime()],
    ['20 december', new Date(2026, 11, 20).getTime()],
    ['20 dec 2026', new Date(2026, 11, 20).getTime()],
  ] as const;
  for (const [text, expected] of cases)
    assert.equal(await parseWhen(text, reference), expected, text);
});

test('parseWhen falls back to ago for compound durations only when needed', async (t) => {
  fixedTZ(t);
  const reference = new Date(2026, 11, 24, 15, 30);
  assert.equal(await parseWhen('1h 30m', reference), reference.getTime() - 90 * 60_000);
  assert.equal(
    await parseWhen('1 month 3 days', reference),
    new Date(2026, 10, 21, 15, 30).getTime(),
  );
  await assert.rejects(parseWhen('3 mon', reference), /Invalid date/);
  await assert.rejects(parseWhen('lst friday', reference), /Invalid date/);
});
