import assert from 'node:assert/strict';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { slopq } from '@slopq/cli';
import { blockId, userItemId } from '@slopq/cli/transcript';

import { createSession } from '../packages/cli/src/session.ts';
import { bin, localHome, scriptSync } from './support/home.ts';

type Home = ReturnType<typeof localHome>;

async function save(
  h: Home,
  {
    cwd = h.env.HOME,
    lines,
    activity,
    title,
  }: {
    cwd?: string;
    lines: string[];
    activity: number;
    title?: string;
  },
) {
  const session = await createSession({
    cwd,
    model: 'faux/faux-1',
    ...(title === undefined ? {} : { title }),
  });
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

function searchTty(h: Home, query: string) {
  const quoted = `'${query.replaceAll("'", "'\\''")}'`;
  const tty = scriptSync(
    `exec "$NODE" "$BIN" search ${quoted}`,
    { ...h.env, NODE: process.execPath, BIN: bin },
    h.env.HOME,
  );
  assert.equal(tty.status, 0, tty.stderr || tty.stdout);
  return tty.stdout.replace(/\r/g, '').trimEnd();
}

function blockFor(output: string, id: string) {
  const block = output.split('\n\n').find((part) => part.startsWith(`${id}  `));
  assert.ok(block, `missing block for ${id}`);
  return block;
}

test('search ranks and renders grouped matches in terminals', async (t) => {
  const h = localHome(t);
  const now = Date.now();
  const parentId = '11111111-1111-4111-8111-111111111111';
  const workerId = '80e936f6-0c9c-481a-a429-1e82b63812bc';
  const folder = join(h.env.HOME, 'needle-project');
  mkdirSync(folder);
  const folderId = await save(h, {
    cwd: folder,
    lines: [user('unrelated')],
    activity: now - 10000,
  });
  const folderWithMessage = join(h.env.HOME, 'needle-folder-with-message');
  mkdirSync(folderWithMessage);
  const folderMessageId = await save(h, {
    cwd: folderWithMessage,
    lines: [user('start'), user('needle message in folder')],
    activity: now - 9000,
  });
  const titleOnly = await save(h, {
    title: 'needle title only',
    lines: [user('unrelated')],
    activity: now - 8000,
  });
  writeFileSync(
    h.path(titleOnly, 'status.json'),
    JSON.stringify({ state: 'error', message: 'failed' }),
  );
  const titleAndMessage = await save(h, {
    title: 'needle title and message',
    lines: [user('start'), user('needle message under title')],
    activity: now - 7000,
  });
  const userSession = await save(h, {
    lines: [user('start'), user('\x1b[31mneedle\x1b[0m user match\nnext')],
    activity: now - 6000,
  });
  const assistantSession = await save(h, {
    lines: [user('start'), answer([{ type: 'text', text: 'needle assistant match' }])],
    activity: now - 5000,
  });
  const parentSession = await save(h, {
    lines: [user('start'), user('needle parent match', { sender: { id: parentId } })],
    activity: now - 4000,
  });
  const workerSession = await save(h, {
    lines: [
      user('start'),
      user('needle worker match', { sender: { id: workerId, reason: 'stop' } }),
    ],
    activity: now - 3000,
  });
  const many = await save(h, {
    lines: [
      user('start'),
      user('needle one'),
      answer([{ type: 'text', text: 'needle answer old' }]),
      user('needle two'),
      user('needle three'),
      user('needle four'),
      answer([{ type: 'text', text: 'needle answer new' }]),
    ],
    activity: now - 2000,
  });
  await save(h, {
    lines: [
      user('start'),
      user('priority user'),
      answer([{ type: 'text', text: 'priority answer old' }]),
      answer([{ type: 'text', text: 'priority answer new' }]),
    ],
    activity: now - 1000,
  });
  const longFolder = join(h.env.HOME, `project-${'x'.repeat(45)}`);
  mkdirSync(longFolder);
  const longId = await save(h, {
    cwd: longFolder,
    lines: [
      user(`${'😀'.repeat(30)} 中${'文'.repeat(40)} long first prompt`),
      user(`${'word '.repeat(20)}needle ${'tail '.repeat(30)}`),
    ],
    activity: now,
  });

  const results = await slopq.search('needle');
  const byId = new Map(results.map((result) => [result.id, result]));
  assert.equal(byId.get(folderId)?.match, 'folder');
  assert.deepEqual(byId.get(folderId)?.matches, []);
  assert.equal(byId.get(folderId)?.total, 0);
  assert.match(byId.get(folderId)?.excerpt ?? '', /needle-project/);
  assert.equal(byId.get(folderMessageId)?.match, 'folder');
  assert.equal(byId.get(folderMessageId)?.total, 1);
  assert.equal(byId.get(folderMessageId)?.matches[0].excerpt, 'needle message in folder');
  assert.match(byId.get(folderMessageId)?.excerpt ?? '', /needle-folder-with-message/);
  assert.equal(byId.get(titleOnly)?.match, 'title');
  assert.equal(byId.get(titleOnly)?.excerpt, 'needle title only');
  assert.deepEqual(byId.get(titleOnly)?.matches, []);
  assert.equal(byId.get(titleOnly)?.total, 0);
  assert.equal(byId.get(titleAndMessage)?.match, 'title');
  assert.equal(byId.get(titleAndMessage)?.excerpt, 'needle title and message');
  assert.equal(byId.get(titleAndMessage)?.total, 1);
  assert.equal(byId.get(titleAndMessage)?.matches[0].excerpt, 'needle message under title');
  assert.equal(byId.get(userSession)?.match, 'user');
  assert.equal(byId.get(userSession)?.total, 1);
  assert.deepEqual(byId.get(userSession)?.matches, [
    { role: 'user', excerpt: 'needle user match next' },
  ]);
  assert.ok(!byId.get(userSession)?.excerpt.includes('\x1b'));
  assert.equal(byId.get(assistantSession)?.match, 'answer');
  assert.equal(byId.get(assistantSession)?.total, 1);
  assert.deepEqual(byId.get(assistantSession)?.matches, [
    { role: 'assistant', excerpt: 'needle assistant match' },
  ]);
  assert.equal(byId.get(parentSession)?.match, 'answer');
  assert.equal(byId.get(parentSession)?.total, 1);
  assert.deepEqual(byId.get(parentSession)?.matches, [
    { role: 'user', sender: { id: parentId }, excerpt: 'needle parent match' },
  ]);
  assert.equal(byId.get(workerSession)?.match, 'answer');
  assert.equal(byId.get(workerSession)?.total, 1);
  assert.deepEqual(byId.get(workerSession)?.matches, [
    {
      role: 'user',
      sender: { id: workerId, reason: 'stop' },
      excerpt: 'needle worker match',
    },
  ]);
  assert.equal(byId.get(many)?.match, 'user');
  assert.equal(byId.get(many)?.excerpt, 'needle four');
  assert.equal(byId.get(many)?.total, 6);
  assert.deepEqual(
    byId.get(many)?.matches.map((match) => match.excerpt),
    ['needle four', 'needle three', 'needle two'],
  );
  assert.equal(byId.get(longId)?.match, 'user');
  assert.ok(byId.get(longId)?.excerpt.includes('needle'));
  assert.equal(hasLoneSurrogate(byId.get(longId)?.excerpt ?? ''), false);
  const rank = { folder: 0, title: 0, user: 1, answer: 2 };
  for (let index = 1; index < results.length; index++)
    assert.ok(rank[results[index - 1].match] <= rank[results[index].match]);
  for (const kind of ['user', 'answer'] as const) {
    const group = results.filter((result) => result.match === kind);
    for (let index = 1; index < group.length; index++)
      assert.ok(group[index - 1].activity >= group[index].activity);
  }

  assert.deepEqual(
    (await slopq.search('needle', { cwd: folder })).map(({ id }) => id),
    [folderId],
  );
  assert.match(h.fail(['search', 'needle', '--active']), /unknown option '--active'/);

  const rows = h
    .ok(['search', 'needle'])
    .trimEnd()
    .split('\n')
    .map((line) => line.split('\t'));
  assert.deepEqual(
    rows.map((row) => row[0]),
    results.map(({ id }) => id),
  );
  assert.ok(rows.every((row) => row.length === 7));
  for (const row of rows) assert.ok(!row[6].includes('\x1b'));
  const jsonRows = h
    .ok(['search', 'needle', '--json'])
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(jsonRows, JSON.parse(JSON.stringify(results)));
  assert.equal(h.ok(['search', 'absent']), '');
  assert.deepEqual(await slopq.search('absent'), []);

  const [priority] = await slopq.search('priority');
  assert.equal(priority.excerpt, 'priority user');
  assert.equal(priority.total, 3);
  assert.deepEqual(
    priority.matches.map(({ role, excerpt }) => [role, excerpt]),
    [
      ['user', 'priority user'],
      ['assistant', 'priority answer new'],
      ['assistant', 'priority answer old'],
    ],
  );

  const tty = searchTty(h, 'needle');
  assert.ok(!tty.includes('\t'));
  assert.ok(!tty.includes('  idle  '));
  assert.equal(hasLoneSurrogate(tty), false);
  const folderBlock = blockFor(tty, folderId);
  assert.match(
    folderBlock,
    new RegExp(`^${folderId}  default  \\d+[smhd]  ~/needle-project$`, 'm'),
  );
  assert.match(folderBlock, /^  \[folder\]  .*needle-project$/m);
  const folderMessageBlock = blockFor(tty, folderMessageId);
  assert.match(folderMessageBlock, /^  \[user\]  needle message in folder$/m);
  assert.doesNotMatch(folderMessageBlock, /\[folder\]/);
  const titleOnlyBlock = blockFor(tty, titleOnly);
  assert.match(titleOnlyBlock, new RegExp(`^${titleOnly}  default  error  \\d+[smhd]  `, 'm'));
  assert.match(titleOnlyBlock, /^needle title only$/m);
  assert.match(titleOnlyBlock, /^  \[title\]  needle title only$/m);
  const titleAndMessageBlock = blockFor(tty, titleAndMessage);
  assert.match(titleAndMessageBlock, /^needle title and message$/m);
  assert.match(titleAndMessageBlock, /^  \[user\]  needle message under title$/m);
  assert.doesNotMatch(titleAndMessageBlock, /\[title\]/);
  assert.match(blockFor(tty, userSession), /^  \[user\]  needle user match next$/m);
  assert.match(blockFor(tty, assistantSession), /^  \[assistant\]  needle assistant match$/m);
  assert.match(blockFor(tty, parentSession), /^  \[parent\]  needle parent match$/m);
  assert.match(blockFor(tty, workerSession), /^  \[worker 80e936f6 stop\]  needle worker match$/m);
  const manyBlock = blockFor(tty, many);
  assert.match(manyBlock, /^  \[user\]  needle four$/m);
  assert.match(manyBlock, /^  \[user\]  needle three$/m);
  assert.match(manyBlock, /^  \[user\]  needle two$/m);
  assert.match(manyBlock, /^  \+3 more$/m);
  assert.doesNotMatch(manyBlock, /needle one|answer old|answer new/);
  const longBlock = blockFor(tty, longId);
  assert.ok(longBlock.split('\n')[1].endsWith('…'));
  const longRow = longBlock.split('\n').find((line) => line.startsWith('  [user]  '));
  assert.ok(longRow);
  const longExcerpt = longRow.slice('  [user]  '.length);
  assert.equal(longExcerpt.length, 80);
  assert.ok(longExcerpt.endsWith('…'));
  assert.ok(longExcerpt.includes('needle'));
});

test('search treats regex characters literally', async (t) => {
  const h = localHome(t);
  const literal = await save(h, {
    lines: [user('start'), user('literal [a.b](c) text')],
    activity: 1000,
  });
  await save(h, {
    lines: [user('start'), user('literal axb text')],
    activity: 2000,
  });
  assert.deepEqual(
    (await slopq.search('[a.b](c)')).map(({ id }) => id),
    [literal],
  );
  assert.deepEqual(
    (await slopq.search('a.b')).map(({ id }) => id),
    [literal],
  );
  assert.match(h.ok(['search', '[a.b](c)']), new RegExp(`^${literal}\t`, 'm'));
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

test('search message matches carry stable transcript item ids when saved logs have them', async (t) => {
  const h = localHome(t);
  const withUser = await save(h, {
    lines: [user('needle user', { requestId: 'request-1' })],
    activity: 1000,
  });
  const withAnswer = await save(h, {
    lines: [
      user('start', { requestId: 'request-0' }),
      JSON.stringify({
        role: 'assistant',
        id: 'message-1',
        content: [
          { type: 'thinking', thinking: 'ignored needle thought' },
          { type: 'text', text: 'first block' },
          { type: 'text', text: 'needle second block' },
        ],
        timestamp: 1,
        stopReason: 'stop',
      }),
    ],
    activity: 2000,
  });
  const oldUser = await save(h, { lines: [user('needle old user')], activity: 3000 });
  const oldAnswer = await save(h, {
    lines: [
      JSON.stringify({
        role: 'assistant',
        content: [{ type: 'text', text: 'needle old answer' }],
        timestamp: 1,
        stopReason: 'stop',
      }),
    ],
    activity: 4000,
  });

  const results = await slopq.search('needle');
  const byId = new Map(results.map((result) => [result.id, result]));
  assert.equal(byId.get(withUser)?.matches[0]?.itemId, userItemId('request-1'));
  assert.equal(byId.get(withAnswer)?.matches[0]?.itemId, blockId('message-1', 2));
  assert.equal(byId.get(oldUser)?.matches[0]?.itemId, undefined);
  assert.equal('itemId' in (byId.get(oldUser)?.matches[0] ?? {}), false);
  assert.equal(byId.get(oldAnswer)?.matches[0]?.itemId, undefined);
});
