import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { stripVTControlCharacters as plain } from 'node:util';

import { slopq } from '@slopq/cli';

import { listSessions, send } from '../packages/cli/src/runner.ts';
import { createSession, loadSession } from '../packages/cli/src/session.ts';
import { createTranscript, type RowItem } from '../packages/cli/src/transcript.ts';
import { Transcript } from '../packages/extensions/tui/src/transcript.ts';
import { bin, firstText, until, withEnv } from './support/home.ts';
import { liveBlocks, running, session } from './support/runner-helpers.ts';

async function inspect(t: TestContext, label: string, s: ReturnType<typeof session>) {
  withEnv(t, s.env);
  const state = createTranscript();
  const tui = new Transcript();
  let stopped = false;
  for await (const update of slopq.transcript(s.id, {
    watch: true,
    signal: AbortSignal.timeout(1500),
  })) {
    state.apply(update);
    tui.apply(update);
    if (update.type === 'state' && update.state === 'killed') {
      stopped = true;
      break;
    }
  }
  assert.equal(stopped, true, `${label}: watch reported killed state`);
  const unfinished = state.items.filter(
    (item): item is RowItem => item.kind === 'row' && item.status === 'running',
  );
  const tuiRows = tui
    .render(100)
    .map((l) => plain(l).trim())
    .filter((l) => /[◐◓◑◒]/.test(l));
  assert.equal(unfinished.length, 0, `${label}: shared transcript left unfinished rows`);
  assert.deepEqual(tuiRows, [], `${label}: TUI left spinning rows`);
  if (label === 'thinking') {
    const thinking = state.items.filter(
      (item): item is RowItem => item.kind === 'row' && item.type === 'thinking',
    );
    assert.equal(thinking.length, 0, `${label}: empty thinking row left behind`);
    assert.equal(
      tui.render(100).filter((line) => plain(line).includes('thinking')).length,
      0,
      `${label}: TUI showed an empty thinking row`,
    );
  } else {
    const row = state.items.find((item) => item.kind === 'row');
    assert.equal(row?.kind === 'row' ? row.status : undefined, 'failed');
    assert.equal(row?.kind === 'row' ? row.durationMs : undefined, undefined);
    if (row?.kind === 'row')
      assert.equal(
        row.body?.output ?? row.body?.text,
        label === 'tool' ? 'Run failed' : '~99k tokens',
      );
  }
}

function viewer(t: TestContext, s: ReturnType<typeof session>) {
  const state = createTranscript();
  const controller = new AbortController();
  const done = (async () => {
    for await (const update of slopq.transcript(s.id, { watch: true, signal: controller.signal }))
      state.apply(update);
  })().catch(() => {});
  async function stop() {
    controller.abort();
    await done;
  }
  t.after(stop);
  return { state, stop };
}

test('kill -9 during a tool leaves no running row', async (t) => {
  const s = session(t);
  s.hold('tool');
  s.send('tool');
  await s.wait('tool-ready');
  process.kill(running(s.status()).pid, 'SIGKILL');
  await until(() => s.unlocked(s.id));
  await inspect(t, 'tool', s);
});

test('kill -9 during thinking leaves no running row', async (t) => {
  const s = session(t);
  s.hold('hold-thinking_end-0');
  s.send('live-lines');
  await s.wait('thinking_end-0-ready');
  await until(() => existsSync(s.path('live.json')) && liveBlocks(s).length > 0);
  process.kill(running(s.status()).pid, 'SIGKILL');
  await until(() => s.unlocked(s.id));
  await inspect(t, 'thinking', s);
});

test('kill -9 during compaction leaves no running notice', async (t) => {
  const s = session(t);
  s.extension(
    'compaction-stub.mjs',
    `export default api => api.on('beforeModelCall', async (input, ctx) => {
    ctx.notify({ title: 'Compaction', text: '~99k tokens', state: 'running' });
    await new Promise(() => {});
  });`,
  );
  s.send('compact');
  await until(() => s.events().some((e: any) => e.type === 'notice' && e.state === 'running'));
  process.kill(running(s.status()).pid, 'SIGKILL');
  await until(() => s.unlocked(s.id));
  await inspect(t, 'compaction', s);
});

test('kill -9 during thinking shows the same items to an open viewer and one during the next run', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const open = viewer(t, s);
  s.hold('hold-thinking_delta-0');
  s.send('live-lines');
  await s.wait('thinking_delta-0-ready');
  await until(() =>
    open.state.items.some(
      (item) => item.kind === 'row' && item.type === 'thinking' && Boolean(item.preview),
    ),
  );
  process.kill(running(s.status()).pid, 'SIGKILL');
  await until(() => s.unlocked(s.id));
  s.hold('hold-message_start');
  s.send('next prompt');
  await s.wait('message_start-ready');
  const late = viewer(t, s);
  await until(
    () =>
      [open, late].every(({ state }) =>
        state.items.some(
          (item) => item.kind === 'row' && item.type === 'queued' && item.preview === 'next prompt',
        ),
      ) && JSON.stringify(open.state.items) === JSON.stringify(late.state.items),
  );
  await open.stop();
  await late.stop();
  assert.deepEqual(late.state.items, open.state.items);
  s.release('hold-message_start');
  await s.idle();
});

test('kill -9 during an answer drops unsaved text for an open viewer and one during the next run', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const open = viewer(t, s);
  s.hold('hold-text_delta-1');
  s.send('live-lines');
  await s.wait('text_delta-1-ready');
  await until(() => {
    const items = open.state.items;
    return (
      items.some((item) => item.kind === 'answer' && Boolean(item.text)) &&
      items.some(
        (item) =>
          item.kind === 'row' &&
          item.type === 'thinking' &&
          item.status === 'done' &&
          Boolean(item.preview),
      )
    );
  });
  process.kill(running(s.status()).pid, 'SIGKILL');
  await until(() => s.unlocked(s.id));
  s.hold('hold-message_start');
  s.send('next prompt');
  await s.wait('message_start-ready');
  const late = viewer(t, s);
  await until(
    () =>
      [open, late].every(({ state }) =>
        state.items.some(
          (item) => item.kind === 'row' && item.type === 'queued' && item.preview === 'next prompt',
        ),
      ) && JSON.stringify(open.state.items) === JSON.stringify(late.state.items),
  );
  await open.stop();
  await late.stop();
  assert.deepEqual(late.state.items, open.state.items);
  s.release('hold-message_start');
  await s.idle();
});

test('kill -9 during an answer loses the unfinished answer on reopen', async (t) => {
  const s = session(t);
  s.hold('hold-text_delta-0');
  s.send('the quick brown fox jumps over the lazy dog again and again');
  await s.wait('text_delta-0-ready');
  await until(() => existsSync(s.path('live.json')) && liveBlocks(s).length > 0);
  process.kill(running(s.status()).pid, 'SIGKILL');
  await until(() => s.unlocked(s.id));
  withEnv(t, s.env);
  const state = createTranscript();
  for await (const update of slopq.transcript(s.id, {
    watch: true,
    signal: AbortSignal.timeout(1500),
  })) {
    state.apply(update);
    if (update.type === 'state' && update.state === 'killed') break;
  }
  assert.deepEqual(
    state.items.filter((item) => item.kind === 'answer' || item.kind === 'row'),
    [],
  );
});

test('kill -9 keeps the owed report for a later non-parent message', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  const parent = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' });
  s.setParent(s.id, parent.id);
  s.hold('tool');
  await send(s.id, 'tool', { id: parent.id });
  await s.wait('tool-ready');
  const { pid } = running(s.status());
  assert.equal(s.status().owesReport, true);
  process.kill(pid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${pid}`) && s.unlocked(s.id));
  assert.equal((await listSessions()).find((row) => row.id === s.id)?.state, 'killed');
  s.release('tool');
  s.send('continue');
  await s.idle();
  await until(
    () =>
      !s.pending(parent.id).length &&
      s.json(parent.id, 'status').state === 'idle' &&
      s.unlocked(parent.id),
  );
  assert.deepEqual(s.status(), { state: 'idle' });
  const reports = s
    .messages(parent.id)
    .filter((message) => message.role === 'user' && message.sender?.id === s.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: s.id,
    reason: 'stop',
  });
  assert.equal(firstText(reports[0]), 'continue');
});

test('the recovery recipe wakes a killed worker and main session and sends one report', async (t) => {
  const s = session(t);
  withEnv(t, s.env);
  s.hold('hold-message_start');
  s.send('main work');
  await s.wait('message_start-ready');
  process.kill(running(s.status()).pid, 'SIGKILL');
  await until(() => s.unlocked(s.id));
  s.release('hold-message_start');

  const worker = await createSession({ cwd: s.env.HOME, model: 'faux/faux-1' }, loadSession(s.id));
  s.hold('tool');
  await send(worker.id, 'tool', { id: s.id });
  await s.wait('tool-ready');
  process.kill(running(s.json(worker.id, 'status')).pid, 'SIGKILL');
  await until(() => s.unlocked(worker.id));
  s.release('tool');

  const shim = join(s.env.HOME, 'recipe-bin');
  mkdirSync(shim);
  writeFileSync(
    join(shim, 'slopq'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bin)} "$@"\n`,
    { mode: 0o755 },
  );
  s.env.PATH = `${shim}:${s.env.PATH}`;
  const recipe = `slopq ls --state killed | cut -f1 | while read -r id; do
  slopq send "$id" 'you were cut off, check what is done and continue' </dev/null
done`;
  await new Promise<void>((resolve, reject) => {
    execFile(
      'sh',
      ['-c', recipe],
      { cwd: s.env.HOME, env: s.env, timeout: 30000 },
      (error, _stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${stderr}`));
        else resolve();
      },
    );
  });
  await until(
    () =>
      [s.id, worker.id].every((id) => {
        try {
          return !s.pending(id).length && s.json(id, 'status').state === 'idle' && s.unlocked(id);
        } catch {
          return false;
        }
      }),
    15000,
  );
  const reports = s
    .messages(s.id)
    .filter((message) => message.role === 'user' && message.sender?.id === worker.id);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.role === 'user' && reports[0].sender, {
    id: worker.id,
    reason: 'stop',
  });
});
