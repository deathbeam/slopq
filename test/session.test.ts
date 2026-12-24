import assert from 'node:assert/strict';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  contentText,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type ThinkingLevel,
} from '@earendil-works/pi-ai';
import { parseModel, slopq } from 'slopq';

import { run } from '../src/agent.ts';
import { createRuntime } from '../src/extensions.ts';
import { createSession, loadSession, type SessionMeta, sessionConfig } from '../src/session.ts';
import { freshAgent } from './agent.ts';
import { faux } from './faux.ts';
import { gitProject, home, localHome, writeAgent } from './home.ts';
import { script } from './stream-fixture.ts';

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

test('model suffixes set precedence and missing suffixes default to off', async (t) => {
  const { agentDir, ok, json } = localHome(t);
  for (const [reference, model, thinking] of [
    ['openrouter/qwen3:free', 'openrouter/qwen3:free', undefined],
    ['faux/faux-2:custom', 'faux/faux-2:custom', undefined],
    ['openrouter/qwen3:free:high', 'openrouter/qwen3:free', 'high'],
    ['x/y:low:off', 'x/y:low', 'off'],
  ] as const) {
    const parsed = parseModel(reference);
    assert.equal(parsed.model, model);
    assert.equal(parsed.thinking, thinking);
  }

  const saved = ok(['new', '--model', 'faux/faux-1']).trim();
  assert.equal(json(saved, 'meta').model, 'faux/faux-1');
  assert.equal(json(saved, 'meta').thinking, 'off');
  const api = slopq.new({ model: 'faux/faux-1:high' });
  assert.equal(loadSession(api).thinking, 'high');

  const agentFile = join(agentDir, 'writer.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-2:max\n---\nWrite.');
  const writer = ok(['new', '--agent', 'writer']).trim();
  const override = ok(['new', '--agent', 'writer', '--model', 'faux/faux-1']).trim();
  const overrideSuffix = ok(['new', '--agent', 'writer', '--model', 'faux/faux-1:low']).trim();

  const parent = loadSession(writer);
  const inherited = createSession({}, parent);
  assert.equal(inherited.model, 'faux/faux-2');
  assert.equal(inherited.thinking, 'max');
  const childOverride = createSession({ model: 'faux/faux-1' }, parent);
  assert.equal(childOverride.model, 'faux/faux-1');
  assert.equal(childOverride.thinking, 'off');
  writeFileSync(agentFile, '---\nmodel: faux/faux-2\n---\nWrite.');
  const agentDefault = createSession({ agent: 'writer' }, parent);
  assert.equal(agentDefault.model, 'faux/faux-2');
  assert.equal(agentDefault.thinking, 'off');
  writeFileSync(agentFile, 'Changed');

  for (const [id, model, thinking] of [
    [saved, 'faux/faux-1', 'off'],
    [api, 'faux/faux-1', 'high'],
    [writer, 'faux/faux-2', 'max'],
    [override, 'faux/faux-1', 'off'],
    [overrideSuffix, 'faux/faux-1', 'low'],
    [inherited.id, 'faux/faux-2', 'max'],
    [childOverride.id, 'faux/faux-1', 'off'],
    [agentDefault.id, 'faux/faux-2', 'off'],
  ] as const) {
    const session = loadSession(id);
    assert.equal(session.model, model);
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
    assert.deepEqual(request, [
      model.slice(model.indexOf('/') + 1),
      id,
      thinking === 'off' ? undefined : thinking,
    ]);
  }
});

test('agent cache retention validates, persists and stays with its own agent', async (t) => {
  const { env, agentDir, json } = localHome(t);
  const agentFile = join(agentDir, 'cached.md');
  const options = { agent: 'cached', cwd: env.HOME, model: 'faux/faux-1' };
  for (const cacheRetention of ['none', 'short', 'long'] as const) {
    writeFileSync(agentFile, `---\ncacheRetention: ${cacheRetention}\n---\nCached.`);
    assert.equal(sessionConfig(options).cacheRetention, cacheRetention);
  }

  writeFileSync(agentFile, '---\nmodel: faux/faux-1\ncacheRetention: long\n---\nCached.');
  const parent = createSession({ agent: 'cached', cwd: env.HOME });
  assert.equal(parent.cacheRetention, 'long');
  assert.equal(json(parent.id, 'meta').cacheRetention, 'long');
  const child = createSession({}, parent);
  assert.ok(!Object.hasOwn(child, 'cacheRetention'));
  assert.ok(!Object.hasOwn(json(child.id, 'meta'), 'cacheRetention'));

  writeFileSync(agentFile, '---\nmodel: faux/faux-2\ncacheRetention: short\n---\nChanged.');
  env.PI_CACHE_RETENTION = 'long';
  const calls = script(faux, () => fauxAssistantMessage('answer'));
  await (await freshAgent(loadSession(parent.id))).prompt('saved');
  await (await freshAgent(loadSession(child.id))).prompt('child');
  assert.equal(
    await run(sessionConfig({ agent: 'cached', cwd: env.HOME }), 'one-off', await createRuntime()),
    'answer',
  );
  assert.deepEqual(
    calls.map((call) => call.cacheRetention),
    ['long', undefined, 'short'],
  );

  writeFileSync(agentFile, '---\ncacheRetention: 1h\n---\nInvalid.');
  assert.throws(() => sessionConfig(options), /Agent cacheRetention must be none, short or long/);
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
test('thinking text and signatures replay on the next turn and after restart', async (t) => {
  const { ok, messages } = localHome(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  const thought = { ...fauxThinking('private thought'), thinkingSignature: 'thought-signature' };
  const calls = script(faux, () =>
    fauxAssistantMessage(
      calls.length === 1 ? [thought, fauxText('first answer')] : `answer ${calls.length}`,
    ),
  );
  const agent = await freshAgent(loadSession(id));
  await agent.prompt('first');
  await agent.prompt('second');
  await (await freshAgent(loadSession(id))).prompt('third');
  assert.equal(calls.length, 3);

  const saved = messages(id).find(
    (message) => message.role === 'assistant' && contentText(message.content) === 'first answer',
  );
  assert.ok(saved && saved.role === 'assistant');
  assert.deepEqual(saved.content[0], thought);
  for (const call of calls.slice(1)) {
    const previous = call.context.messages.find(
      (message) => message.role === 'assistant' && contentText(message.content) === 'first answer',
    );
    assert.ok(previous && previous.role === 'assistant');
    assert.deepEqual(previous.content[0], thought);
  }
});
