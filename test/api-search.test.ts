import assert from 'node:assert/strict';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';

import { createSession } from '../packages/cli/src/session.ts';
import { bin, localHome, scriptSync } from './support/home.ts';

type Home = ReturnType<typeof localHome>;

async function save(
  h: Home,
  {
    cwd = h.env.HOME,
    lines,
    activity,
  }: {
    cwd?: string;
    lines: string[];
    activity: number;
  },
) {
  const session = await createSession({ cwd, model: 'faux/faux-1' });
  writeFileSync(
    h.path(session.id, 'messages.jsonl'),
    lines.join('\n') + (lines.length ? '\n' : ''),
  );
  writeFileSync(
    h.path(session.id, 'events.jsonl'),
    `${JSON.stringify({ seq: 1, time: activity, type: 'text_start', id: 'used:0' })}\n`,
  );
  const time = activity / 1000;
  utimesSync(h.path(session.id, 'status.json'), time, time);
  utimesSync(h.path(session.id, 'events.jsonl'), time, time);
  return session.id;
}

function user(text: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: 1,
    ...extra,
  });
}

function answer(blocks: unknown[]) {
  return JSON.stringify({ role: 'assistant', content: blocks, timestamp: 1, stopReason: 'stop' });
}

test('search ranks folder and title, user messages, then answers and senders', async (t) => {
  const h = localHome(t);
  const folder = join(h.env.HOME, 'Needle-project');
  mkdirSync(folder);
  const folderId = await save(h, {
    cwd: folder,
    lines: [user('unrelated')],
    activity: 1000,
  });
  const titleId = await save(h, {
    lines: [user('NEEDLE in title')],
    activity: 2000,
  });
  const userOld = await save(h, {
    lines: [user('start'), user('needle older')],
    activity: 3000,
  });
  const userNew = await save(h, {
    lines: [user('start'), user('\x1b[31mNEEDLE\x1b[0m newer\nline')],
    activity: 4000,
  });
  const sent = await save(h, {
    lines: [
      user('start'),
      user('needle from worker', { sender: { id: 'parent', reason: 'stop' } }),
    ],
    activity: 5000,
  });
  const answerNew = await save(h, {
    lines: [
      user('start'),
      answer([
        { type: 'thinking', thinking: 'needle in thinking' },
        { type: 'toolCall', id: '1', name: 'search', arguments: { text: 'needle' } },
        { type: 'text', text: 'needle in answer' },
      ]),
    ],
    activity: 7000,
  });
  const ignored = await save(h, {
    lines: [
      user('start'),
      answer([
        { type: 'thinking', thinking: 'needle only in thinking' },
        { type: 'toolCall', id: '1', name: 'search', arguments: { text: 'needle' } },
        { type: 'text', text: 'unrelated' },
      ]),
      JSON.stringify({
        role: 'toolResult',
        toolCallId: '1',
        toolName: 'search',
        content: [{ type: 'text', text: 'needle only in tool result' }],
        isError: false,
        timestamp: 1,
      }),
    ],
    activity: 9000,
  });

  const results = await slopq.search('needle');
  assert.deepEqual(
    results.map(({ id, match }) => [id, match]),
    [
      [titleId, 'title'],
      [folderId, 'folder'],
      [userNew, 'user'],
      [userOld, 'user'],
      [answerNew, 'answer'],
      [sent, 'answer'],
    ],
  );
  assert.ok(results.every(({ id }) => id !== ignored));
  assert.deepEqual(
    (await slopq.search('needle', { cwd: folder })).map(({ id }) => id),
    [folderId],
  );
  assert.match(h.fail(['search', 'needle', '--active']), /unknown option '--active'/);
  assert.match(results[0].excerpt, /^NEEDLE in title$/);
  assert.match(results[1].excerpt, /Needle-project/);
  assert.match(results[2].excerpt, /NEEDLE newer line/);
  assert.ok(!results[2].excerpt.includes('\x1b'));

  const output = h.ok(['search', 'NEEDLE']);
  const rows = output
    .trimEnd()
    .split('\n')
    .map((line) => line.split('\t'));
  assert.deepEqual(
    rows.map((row) => row[0]),
    results.map(({ id }) => id),
  );
  assert.ok(rows.every((row) => row.length === 7));
  for (const row of rows) assert.ok(!row[6].includes('\x1b'));
  assert.equal(h.ok(['search', 'absent']), '');
  assert.deepEqual(await slopq.search('absent'), []);

  const tty = scriptSync(
    `exec "$NODE" "$BIN" search needle`,
    { ...h.env, NODE: process.execPath, BIN: bin },
    h.env.HOME,
  );
  assert.equal(tty.status, 0, tty.stderr);
  assert.match(tty.stdout, /id .*agent.*state.*age.*cwd.*prompt.*excerpt/);
});

test('search filters killed sessions by state for API and CLI', async (t) => {
  const h = localHome(t);
  const killed = await save(h, { lines: [user('needle killed')], activity: 1000 });
  writeFileSync(
    h.path(killed, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  const healthy = await save(h, { lines: [user('needle healthy')], activity: 2000 });
  assert.deepEqual(
    (await slopq.search('needle', { state: ['killed'] })).map(({ id }) => id),
    [killed],
  );
  assert.deepEqual(
    (await slopq.search('needle', { state: ['error'] })).map(({ id }) => id),
    [],
  );
  assert.deepEqual(
    h
      .ok(['search', 'needle', '--state', 'killed'])
      .trim()
      .split('\n')
      .map((line) => line.split('\t')[0]),
    [killed],
  );
  assert.equal(h.ok(['search', 'needle', '--state', 'error']), '');
  assert.ok(h.ok(['search', 'needle']).includes(healthy));
  assert.match(h.fail(['search', 'needle', '--state', 'bogus']), /killed/);
});

test('search finds JSON-escaped text and skips broken, deleted and missing files', async (t) => {
  const h = localHome(t);
  const quoted = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const escaped = JSON.stringify({
    role: 'user',
    content: [{ type: 'text', text: 'The "needle" and alpha\nneedle and café' }],
    timestamp: 1,
  });
  const nonAscii = JSON.stringify({
    role: 'user',
    content: [{ type: 'text', text: 'CAFÉ escaped' }],
    timestamp: 1,
  });
  writeFileSync(
    h.path(quoted.id, 'messages.jsonl'),
    `${user('start')}\nbroken needle line\n${escaped}\n${nonAscii}\n{"role":"user","content":[null],"text":"needle broken-content-only"}\n`,
  );
  writeFileSync(
    h.path(quoted.id, 'events.jsonl'),
    `${JSON.stringify({ seq: 1, type: 'text_start', id: 'used:0' })}\n`,
  );
  const deleted = await save(h, { lines: [user('needle gone')], activity: 1000 });
  rmSync(h.path(deleted), { recursive: true, force: true });
  const missing = await save(h, { lines: [user('needle missing')], activity: 2000 });
  rmSync(h.path(missing, 'messages.jsonl'));
  assert.deepEqual(
    (await slopq.search('"needle"')).map(({ id }) => id),
    [quoted.id],
  );
  assert.deepEqual(
    (await slopq.search('alpha\nneedle')).map(({ id }) => id),
    [quoted.id],
  );
  assert.deepEqual(
    (await slopq.search('café')).map(({ id }) => id),
    [quoted.id],
  );
  assert.equal(h.ok(['search', 'needle missing']), '');
  assert.deepEqual(await slopq.search('broken-content-only'), []);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(slopq.search('needle', { signal: controller.signal }));
  assert.match(h.fail(['search', '   ']), /Expected search text/);
});

function hasLoneSurrogate(text: string) {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

test('search ignores matches that appear only in thinking, tool calls or tool results', async (t) => {
  const h = localHome(t);
  await save(h, {
    lines: [
      user('start'),
      answer([
        { type: 'thinking', thinking: 'only-thinking' },
        { type: 'toolCall', id: '1', name: 'sample', arguments: { text: 'only-toolcall' } },
      ]),
      JSON.stringify({
        role: 'toolResult',
        toolCallId: '1',
        toolName: 'sample',
        content: [{ type: 'text', text: 'only-toolresult' }],
        isError: false,
        timestamp: 1,
      }),
    ],
    activity: 1000,
  });
  for (const term of ['only-thinking', 'only-toolcall', 'only-toolresult'])
    assert.deepEqual(await slopq.search(term), []);
});

test('search excerpts keep matches after lower-case expansion and whole emoji', async (t) => {
  const h = localHome(t);
  const expanded = await save(h, {
    lines: [user('start'), user(`${'İ'.repeat(60)} ${'x'.repeat(20)} needle ${'y'.repeat(100)}`)],
    activity: 1000,
  });
  const emoji = await save(h, {
    lines: [user('start'), user(`a${'😀'.repeat(100)} needle ${'😀'.repeat(100)}`)],
    activity: 2000,
  });
  assert.deepEqual(
    (await slopq.search('needle')).map(({ id, match }) => [id, match]),
    [
      [emoji, 'user'],
      [expanded, 'user'],
    ],
  );
  for (const result of await slopq.search('needle')) {
    assert.ok(result.excerpt.includes('needle') || result.excerpt.includes('NEEDLE'));
    assert.equal(hasLoneSurrogate(result.excerpt), false);
  }
});

test('search excerpts start about twelve characters before the match', async (t) => {
  const h = localHome(t);
  const id = await save(h, {
    lines: [user(`${'word '.repeat(30)}needle ${'tail '.repeat(30)}`)],
    activity: 1000,
  });
  const [result] = await slopq.search('needle');
  assert.equal(result.id, id);
  assert.ok(result.excerpt.startsWith('…'));
  assert.ok(result.excerpt.indexOf('needle') <= 24);
  assert.ok(result.excerpt.length < 120);
});

test('search reads long image lines and ignores matches in image data', async (t) => {
  const h = localHome(t);
  const image = await save(h, {
    lines: [
      user('start'),
      JSON.stringify({
        role: 'user',
        content: [
          { type: 'text', text: 'image needle' },
          { type: 'image', data: 'A'.repeat(200_000), mimeType: 'image/png' },
        ],
        timestamp: 1,
      }),
    ],
    activity: 1000,
  });
  const results = await slopq.search('needle');
  assert.deepEqual(
    results.map(({ id }) => id),
    [image],
  );
  assert.match(results[0].excerpt, /image needle/);
  assert.deepEqual(await slopq.search('A'.repeat(100)), []);
});

test('search keeps Unicode case folding in the raw-line filter', async (t) => {
  const h = localHome(t);
  const id = await save(h, { lines: [user('s ẞ')], activity: 1000 });
  for (const query of ['ſ', 'ß'])
    assert.deepEqual(
      (await slopq.search(query)).map(({ id: found }) => found),
      [id],
    );
});

test('search rejects overlong queries without repeating them', async (t) => {
  const h = localHome(t);
  const query = 'a'.repeat(1001);
  await assert.rejects(slopq.search(query), (error: Error) => {
    assert.match(error.message, /Search text is too long/);
    assert.ok(!error.message.includes(query));
    return true;
  });
  const stderr = h.fail(['search', query]);
  assert.match(stderr, /^slopq: Search text is too long/);
  assert.match(stderr, /1000/);
  assert.ok(!stderr.includes(query));
  assert.deepEqual(await slopq.search('a'.repeat(1000)), []);
});
