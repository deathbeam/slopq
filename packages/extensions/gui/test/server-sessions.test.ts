import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import type { SessionDetails, SessionListUpdate, SessionSummary, Slopq } from '@slopq/cli';

import { openStream, request, startGui, writePrompt } from '../../../../test/support/gui.ts';
import { holdRunnerLock, localHome, until, writeAgent } from '../../../../test/support/home.ts';
import { sessionDir, writeJsonAtomic } from '../../../cli/src/session.ts';
import { runGui } from '../src/server.ts';

type RowUpdate = {
  id: string;
  state: string;
  prompt: string;
  title?: string;
  agent?: string;
  model?: string;
};

function rowsFrom(message: unknown): RowUpdate[] {
  const update = message as { type?: string; upsert?: RowUpdate[] };
  return update.type === 'sessions' ? (update.upsert ?? []) : [];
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

test('session list is trimmed, shared and silent when unchanged', async (t) => {
  const h = localHome(t);
  h.fake();
  const pending = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const other = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(pending);
  const longPrompt = 'A very long prompt that must not be sent in full. '.repeat(20);
  writePrompt(h, pending, longPrompt);
  h.markUsed(other);
  writePrompt(h, other, 'other session');
  writeFileSync(h.path(pending, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const gui = await startGui(t, h.env);
  const one = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  const two = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    assert.equal(one.status, 200);
    assert.equal(two.status, 200);
    assert.ok((one.headers['content-type'] ?? '').startsWith('text/event-stream'));
    await until(() => one.messages.length >= 1 && two.messages.length >= 1);
    const first = one.messages[0] as {
      type: string;
      upsert: Record<string, unknown>[];
      remove: string[];
    };
    assert.equal(first.type, 'sessions');
    const row = first.upsert.find((entry) => entry.id === pending);
    assert.ok(row);
    assert.equal(row.state, 'pending');
    assert.equal(row.agent, 'default');
    assert.equal(row.cwd, h.env.HOME);
    assert.equal(typeof row.activity, 'number');
    assert.equal(typeof row.prompt, 'string');
    assert.ok((row.prompt as string).length <= 640);
    assert.ok((row.prompt as string).startsWith('A very long prompt'));
    assert.deepEqual(Object.keys(row).sort(), [
      'activity',
      'agent',
      'cwd',
      'id',
      'model',
      'prompt',
      'state',
    ]);
    assert.equal(row.model, 'faux/faux-1');
    assert.ok(first.upsert.some((entry) => entry.id === other));
    assert.deepEqual(first.remove, []);
    assert.equal(two.messages.length, 1);

    // Nothing changed, so the 2s active refresh sends no traffic.
    await sleep(2300);
    assert.equal(one.messages.length, 1);
    assert.equal(two.messages.length, 1);

    // Only the changed row is sent.
    writeFileSync(h.path(pending, 'inbox/second'), JSON.stringify({ text: 'second' }));
    await until(() => one.messages.length >= 2 && two.messages.length >= 2, 5000);
    const delta = one.messages[1] as {
      type: string;
      upsert: { id: string; activity: number }[];
      remove: string[];
    };
    assert.equal(delta.type, 'sessions');
    assert.deepEqual(
      delta.upsert.map((entry) => entry.id),
      [pending],
    );
    assert.deepEqual(delta.remove, []);
    assert.equal(two.messages.length, 2);
  } finally {
    one.close();
    two.close();
  }
});

test('session stream refreshes on reconnect after no clients are connected', async (t) => {
  const h = localHome(t);
  h.fake();
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(first);
  writePrompt(h, first, 'first session');
  const gui = await startGui(t, h.env);

  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  await until(() => stream.messages.length >= 1);
  stream.close();
  await sleep(100);

  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(second);
  writePrompt(h, second, 'second session');

  const replay = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await until(() => replay.messages.length >= 1);
    const snapshot = replay.messages[0] as { type: string; upsert: { id: string }[] };
    assert.ok(snapshot.upsert.some((entry) => entry.id === first));
    await until(() =>
      replay.messages.some((message) => rowsFrom(message).some((row) => row.id === second)),
    );
    const config = await request(gui.port, '/api/config', {
      headers: { 'x-slopq-token': gui.token },
    });
    assert.equal(config.status, 200);
  } finally {
    replay.close();
  }
});

test('session stream removes a session deleted while no client is connected', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const gui = await startGui(t, h.env);
  h.ok(['rm', id]);
  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await until(() =>
      stream.messages.some((message) => {
        const update = message as { type?: string; remove?: string[] };
        return update.type === 'sessions' && update.remove?.includes(id);
      }),
    );
  } finally {
    stream.close();
  }
});

test('idle session stream picks up a new session, first message and repeated state changes', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writePrompt(h, id, 'existing session');
  const stream = await connected(t, h);
  try {
    await until(() => stream.messages.length >= 1);
    const added = h.ok(['new', '--model', 'faux/faux-1']).trim();
    h.markUsed(added);
    writePrompt(h, added, 'new session');
    await hasRow(stream, added);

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
    release();
    await hasRow(stream, id, (row) => row.state === 'killed', 4000);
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
  const old = Date.now() / 1000 - 3;
  for (const session of [id, other]) utimesSync(h.path(session), old, old);
  const stream = await connected(t, h);
  try {
    // Startup, the listing before watching, and the first watch round each read both status files.
    await until(() => readFileSync(log, 'utf8').length >= 6);
    const before = readFileSync(log, 'utf8').length;
    await new Promise((resolve) => setTimeout(resolve, 4500));
    assert.equal(readFileSync(log, 'utf8').length, before, 'idle refresh must not call slopq.ls');

    replaceStatus(h, id, { state: 'error', message: 'failed' });
    await hasRow(stream, id, (row) => row.state === 'error');
    assert.ok(readFileSync(log, 'utf8').length > before);
  } finally {
    stream.close();
  }
});

test('a failed first list retries while a client is connected', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writePrompt(h, id, 'existing session');
  const gui = await startGui(t, h.env);
  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await until(() => stream.messages.length >= 1);
    const meta = readFileSync(h.path(id, 'meta.json'), 'utf8');
    writeFileSync(h.path(id, 'meta.json'), '{');
    await sleep(1200);
    writeFileSync(h.path(id, 'meta.json'), meta);
    h.ok(['set', id, '--title', 'After retry']);
    await hasRow(stream, id, (row) => row.title === 'After retry', 5000);
  } finally {
    stream.close();
  }
});

test('editing a session title reaches connected GUI clients through the session stream', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writePrompt(h, id, 'first prompt');
  const stream = await connected(t, h);
  try {
    await until(() => stream.messages.length >= 1);
    h.ok(['set', id, '--title', 'Readable name']);
    await hasRow(stream, id, (row) => row.title === 'Readable name', 5000);
    h.ok(['set', id, '--title', 'Second name']);
    await hasRow(stream, id, (row) => row.title === 'Second name', 5000);
  } finally {
    stream.close();
  }
});

test('editing a session model and agent reaches connected GUI clients', async (t) => {
  const h = localHome(t);
  h.fake();
  writeAgent(h.env.HOME, 'two', '---\ntools: []\n---\nTwo.');
  const id = h.ok(['new', '--model', 'faux/faux-1', '--title', 'Editable']).trim();
  h.markUsed(id);
  writePrompt(h, id, 'first prompt');
  const stream = await connected(t, h);
  try {
    await until(() => stream.messages.length >= 1);
    h.ok(['set', id, '--model', 'faux/faux-2:high']);
    await hasRow(stream, id, (row) => row.model === 'faux/faux-2:high', 5000);
    h.ok(['set', id, '--agent', 'two']);
    await hasRow(
      stream,
      id,
      (row) => row.agent === 'two' && row.model === 'faux/faux-2:high',
      5000,
    );
  } finally {
    stream.close();
  }
});

test('session stream sends a snapshot for one fresh unlisted session', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const gui = await startGui(t, h.env, [id]);
  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await until(() => stream.messages.length >= 1, 1500);
    const snapshot = stream.messages[0] as {
      type: string;
      upsert: RowUpdate[];
      remove: string[];
      full?: boolean;
    };
    assert.equal(snapshot.type, 'sessions');
    assert.equal(snapshot.full, true);
    assert.deepEqual(
      snapshot.upsert.map((row) => row.id),
      [id],
    );
    assert.equal(snapshot.upsert[0].state, 'idle');
    assert.deepEqual(snapshot.remove, []);
  } finally {
    stream.close();
  }
});

test('a second tab sees a session created through /api/new', async (t) => {
  const h = localHome(t);
  h.fake();
  writeAgent(h.env.HOME, 'fresh', '---\nname: fresh\nmodel: faux/faux-1\n---\nFresh.');
  const gui = await startGui(t, h.env);
  const one = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  const two = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await until(() => one.messages.length >= 1 && two.messages.length >= 1);
    const response = await request(gui.port, '/api/new', {
      method: 'POST',
      headers: {
        'x-slopq-token': gui.token,
        origin: gui.origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cwd: h.env.HOME, agent: 'fresh' }),
    });
    assert.equal(response.status, 200);
    const { id } = JSON.parse(response.body) as { id: string };
    await until(
      () => two.messages.some((message) => rowsFrom(message).some((row) => row.id === id)),
      2500,
    );
    await until(
      () => one.messages.some((message) => rowsFrom(message).some((row) => row.id === id)),
      2500,
    );
    const row = two.messages.flatMap(rowsFrom).find((entry) => entry.id === id);
    assert.equal(row?.state, 'idle');
    assert.equal(row?.agent, 'fresh');
  } finally {
    one.close();
    two.close();
  }
});

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agent: 'default',
    model: 'faux/faux-1',
    cwd: '/tmp',
    activity: 1,
    state: 'idle',
    prompt: '',
    ...overrides,
  };
}

function details(id: string, overrides: Partial<SessionDetails> = {}): SessionDetails {
  return {
    ...summary(id),
    systemPrompt: '',
    tools: [],
    ...overrides,
  } as SessionDetails;
}

async function startFakeGui(
  t: Parameters<typeof localHome>[0],
  h: ReturnType<typeof localHome>,
  initial: SessionSummary[],
  get: (id: string) => Promise<SessionDetails>,
  newIds: string[],
  initialId?: string,
) {
  const batches: SessionListUpdate[][] = [];
  const waiters: (() => void)[] = [];
  async function* ls(options: { watch?: boolean; signal?: AbortSignal } = {}) {
    if (!options.watch) {
      for (const row of initial) yield row;
      return;
    }
    for (const row of initial) yield row;
    while (!options.signal?.aborted) {
      if (batches.length === 0)
        await new Promise<void>((resolve) => {
          function wake() {
            options.signal?.removeEventListener('abort', onAbort);
            resolve();
          }
          function onAbort() {
            resolve();
          }
          options.signal?.addEventListener('abort', onAbort, { once: true });
          waiters.push(wake);
        });
      if (options.signal?.aborted) return;
      const batch = batches.shift();
      if (batch) for (const item of batch) yield item;
    }
  }
  let nextNew = 0;
  const client = {
    ls,
    get,
    new: async () => newIds[nextNew++]!,
  } as unknown as Slopq;
  const controller = new AbortController();
  let printed: ((url: string) => void) | undefined;
  const url = new Promise<string>((resolve) => {
    printed = resolve;
  });
  const done = runGui({
    slopq: client,
    registry: {} as never,
    cwd: h.env.HOME,
    initialId,
    signal: controller.signal,
    commands: [],
    print: (message) => printed?.(message),
    open: false,
  });
  const parsed = new URL(await url);
  t.after(async () => {
    controller.abort();
    await done;
  });
  return {
    port: Number(parsed.port),
    token: new URLSearchParams(parsed.hash.slice(1)).get('token') ?? '',
    origin: parsed.origin,
    push(...items: SessionListUpdate[]) {
      batches.push(items);
      for (const wake of waiters.splice(0)) wake();
    },
  };
}

function postRound(gui: Awaited<ReturnType<typeof startFakeGui>>, path: string, body: unknown) {
  return request(gui.port, path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slopq-token': gui.token,
      origin: gui.origin,
    },
    body: JSON.stringify(body),
  });
}

test('session stream keeps a session added while a round checks extras', async (t) => {
  const h = localHome(t);
  const baseId = randomUUID();
  const extraId = randomUUID();
  const newId = randomUUID();
  let blockExtra = false;
  let releaseExtra: (() => void) | undefined;
  let extraBlockedResolve: (() => void) | undefined;
  const extraBlocked = new Promise<void>((resolve) => {
    extraBlockedResolve = resolve;
  });
  let holdNewGet = true;
  let resolveNewGet: ((value: SessionDetails) => void) | undefined;
  let newGetStartedResolve: (() => void) | undefined;
  const newGetStarted = new Promise<void>((resolve) => {
    newGetStartedResolve = resolve;
  });
  const gui = await startFakeGui(
    t,
    h,
    [summary(baseId)],
    (id) => {
      if (id === extraId && blockExtra) {
        blockExtra = false;
        extraBlockedResolve?.();
        return new Promise<SessionDetails>((resolve) => {
          releaseExtra = () => resolve(details(id, { cwd: h.env.HOME }));
        });
      }
      if (id === newId && holdNewGet) {
        holdNewGet = false;
        newGetStartedResolve?.();
        return new Promise<SessionDetails>((resolve) => {
          resolveNewGet = resolve;
        });
      }
      return Promise.resolve(details(id, { cwd: h.env.HOME }));
    },
    [newId],
    extraId,
  );
  // startFakeGui resolves after startup addExtra finishes, so arm the block now.
  blockExtra = true;
  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await Promise.race([
      extraBlocked,
      sleep(2000).then(() => assert.fail('extra existence check did not start')),
    ]);
    const pending = postRound(gui, '/api/new', { cwd: h.env.HOME, agent: 'default' });
    await Promise.race([
      newGetStarted,
      sleep(2000).then(() => assert.fail('new addExtra get did not start')),
    ]);
    releaseExtra?.();
    resolveNewGet?.(details(newId, { cwd: h.env.HOME }));
    const created = await pending;
    assert.equal(created.status, 200);
    assert.equal((JSON.parse(created.body) as { id: string }).id, newId);
    await sleep(100);
    for (const message of stream.messages) {
      const update = message as { type?: string; remove?: string[] };
      assert.ok(!(update.type === 'sessions' && update.remove?.includes(newId)));
    }
    const snapshot = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
    try {
      await until(() => snapshot.messages.length >= 1);
      const first = snapshot.messages[0] as { upsert: { id: string }[] };
      assert.ok(first.upsert.some((row) => row.id === newId));
    } finally {
      snapshot.close();
    }
  } finally {
    releaseExtra?.();
    resolveNewGet?.(details(newId, { cwd: h.env.HOME }));
    stream.close();
  }
});

test('session stream keeps a real row delivered while addExtra awaits get', async (t) => {
  const h = localHome(t);
  const baseId = randomUUID();
  const newId = randomUUID();
  let holdGet = true;
  let resolveGet: ((value: SessionDetails) => void) | undefined;
  let getStartedResolve: (() => void) | undefined;
  const getStarted = new Promise<void>((resolve) => {
    getStartedResolve = resolve;
  });
  const gui = await startFakeGui(
    t,
    h,
    [summary(baseId)],
    (id) => {
      if (id === newId && holdGet) {
        holdGet = false;
        getStartedResolve?.();
        return new Promise<SessionDetails>((resolve) => {
          resolveGet = resolve;
        });
      }
      return Promise.resolve(details(id, { cwd: h.env.HOME }));
    },
    [newId],
  );
  const stream = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  try {
    await until(() => stream.messages.length >= 1);
    const pending = postRound(gui, '/api/new', { cwd: h.env.HOME, agent: 'default' });
    await Promise.race([
      getStarted,
      sleep(2000).then(() => assert.fail('addExtra did not start get')),
    ]);
    gui.push(
      summary(newId, {
        cwd: h.env.HOME,
        activity: 42,
        state: 'running',
        title: 'real title',
        prompt: 'real prompt',
        agent: 'real-agent',
      }),
    );
    await until(() =>
      stream.messages.some((message) =>
        rowsFrom(message).some((row) => row.id === newId && row.title === 'real title'),
      ),
    );
    resolveGet?.(details(newId, { cwd: h.env.HOME }));
    const response = await pending;
    assert.equal(response.status, 200);
    const body = JSON.parse(response.body) as { row?: RowUpdate };
    assert.equal(body.row?.state, 'running');
    assert.equal(body.row?.title, 'real title');
    assert.equal(body.row?.agent, 'real-agent');
    await sleep(50);
    const rows = stream.messages
      .flatMap((message) => rowsFrom(message))
      .filter((row) => row.id === newId);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.equal(row.state, 'running');
      assert.equal(row.title, 'real title');
    }
  } finally {
    resolveGet?.(details(newId, { cwd: h.env.HOME }));
    stream.close();
  }
});
