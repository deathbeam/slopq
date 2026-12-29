import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { openStream, startGui } from '../../../../test/support/gui.ts';
import { holdRunnerLock, localHome, until } from '../../../../test/support/home.ts';
import { sessionDir, writeJsonAtomic } from '../../../cli/src/session.ts';

type RowUpdate = { id: string; state: string; prompt: string };

function rowsFrom(message: unknown): RowUpdate[] {
  const update = message as { type?: string; upsert?: RowUpdate[] };
  return update.type === 'sessions' ? (update.upsert ?? []) : [];
}

function writePrompt(h: ReturnType<typeof localHome>, id: string, text: string) {
  writeFileSync(
    h.path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() })}\n`,
  );
}

function replaceStatus(h: ReturnType<typeof localHome>, id: string, status: unknown) {
  const path = h.path(id, 'status.json');
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(status));
  renameSync(tmp, path);
}

async function connected(t: Parameters<typeof startGui>[0], h: ReturnType<typeof localHome>) {
  const gui = await startGui(t, h.env);
  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  await until(() => stream.messages.length >= 1);
  return stream;
}

async function hasRow(
  stream: Awaited<ReturnType<typeof connected>>,
  id: string,
  predicate: (row: RowUpdate) => boolean = () => true,
  timeout = 3500,
) {
  await until(
    () =>
      stream.messages.some((message) =>
        rowsFrom(message).some((row) => row.id === id && predicate(row)),
      ),
    timeout,
  );
}

test('idle session stream picks up a new session, first message and repeated state changes', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writePrompt(h, id, 'existing session');
  const stream = await connected(t, h);
  try {
    await until(() => stream.messages.length >= 1);
    const started = Date.now();
    const added = h.ok(['new', '--model', 'faux/faux-1']).trim();
    h.markUsed(added);
    writePrompt(h, added, 'new session');
    await hasRow(stream, added);
    assert.ok(Date.now() - started < 3500);

    writePrompt(h, id, 'changed first message');
    replaceStatus(h, id, { state: 'idle' });
    await hasRow(stream, id, (row) => row.prompt === 'changed first message');

    for (const state of ['error', 'idle', 'error']) {
      replaceStatus(h, id, state === 'error' ? { state, message: 'failed' } : { state });
      await hasRow(stream, id, (row) => row.state === state);
    }
  } finally {
    stream.close();
  }
});

test('a new message in inbox/ changes the sidebar state of an idle session', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writePrompt(h, id, 'existing session');
  const stream = await connected(t, h);
  try {
    writeJsonAtomic(sessionDir(id), join('inbox', 'queued'), { text: 'queued' });
    await hasRow(stream, id, (row) => row.state === 'pending');
    rmSync(h.path(id, 'inbox/queued'));
    await hasRow(stream, id, (row) => row.state === 'idle');
  } finally {
    stream.close();
  }
});

test('a killed runner flips to killed even though releasing its lock changes no file', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writePrompt(h, id, 'existing session');
  const stream = await connected(t, h);
  try {
    const release = holdRunnerLock(t, h.path(id, 'lock'));
    replaceStatus(h, id, { state: 'running', runId: 'held', pid: process.pid });
    await hasRow(stream, id, (row) => row.state === 'running');
    const started = Date.now();
    release();
    await hasRow(stream, id, (row) => row.state === 'killed', 4000);
    assert.ok(Date.now() - started < 4000);
  } finally {
    stream.close();
  }
});

test('idle refreshes skip slopq.ls while nothing changed', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const other = h.ok(['new', '--model', 'faux/faux-1']).trim();
  for (const session of [id, other]) {
    h.markUsed(session);
    writePrompt(h, session, 'existing session');
  }
  const log = `${h.env.HOME}/ls-status-reads`;
  h.env.LS_STATUS_READS = log;
  h.preload(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const readFileSync = fs.readFileSync;
    fs.readFileSync = function (path, ...args) {
      if (typeof path === 'string' && path.endsWith('/status.json'))
        fs.appendFileSync(process.env.LS_STATUS_READS, 'x');
      return readFileSync.call(this, path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const stream = await connected(t, h);
  try {
    const before = readFileSync(log, 'utf8').length;
    await new Promise((resolve) => setTimeout(resolve, 4500));
    assert.equal(readFileSync(log, 'utf8').length, before);

    replaceStatus(h, id, { state: 'error', message: 'failed' });
    await hasRow(stream, id, (row) => row.state === 'error');
    assert.ok(readFileSync(log, 'utf8').length > before);
  } finally {
    stream.close();
  }
});
