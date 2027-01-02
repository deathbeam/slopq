import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { createAgentContext } from '../packages/cli/src/agent.ts';
import { loadRuntime } from '../packages/cli/src/extensions.ts';
import { createSession, loadSession, type SessionMessage } from '../packages/cli/src/session.ts';
import { localHome, writeAgent } from './support/home.ts';
import { streamHome } from './support/stream-fixture.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lY4J3wAAAABJRU5ErkJggg==';

type SavedUser = Extract<SessionMessage, { role: 'user' }>;

function savedUsers(h: ReturnType<typeof localHome>, id: string): SavedUser[] {
  return h.messages(id).filter((message): message is SavedUser => message.role === 'user');
}

function captureRequests(h: ReturnType<typeof localHome>) {
  const log = join(h.env.HOME, 'requests.jsonl');
  h.env.MODEL_LOG = log;
  h.extension(
    'zrequests.mjs',
    `import { appendFileSync } from 'node:fs';
     import { contentText } from '${pi}';
     export default api => api.on('beforeModelCall', ({ context }, ctx) => {
       const users = context.messages
         .filter((message) => message.role === 'user')
         .map((message) => contentText(message.content));
       appendFileSync(process.env.MODEL_LOG, JSON.stringify({
         id: ctx.session.id,
         users,
         meta: context.messages.some((message) => 'meta' in message),
       }) + '\\n');
     });`,
  );
  return () => {
    if (!existsSync(log)) return [];
    const data = readFileSync(log, 'utf8').trim();
    if (!data) return [];
    return data.split('\n').map(
      (line) =>
        JSON.parse(line) as {
          id: string;
          users: string[];
          meta: boolean;
        },
    );
  };
}

test('user messages snapshot config only when it changes and the model gets a stable note without meta', async (t) => {
  const h = localHome(t);
  h.fake();
  writeAgent(h.env.HOME, 'two', '---\ntools: [bash]\n---\nTwo prompt');
  const requests = captureRequests(h);
  const id = await slopq.new({ agent: 'default', model: 'faux/faux-1', cwd: h.env.HOME });

  await slopq.send(id, 'first');
  await slopq.wait(id);
  await slopq.send(id, 'second');
  await slopq.wait(id);

  let users = savedUsers(h, id);
  assert.deepEqual(
    users.map((message) => 'meta' in message),
    [true, false],
  );
  assert.deepEqual(users[0]?.meta, { agent: 'default', tools: [], cwd: h.env.HOME });
  assert.deepEqual(
    requests().map((entry) => entry.users),
    [['first'], ['first', 'second']],
  );
  assert.ok(requests().every((entry) => !entry.meta));

  await slopq.set(id, { agent: 'two' });
  await slopq.send(id, 'third');
  await slopq.wait(id);
  await slopq.send(id, 'fourth');
  await slopq.wait(id);

  users = savedUsers(h, id);
  assert.equal('meta' in (users[2] ?? {}), true);
  assert.deepEqual(users[2]?.meta, { agent: 'two', tools: ['bash'], cwd: h.env.HOME });
  assert.equal('meta' in (users[3] ?? {}), false);
  const logged = requests();
  const noted = logged[2]?.users.at(-1) ?? '';
  assert.match(noted, /^\[slopq\] /);
  assert.ok(noted.includes('Your agent changed from default to two.'));
  assert.ok(noted.includes('Tools added: bash.'));
  assert.ok(!noted.includes('Working directory changed'));
  assert.ok(noted.endsWith('\n\nthird'));
  assert.equal(logged[3]?.users[2], noted);
  assert.equal(logged[3]?.users.at(-1), 'fourth');
  assert.ok(logged.every((entry) => !entry.meta));
});

test('switching the agent away and back without a message adds no meta or note', async (t) => {
  const h = localHome(t);
  h.fake();
  writeAgent(h.env.HOME, 'two', '---\ntools: [bash]\n---\nTwo prompt');
  const requests = captureRequests(h);
  const id = await slopq.new({ agent: 'default', model: 'faux/faux-1', cwd: h.env.HOME });

  await slopq.send(id, 'first');
  await slopq.wait(id);
  await slopq.set(id, { agent: 'two' });
  await slopq.set(id, { agent: 'default' });
  await slopq.send(id, 'second');
  await slopq.wait(id);

  const users = savedUsers(h, id);
  assert.equal('meta' in (users[1] ?? {}), false);
  assert.deepEqual(requests()[1]?.users, ['first', 'second']);
});

test('changing cwd notes the directory and the next run tool uses it', async (t) => {
  const h = localHome(t);
  writeAgent(h.env.HOME, 'tooler', '---\nmodel: faux/faux-1\ntools: [bash]\n---\nTooler prompt');
  const moved = join(h.env.HOME, 'moved');
  mkdirSync(moved);
  const requests = captureRequests(h);
  const id = await slopq.new({ agent: 'tooler', model: 'faux/faux-1', cwd: h.env.HOME });

  h.fake();
  await slopq.send(id, 'first');
  await slopq.wait(id);
  await slopq.set(id, { cwd: moved });
  h.fake([
    fauxAssistantMessage(
      [fauxToolCall('bash', { command: 'pwd > cwd.txt', description: 'Record cwd' })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('done'),
  ]);
  await slopq.send(id, 'check');
  await slopq.wait(id);

  assert.equal(readFileSync(join(moved, 'cwd.txt'), 'utf8').trim(), moved);
  assert.equal(existsSync(join(h.env.HOME, 'cwd.txt')), false);
  const logged = requests().filter((entry) => entry.id === id);
  const text = logged.at(-1)?.users.at(-1) ?? '';
  assert.ok(text.includes(`Working directory changed from ${h.env.HOME} to ${moved}.`));
  assert.ok(text.endsWith('\n\ncheck'));
  assert.ok(logged.every((entry) => !entry.meta));
  const meta = loadSession(id);
  assert.equal(meta.cwd, moved);
  assert.equal(meta.agent, 'tooler');
  assert.equal(meta.model, 'faux/faux-1');
});

test('a snapshot note combines with a worker report label and keeps images', async (t) => {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1' }] });
  const h = streamHome(t, [faux.provider]);
  const oldDir = join(h.env.HOME, 'old');
  const newDir = join(h.env.HOME, 'new');
  mkdirSync(oldDir);
  mkdirSync(newDir);
  const session = await createSession({ model: 'faux/faux-1', cwd: oldDir });
  const workerId = '11111111-1111-4111-8111-111111111111';
  writeFileSync(
    h.path(session.id, 'messages.jsonl'),
    [
      {
        role: 'user',
        content: [{ type: 'text', text: 'before' }],
        timestamp: 1,
        meta: { agent: 'default', tools: [], cwd: oldDir },
      },
      {
        role: 'user',
        requestId: 'report',
        sender: { id: workerId, reason: 'stop' },
        content: [
          { type: 'text', text: 'report text' },
          { type: 'image', data: png, mimeType: 'image/png' },
        ],
        timestamp: 2,
        meta: { agent: 'default', tools: [], cwd: newDir },
      },
    ]
      .map((message) => JSON.stringify(message))
      .join('\n') + '\n',
  );

  const runtime = await loadRuntime();
  const { nextRequest } = await createAgentContext(loadSession(session.id), runtime);
  const request = await nextRequest();
  const users = request.context.messages.filter((message) => message.role === 'user');
  assert.equal(users.length, 2);
  const report = users[1];
  assert.ok(report);
  assert.ok(Array.isArray(report.content));
  assert.deepEqual(report.content, [
    {
      type: 'text',
      text: `[slopq] Working directory changed from ${oldDir} to ${newDir}. Earlier statements about your role, tools or working directory are outdated.\n\n[worker ${workerId} stop] report text`,
    },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
});
