import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { slopq } from '@slopq/cli';

import { createSession, type Session } from '../../../../packages/cli/src/session.ts';
import { request, startGui } from '../../../../test/support/gui.ts';
import { localHome } from '../../../../test/support/home.ts';

function user(text: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: 1,
    ...extra,
  });
}

function answer(text: string) {
  return JSON.stringify({
    role: 'assistant',
    content: [{ type: 'text', text }],
    timestamp: 1,
    stopReason: 'stop',
  });
}

async function save(
  h: ReturnType<typeof localHome>,
  {
    cwd = h.env.HOME,
    lines,
    activity = Date.now(),
    parent,
  }: { cwd?: string; lines: string[]; activity?: number; parent?: Session },
) {
  const session = await createSession({ cwd, model: 'faux/faux-1' }, parent);
  writeFileSync(h.path(session.id, 'messages.jsonl'), `${lines.join('\n')}\n`);
  writeFileSync(
    h.path(session.id, 'events.jsonl'),
    `${JSON.stringify({ seq: 1, time: activity, type: 'text_start', id: 'used:0' })}\n`,
  );
  const time = activity / 1000;
  utimesSync(h.path(session.id, 'status.json'), time, time);
  utimesSync(h.path(session.id, 'events.jsonl'), time, time);
  return session;
}

test('GET /api/search returns the same ranked sessions as slopq.search', async (t) => {
  const h = localHome(t);
  const folder = join(h.env.HOME, 'zebra-project');
  mkdirSync(folder);
  const now = Date.now();
  const folderSession = await save(h, {
    cwd: folder,
    lines: [user('unrelated')],
    activity: now - 5000,
  });
  const titleSession = await save(h, {
    lines: [user('ZEBRA title')],
    activity: now - 4000,
  });
  const userOld = await save(h, {
    lines: [user('start'), user('zebra older')],
    activity: now - 3000,
  });
  const userNew = await save(h, {
    lines: [user('start'), user('zebra newer')],
    activity: now - 2000,
  });
  const answerSession = await save(h, {
    lines: [user('start'), answer('zebra answer')],
    activity: now - 1000,
  });
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const worker = await save(h, {
    parent,
    lines: [
      user('start'),
      user('zebra worker report', { sender: { id: parent.id, reason: 'stop' } }),
    ],
    activity: now,
  });
  const gui = await startGui(t, h.env);
  const expected = await slopq.search('zebra');
  assert.deepEqual(
    expected.slice(0, 4).map(({ id }) => id),
    [titleSession.id, folderSession.id, userNew.id, userOld.id],
  );
  assert.deepEqual(
    new Set(expected.slice(4).map(({ id }) => id)),
    new Set([answerSession.id, worker.id]),
  );
  const response = await request(gui.port, '/api/search?q=zebra', {
    headers: { 'x-slopq-token': gui.token },
  });
  assert.equal(response.status, 200);
  assert.ok((response.headers['content-type'] ?? '').startsWith('application/json'));
  const results = JSON.parse(response.body) as {
    id: string;
    match: string;
    excerpt: string;
    prompt: string;
    state: string;
    activity: number;
  }[];
  assert.deepEqual(
    results.map(({ id, match, excerpt }) => ({ id, match, excerpt })),
    expected.map(({ id, match, excerpt }) => ({ id, match, excerpt })),
  );
  assert.equal(results.find(({ id }) => id === worker.id)?.prompt, 'start');
  assert.equal(results.find(({ id }) => id === folderSession.id)?.match, 'folder');
});

test('GET /api/search returns killed state for search result markers', async (t) => {
  const h = localHome(t);
  const killed = await save(h, { lines: [user('marker killed')] });
  writeFileSync(
    h.path(killed.id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  const gui = await startGui(t, h.env);
  const response = await request(gui.port, '/api/search?q=marker', {
    headers: { 'x-slopq-token': gui.token },
  });
  assert.equal(response.status, 200);
  const results = JSON.parse(response.body) as { id: string; state: string }[];
  assert.deepEqual(
    results.map(({ id, state }) => ({ id, state })),
    [{ id: killed.id, state: 'killed' }],
  );
});

test('GET /api/search requires the page token and validates q', async (t) => {
  const h = localHome(t);
  const gui = await startGui(t, h.env);
  assert.equal((await request(gui.port, '/api/search?q=needle')).status, 401);
  assert.equal(
    (await request(gui.port, '/api/search?q=needle', { headers: { 'x-slopq-token': 'wrong' } }))
      .status,
    401,
  );
  assert.equal(
    (
      await request(gui.port, '/api/search?q=needle', {
        headers: { host: 'evil.example', 'x-slopq-token': gui.token },
      })
    ).status,
    403,
  );
  const headers = { 'x-slopq-token': gui.token };
  assert.equal((await request(gui.port, '/api/search', { headers })).status, 400);
  assert.equal((await request(gui.port, '/api/search?q=%20%20', { headers })).status, 400);
  const long = 'a'.repeat(1001);
  const tooLong = await request(gui.port, `/api/search?q=${long}`, { headers });
  assert.equal(tooLong.status, 400);
  const error = JSON.parse(tooLong.body) as { error: string };
  assert.match(error.error, /Search text is too long/);
  assert.ok(!error.error.includes(long));
});

test('GET /api/search stops when the request closes and stays usable', async (t) => {
  const h = localHome(t);
  const bulk = `needle ${'x'.repeat(300_000)}`;
  for (let index = 0; index < 20; index++) {
    await save(h, { lines: [user(`${index} ${bulk}`)] });
  }
  const found = await save(h, { lines: [user('marker session')] });
  const gui = await startGui(t, h.env);
  await new Promise<void>((resolve) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: gui.port,
        path: '/api/search?q=needle',
        method: 'GET',
        headers: { host: `127.0.0.1:${gui.port}`, 'x-slopq-token': gui.token },
        setHost: false,
        agent: false,
      },
      (res) => {
        res.resume();
        resolve();
      },
    );
    req.on('error', () => resolve());
    req.end();
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 10);
  });
  await sleep(50);
  const response = await request(gui.port, '/api/search?q=marker', {
    headers: { 'x-slopq-token': gui.token },
  });
  assert.equal(response.status, 200);
  const results = JSON.parse(response.body) as { id: string }[];
  assert.deepEqual(
    results.map(({ id }) => id),
    [found.id],
  );
});
