import assert from 'node:assert/strict';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxToolCall, type ThinkingLevel } from '@earendil-works/pi-ai';
import { slopq } from 'slopq';
import { createSession, loadSession, type SessionMeta } from '../src/session.ts';
import { freshAgent } from './agent.ts';
import { faux } from './faux.ts';
import { gitProject, home, localHome, writeAgent } from './home.ts';

test('new creates independent private sessions, not keyed by cwd', (t) => {
  const { env, agentDir, ok, path } = home(t);
  env.UNRELATED = 'do not persist';
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--dir', 'config', '--dir', agentDir, '--model', 'faux/a/b']).trim();
  assert.notEqual(first, second);
  const then = Date.now() / 1000 - 9000;
  for (const id of [first, second]) {
    for (const name of ['status.json', 'events.jsonl']) utimesSync(path(id, name), then, then);
  }
  assert.equal(
    ok(['ls']),
    [first, second]
      .sort()
      .map((id) => `${id}\tdefault\tidle\t2h\t${env.HOME}\t\n`)
      .join(''),
  );
  assert.equal(statSync(path(second)).mode & 0o777, 0o700);
  const meta = readFileSync(path(second, 'meta.json'), 'utf8');
  assert.ok(!meta.includes(env.UNRELATED));
  const session: SessionMeta = JSON.parse(meta);
  assert.deepEqual(session.dirs, [env.XDG_CONFIG_HOME, agentDir]);
  assert.deepEqual(session.tools, []);
  assert.equal(session.model, 'faux/a/b');
  assert.equal(session.agent, 'default');
  assert.ok(!('role' in session));
});

test('options override agent frontmatter and parent; thinking defaults to off', async (t) => {
  const { agentDir, ok, json } = localHome(t);
  const saved = ok(['new', '--model', 'faux/faux-1']).trim();
  assert.equal(json(saved, 'meta').model, 'faux/faux-1');
  assert.equal(json(saved, 'meta').thinking, 'off');
  const api = slopq.new({ model: 'faux/faux-1' });
  assert.equal(loadSession(api).thinking, 'off');
  const agentFile = join(agentDir, 'writer.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-2\nthinking: max\n---\nWrite.');
  const writer = ok(['new', '--agent', 'writer']).trim();
  const override = ok([
    'new',
    '--agent',
    'writer',
    '--model',
    'faux/faux-1',
    '--thinking',
    'off',
  ]).trim();
  const parent = loadSession(writer);
  const inherited = createSession({}, parent);
  assert.equal(inherited.model, 'faux/faux-2');
  assert.equal(inherited.thinking, 'max');
  const childOverride = createSession({ model: 'faux/faux-1', thinking: 'off' }, parent);
  assert.equal(childOverride.model, 'faux/faux-1');
  assert.equal(childOverride.thinking, 'off');
  writeFileSync(agentFile, 'Changed');

  for (const [id, model, thinking] of [
    [saved, 'faux-1', 'off'],
    [writer, 'faux-2', 'max'],
    [override, 'faux-1', 'off'],
  ] as const) {
    const session = loadSession(id);
    assert.equal(session.model, `faux/${model}`);
    assert.equal(session.thinking, thinking);
    let request: [string, string, ThinkingLevel | undefined] | undefined;
    faux.setResponses([
      (_, options, _state, actual) => {
        assert.ok(options?.sessionId);
        request = [actual.id, options.sessionId, options.reasoning];
        return fauxAssistantMessage('answer');
      },
    ]);
    await (await freshAgent(session)).prompt('question');
    assert.deepEqual(request, [model, id, thinking === 'off' ? undefined : thinking]);
  }
});

test('--cwd selects local agents and child sessions inherit the parent cwd but default to default agent', (t) => {
  const { env, cli, ok, json } = localHome(t);
  const { nested } = gitProject(env.HOME);
  writeAgent(nested, 'local-agent', 'Local prompt');
  assert.match(
    cli(['new', '--agent', 'local-agent', '--model', 'faux/faux-1']).stderr,
    /Unknown agent: local-agent/,
  );
  const parent = ok(['new', '--agent', 'worker', '--cwd', nested, '--model', 'faux/faux-1']).trim();
  const direct = ok([
    'new',
    '--agent',
    'local-agent',
    '--cwd',
    nested,
    '--model',
    'faux/faux-1',
  ]).trim();
  assert.equal(json(direct, 'meta').systemPrompt, 'Local prompt');
  assert.equal(json(direct, 'meta').cwd, json(parent, 'meta').cwd);
  const child = createSession({ agent: 'local-agent' }, loadSession(parent));
  assert.equal(child.agent, 'local-agent');
  assert.equal(child.systemPrompt, 'Local prompt');
  assert.equal(child.cwd, json(parent, 'meta').cwd);
  assert.equal(createSession({}, loadSession(parent)).agent, 'default');
});

test('message_end commits full tool data and replays under a single role baseline', async (t) => {
  const { extension, agentDir, ok, messages } = localHome(t);
  const agentFile = join(agentDir, 'tester.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-1\ntools: [echo]\n---\nOriginal prompt');
  const id = ok(['new', '--agent', 'tester']).trim();
  writeFileSync(agentFile, 'Changed prompt');
  extension(
    'echo.mjs',
    `export default api => api.registerTool({
    name: 'echo', label: 'Echo', description: 'Return text',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async (_, args) => ({ content: [{type: 'text', text: args.text}], details: { done: true } }),
  })`,
  );
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('echo', { text: 'result' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('answer'),
  ]);
  const agent = await freshAgent(loadSession(id));
  await agent.prompt('question');
  const saved = messages(id);
  assert.deepEqual(
    saved.map((m) => m.role),
    ['user', 'assistant', 'toolResult', 'assistant'],
  );
  assert.equal(saved[1].role, 'assistant');
  const call = saved[1].content[0];
  assert.equal(call.type, 'toolCall');
  assert.deepEqual(call.arguments, { text: 'result' });
  assert.equal(saved[2].role, 'toolResult');
  assert.deepEqual(saved[2].details, { done: true });
  const restored = await freshAgent(loadSession(id));
  assert.equal(restored.state.systemPrompt, loadSession(id).systemPrompt);
  assert.ok(restored.state.systemPrompt.startsWith('Original prompt'));
  assert.deepEqual(restored.state.messages, [agent.state.messages[0], ...saved]);
});
