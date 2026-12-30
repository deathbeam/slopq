import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { openStream, request, startGui } from '../../../../test/support/gui.ts';
import { localHome, until, writeAgent } from '../../../../test/support/home.ts';

interface SessionUpdate {
  type: string;
  event?: { type: string; text?: string };
  message?: {
    role: string;
    content?: { type: string; text?: string }[];
  };
}

function hasAssistantText(messages: unknown[], text: string) {
  return messages.some((raw) => {
    const update = raw as SessionUpdate;
    return (
      update.type === 'message' &&
      update.message?.role === 'assistant' &&
      (update.message.content ?? []).some((block) => block.type === 'text' && block.text === text)
    );
  });
}

function hasUserMessage(messages: unknown[], text: string) {
  return messages.some((raw) => {
    const update = raw as SessionUpdate;
    return (
      update.type === 'message' &&
      update.message?.role === 'user' &&
      (update.message.content ?? []).some((block) => block.type === 'text' && block.text === text)
    );
  });
}

test('sends a prompt, streams updates over SSE and replays on reconnect', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const worker = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.setParent(worker, id);
  h.markUsed(id);
  h.markUsed(worker);

  const gui = await startGui(t, h.env);
  const config = await request(gui.port, '/api/config', {
    headers: { 'x-slopq-token': gui.token },
  });
  assert.equal(JSON.parse(config.body).initialId, id);

  const sessionsAfter = JSON.parse(
    (await request(gui.port, '/api/sessions', { headers: { 'x-slopq-token': gui.token } })).body,
  ) as { id: string; parentId?: string }[];
  assert.equal(sessionsAfter.find((session) => session.id === worker)?.parentId, id);

  const stream = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
  try {
    assert.equal(stream.status, 200);
    assert.ok((stream.headers['content-type'] ?? '').startsWith('text/event-stream'));
    await until(() => stream.messages.some((raw) => (raw as SessionUpdate).type === 'state'));

    const sent = await request(gui.port, '/api/send', {
      method: 'POST',
      headers: {
        'x-slopq-token': gui.token,
        origin: gui.origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id, text: 'hello gui' }),
    });
    assert.equal(sent.status, 200);

    await until(() => hasUserMessage(stream.messages, 'hello gui'), 15000);
    await until(() => hasAssistantText(stream.messages, 'hello gui'), 15000);
    await h.idle(id);

    const sessions = JSON.parse(
      (await request(gui.port, '/api/sessions', { headers: { 'x-slopq-token': gui.token } })).body,
    ) as { id: string; prompt: string }[];
    assert.equal(sessions.find((session) => session.id === id)?.prompt, 'hello gui');

    const replay = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
    try {
      await until(() => hasUserMessage(replay.messages, 'hello gui'));
      await until(() => hasAssistantText(replay.messages, 'hello gui'));
    } finally {
      replay.close();
    }

    const statusPath = h.path(id, 'status.json');
    writeFileSync(
      statusPath,
      JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
    );
    try {
      const interrupted = await request(gui.port, '/api/interrupt', {
        method: 'POST',
        headers: {
          'x-slopq-token': gui.token,
          origin: gui.origin,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ id }),
      });
      assert.equal(interrupted.status, 200);
      assert.ok(existsSync(h.path(id, 'interrupt-held')));
    } finally {
      writeFileSync(statusPath, JSON.stringify({ state: 'idle' }));
    }
  } finally {
    stream.close();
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
  const headers = { 'x-slopq-token': gui.token };

  const agents = JSON.parse(
    (await request(gui.port, `/api/agents?cwd=${encodeURIComponent('~/projects')}`, { headers }))
      .body,
  ) as { id: string; model?: string }[];
  assert.equal(agents.find((agent) => agent.id === 'faux-agent')?.model, 'faux/faux-1');

  async function create(body: Record<string, unknown>) {
    return request(gui.port, '/api/new', {
      method: 'POST',
      headers: { ...headers, origin: gui.origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  const created = await create({ cwd: '${HOME}/projects', agent: 'faux-agent', model: '' });
  assert.equal(created.status, 200);
  const { id, row: createdRow } = JSON.parse(created.body) as {
    id: string;
    row: { model: string; thinking: string; cwd: string };
  };
  assert.equal(h.json(id, 'meta').agent, 'faux-agent');
  assert.equal(createdRow.model, 'faux/faux-1');
  assert.equal(createdRow.thinking, 'off');
  assert.equal(createdRow.cwd, workspace);
  assert.ok(existsSync(h.path(id, 'meta.json')));

  const chosen = await create({
    cwd: '$HOME/projects',
    agent: 'faux-agent',
    model: 'faux/faux-2:high',
  });
  assert.equal(chosen.status, 200);
  const chosenBody = JSON.parse(chosen.body) as {
    id: string;
    row: { model: string; thinking: string };
  };
  assert.equal(chosenBody.row.model, 'faux/faux-2');
  assert.equal(chosenBody.row.thinking, 'high');
  assert.equal(h.json(chosenBody.id, 'meta').model, 'faux/faux-2');

  const invalid = await create({ cwd: '~/projects', agent: 'faux-agent', model: 'not-a-model' });
  assert.equal(invalid.status, 400);
  assert.match(JSON.parse(invalid.body).error, /Invalid model/);

  for (const cwd of ['~', '~/projects']) {
    const home = await create({ cwd, agent: 'faux-agent' });
    assert.equal(home.status, 200, cwd);
  }
  const unknownAgent = await create({ cwd: '~/projects', agent: 'missing-agent' });
  assert.equal(unknownAgent.status, 400);
  assert.match(JSON.parse(unknownAgent.body).error, /Unknown agent/);

  const sessions = JSON.parse((await request(gui.port, '/api/sessions', { headers })).body) as {
    id: string;
    agent: string;
  }[];
  assert.equal(sessions.find((session) => session.id === id)?.agent, 'faux-agent');
});

test('Ctrl-C closes open streams and exits cleanly', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  const stream = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
  const sessions = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  assert.equal(stream.status, 200);
  assert.equal(sessions.status, 200);
  await until(() => stream.messages.some((raw) => (raw as SessionUpdate).type === 'state'));
  await until(() => sessions.messages.length > 0);

  const code = await gui.stop();
  assert.equal(code, 0);
  assert.equal(gui.errors(), '');
  await Promise.race([
    Promise.all([stream.closed, sessions.closed]),
    sleep(5000).then(() => assert.fail('SSE stream stayed open after shutdown')),
  ]);

  const config = await request(gui.port, '/api/config').catch(() => undefined);
  assert.equal(config, undefined);
});
