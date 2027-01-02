import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { getGui, openStream, postGui, request, startGui } from '../../../../test/support/gui.ts';
import { localHome, raceTimeout, until, writeAgent } from '../../../../test/support/home.ts';
import { writeJsonAtomic } from '../../../cli/src/session.ts';

interface TranscriptUpdate {
  type: string;
  event?: { type: string; text?: string };
  message?: {
    role: string;
    content?: { type: string; text?: string }[];
  };
}

function hasAssistantText(messages: unknown[], text: string) {
  return messages.some((raw) => {
    const update = raw as TranscriptUpdate;
    return (
      update.type === 'message' &&
      update.message?.role === 'assistant' &&
      (update.message.content ?? []).some((block) => block.type === 'text' && block.text === text)
    );
  });
}

function hasUserMessage(messages: unknown[], text: string) {
  return messages.some((raw) => {
    const update = raw as TranscriptUpdate;
    return (
      update.type === 'message' &&
      update.message?.role === 'user' &&
      (update.message.content ?? []).some((block) => block.type === 'text' && block.text === text)
    );
  });
}

function sessionRows(messages: unknown[]) {
  return messages.flatMap((raw) => {
    const update = raw as {
      type?: string;
      upsert?: { id: string; parentId?: string; prompt?: string; agent?: string }[];
    };
    return update.type === 'sessions' ? (update.upsert ?? []) : [];
  });
}

test('sends a prompt, streams updates over SSE and replays on reconnect', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const worker = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.setParent(worker, id);
  await h.markUsed(id);
  await h.markUsed(worker);

  const gui = await startGui(t, h.env);
  const config = await getGui(gui, '/api/config');
  assert.equal(JSON.parse(config.body).initialId, id);

  const sessions = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  const stream = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
  try {
    await until(() => sessions.messages.length >= 1);
    assert.equal(
      sessionRows(sessions.messages).find((session) => session.id === worker)?.parentId,
      id,
    );
    assert.equal(stream.status, 200);
    assert.ok((stream.headers['content-type'] ?? '').startsWith('text/event-stream'));
    await until(() => stream.messages.some((raw) => (raw as TranscriptUpdate).type === 'state'));

    const sent = await postGui(gui, '/api/send', { id, text: 'hello gui' });
    assert.equal(sent.status, 200);

    await until(() => hasUserMessage(stream.messages, 'hello gui'));
    await until(() => hasAssistantText(stream.messages, 'hello gui'));
    await h.idle(id);
    await until(() =>
      sessionRows(sessions.messages).some((row) => row.id === id && row.prompt === 'hello gui'),
    );

    const replay = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
    try {
      await until(() => hasUserMessage(replay.messages, 'hello gui'));
      await until(() => hasAssistantText(replay.messages, 'hello gui'));
    } finally {
      replay.close();
    }

    writeJsonAtomic(h.path(id), 'status.json', {
      state: 'running',
      runId: 'held',
      pid: process.pid,
    });
    try {
      const interrupted = await postGui(gui, '/api/cancel', { id });
      assert.equal(interrupted.status, 200);
      assert.ok(existsSync(h.path(id, 'cancel-held')));
    } finally {
      writeJsonAtomic(h.path(id), 'status.json', { state: 'idle' });
    }
  } finally {
    stream.close();
    sessions.close();
  }
});

test('creates a session from a chosen cwd, agent and optional model', async (t) => {
  const h = localHome(t);
  h.fake();
  writeAgent(
    h.env.HOME,
    'faux-agent',
    '---\nname: faux-agent\nmodel: faux/faux-1\n---\nTest agent.',
  );
  const workspace = join(h.env.HOME, 'projects');
  mkdirSync(workspace, { recursive: true });
  const gui = await startGui(t, h.env);
  const agents = JSON.parse(
    (await getGui(gui, `/api/agents?cwd=${encodeURIComponent('~/projects')}`)).body,
  ) as { id: string; model?: string }[];
  assert.equal(agents.find((agent) => agent.id === 'faux-agent')?.model, 'faux/faux-1');

  async function create(body: Record<string, unknown>) {
    return postGui(gui, '/api/new', body);
  }
  const created = await create({ cwd: '${HOME}/projects', agent: 'faux-agent', model: '' });
  assert.equal(created.status, 200);
  const { id, row: createdRow } = JSON.parse(created.body) as {
    id: string;
    row: { model: string; cwd: string; agent: string };
  };
  assert.equal(h.json(id, 'meta').agent, 'faux-agent');
  assert.equal(createdRow.agent, 'faux-agent');
  assert.equal(createdRow.model, 'faux/faux-1');
  assert.equal(createdRow.cwd, workspace);

  const chosen = await create({
    cwd: '$HOME/projects',
    agent: 'faux-agent',
    model: 'faux/faux-2:high',
  });
  assert.equal(chosen.status, 200);
  const chosenBody = JSON.parse(chosen.body) as {
    id: string;
    row: { model: string };
  };
  assert.equal(chosenBody.row.model, 'faux/faux-2:high');
  assert.equal(h.json(chosenBody.id, 'meta').model, 'faux/faux-2:high');

  const invalid = await create({ cwd: '~/projects', agent: 'faux-agent', model: 'not-a-model' });
  assert.equal(invalid.status, 400);
  assert.match(JSON.parse(invalid.body).error, /Invalid model/);

  const unknownAgent = await create({ cwd: '~/projects', agent: 'missing-agent' });
  assert.equal(unknownAgent.status, 400);
  assert.match(JSON.parse(unknownAgent.body).error, /Unknown agent/);
});

test('Ctrl-C closes open streams and exits cleanly', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  await h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  const stream = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
  const sessions = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  assert.equal(stream.status, 200);
  assert.equal(sessions.status, 200);
  await until(() => stream.messages.some((raw) => (raw as TranscriptUpdate).type === 'state'));
  await until(() => sessions.messages.length > 0);

  const code = await gui.stop();
  assert.equal(code, 0);
  assert.equal(gui.errors(), '');
  await raceTimeout(Promise.all([stream.closed, sessions.closed]), 30000, () =>
    assert.fail('SSE stream stayed open after shutdown'),
  );

  const config = await request(gui.port, '/api/config').catch(() => undefined);
  assert.equal(config, undefined);
});
