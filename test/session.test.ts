import assert from 'node:assert/strict';
import fs, {
  existsSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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
import { isMissing, parseModel, slopq } from '@slopq/cli';

import { run } from '../packages/cli/src/agent.ts';
import { loadRuntime } from '../packages/cli/src/extensions.ts';
import {
  createSession,
  cwdKey,
  loadSession,
  readSession,
  type SessionMeta,
  sessionConfig,
  sessionsDir,
} from '../packages/cli/src/session.ts';
import { freshAgent } from './support/agent.ts';
import { faux } from './support/faux.ts';
import { gitProject, home, localHome, withEnvironment, writeAgent } from './support/home.ts';
import { script } from './support/stream-fixture.ts';

test('new creates independent private sessions, not keyed by cwd', async (t) => {
  const { env, ok, path, markUsed } = home(t);
  env.UNRELATED = 'do not persist';
  const first = ok(['new', '--model', 'faux/faux-1']).trim();
  const second = ok(['new', '--model', 'faux/a/b']).trim();
  await markUsed(first);
  await markUsed(second);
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
  assert.ok(!('dirs' in session));
  assert.deepEqual(session.tools, []);
  assert.equal(session.model, 'faux/a/b');
  assert.equal(session.agent, 'default');
  assert.ok(!('role' in session));
});

test('worker directory creation tolerates a concurrent creator', async (t) => {
  const h = localHome(t);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const workers = h.path(parent.id, 'workers');
  const original = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (path === workers) original(path);
    return original(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const child = await createSession({}, parent);
  assert.equal(loadSession(child.id).parentId, parent.id);
  assert.equal(readlinkSync(join(workers, child.id)), `../../${child.id}`);
});

test('worker and cwd links are relative and a missing parent leaves no temporary session', async (t) => {
  const h = localHome(t);
  const parent = await createSession({ cwd: h.env.HOME, model: 'faux/faux-1' });
  const child = await createSession({}, parent);
  const workerLink = h.path(parent.id, `workers/${child.id}`);
  const cwdLink = join(h.env.XDG_STATE_HOME, 'slopq', 'by-cwd', cwdKey(parent.cwd), child.id);
  assert.equal(readlinkSync(workerLink), `../../${child.id}`);
  assert.equal(readlinkSync(cwdLink), `../../sessions/${child.id}`);
  assert.equal(statSync(h.path(parent.id, 'workers')).mode & 0o777, 0o700);

  rmSync(h.path(parent.id), { recursive: true });
  assert.ok(existsSync(h.path(child.id)));
  const before = readdirSync(sessionsDir()).sort();
  await assert.rejects(createSession({}, parent), { code: 'ENOENT' });
  assert.deepEqual(readdirSync(sessionsDir()).sort(), before);
  assert.ok(!existsSync(h.path(parent.id)));
});

test('legacy dirs metadata loads and runs without migration', async (t) => {
  const h = localHome(t);
  const created = await createSession({ model: 'faux/faux-1', cwd: h.env.HOME });
  const path = h.path(created.id, 'meta.json');
  const legacy = JSON.stringify({ ...h.json(created.id, 'meta'), dirs: ['/legacy'] });
  writeFileSync(path, legacy);
  const session = loadSession(created.id);
  assert.equal(session.cwd, created.cwd);
  faux.setResponses([fauxAssistantMessage('ok')]);
  const agent = await freshAgent(session);
  await agent.prompt('question');
  const last = agent.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(contentText(last.content), 'ok');
  assert.equal(readFileSync(path, 'utf8'), legacy);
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
  assert.equal('thinking' in json(saved, 'meta'), false);
  const api = await slopq.new({ model: 'faux/faux-1:high' });
  assert.equal(loadSession(api).model, 'faux/faux-1:high');

  const agentFile = join(agentDir, 'writer.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-2:max\n---\nWrite.');
  const writer = ok(['new', '--agent', 'writer']).trim();
  const override = ok(['new', '--agent', 'writer', '--model', 'faux/faux-1']).trim();
  const overrideSuffix = ok(['new', '--agent', 'writer', '--model', 'faux/faux-1:low']).trim();

  const parent = loadSession(writer);
  const inherited = await createSession({}, parent);
  assert.equal(inherited.model, 'faux/faux-2:max');
  const childOverride = await createSession({ model: 'faux/faux-1' }, parent);
  assert.equal(childOverride.model, 'faux/faux-1');
  writeFileSync(agentFile, '---\nmodel: faux/faux-2\n---\nWrite.');
  const agentDefault = await createSession({ agent: 'writer' }, parent);
  assert.equal(agentDefault.model, 'faux/faux-2');
  writeFileSync(agentFile, 'Changed');

  for (const [id, reference, model, thinking] of [
    [saved, 'faux/faux-1', 'faux-1', undefined],
    [api, 'faux/faux-1:high', 'faux-1', 'high'],
    [writer, 'faux/faux-2:max', 'faux-2', 'max'],
    [override, 'faux/faux-1', 'faux-1', undefined],
    [overrideSuffix, 'faux/faux-1:low', 'faux-1', 'low'],
    [inherited.id, 'faux/faux-2:max', 'faux-2', 'max'],
    [childOverride.id, 'faux/faux-1', 'faux-1', undefined],
    [agentDefault.id, 'faux/faux-2', 'faux-2', undefined],
  ] as const) {
    const session = loadSession(id);
    assert.equal(session.model, reference);
    assert.equal('thinking' in session, false);
    let request: [string, string, ThinkingLevel | undefined] | undefined;
    faux.setResponses([
      (_, options, _state, actual) => {
        assert.ok(options?.sessionId);
        request = [actual.id, options.sessionId, options.reasoning];
        return fauxAssistantMessage('answer');
      },
    ]);
    await (await freshAgent(session)).prompt('question');
    assert.deepEqual(request, [model, id, thinking]);
  }
});

test('agent cache retention validates, persists and stays with its own agent', async (t) => {
  const { env, agentDir, json } = localHome(t);
  const agentFile = join(agentDir, 'cached.md');
  const options = { agent: 'cached', cwd: env.HOME, model: 'faux/faux-1' };
  for (const cacheRetention of ['none', 'short', 'long'] as const) {
    writeFileSync(agentFile, `---\ncacheRetention: ${cacheRetention}\n---\nCached.`);
    assert.equal((await sessionConfig(options)).cacheRetention, cacheRetention);
  }

  writeFileSync(agentFile, '---\nmodel: faux/faux-1\ncacheRetention: long\n---\nCached.');
  const parent = await createSession({ agent: 'cached', cwd: env.HOME, title: 'Cached' });
  assert.equal(parent.cacheRetention, 'long');
  assert.equal(json(parent.id, 'meta').cacheRetention, 'long');
  const child = await createSession({}, parent);
  assert.ok(!Object.hasOwn(child, 'cacheRetention'));
  assert.ok(!Object.hasOwn(json(child.id, 'meta'), 'cacheRetention'));

  writeFileSync(agentFile, '---\nmodel: faux/faux-2\ncacheRetention: short\n---\nChanged.');
  env.PI_CACHE_RETENTION = 'long';
  const calls = script(faux, () => fauxAssistantMessage('answer'));
  await (await freshAgent(loadSession(parent.id))).prompt('saved');
  await (await freshAgent(loadSession(child.id))).prompt('child');
  assert.equal(
    (
      await run(
        await sessionConfig({ agent: 'cached', cwd: env.HOME }),
        'one-off',
        await loadRuntime(),
      )
    ).text,
    'answer',
  );
  assert.deepEqual(
    calls.map((call) => call.cacheRetention),
    ['long', undefined, 'short'],
  );

  writeFileSync(agentFile, '---\ncacheRetention: 1h\n---\nInvalid.');
  await assert.rejects(sessionConfig(options), /Agent cacheRetention must be none, short or long/);
});

test('--cwd selects local agents and child sessions inherit the parent cwd but default to default agent', async (t) => {
  const { env, cli, ok, json } = localHome(t);
  const { nested } = gitProject(env.HOME);
  writeAgent(nested, 'local-agent', '---\ntools: []\n---\nLocal prompt');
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
  const directPrompt = json(direct, 'meta').systemPrompt;
  assert.ok(directPrompt.startsWith(withEnvironment('Local prompt', nested)));
  assert.equal(json(direct, 'meta').cwd, json(parent, 'meta').cwd);
  const date = /date: (\d{4}-\d{2}-\d{2})/.exec(directPrompt)?.[1];
  assert.ok(date);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${date}T12:00:00`).getTime() });
  const child = await createSession({ agent: 'local-agent' }, loadSession(parent));
  assert.equal(child.agent, 'local-agent');
  assert.ok(child.systemPrompt.startsWith(`${directPrompt}\n\n`));
  assert.equal(child.cwd, json(parent, 'meta').cwd);
  assert.equal((await createSession({}, loadSession(parent))).agent, 'default');
});

test('message_end commits full tool data and replays under a single role baseline', async (t) => {
  const { extension, agentDir, ok, messages } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const agentFile = join(agentDir, 'tester.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-1\ntools: [echo]\n---\nOriginal prompt');
  extension(
    'echo.mjs',
    `export default api => api.registerTool({
    name: 'echo', label: 'Echo', description: 'Return text',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async (_, args) => ({ content: [{type: 'text', text: args.text}], details: { done: true } }),
  })`,
  );
  const id = ok(['new', '--agent', 'tester']).trim();
  writeFileSync(agentFile, 'Changed prompt');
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
  const id = ok(['new', '--model', 'faux/faux-1', '--title', 'Thinking']).trim();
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

test('a missing session error keeps its message and isMissing recognises its code', async (t) => {
  localHome(t);
  const id = '00000000-0000-0000-0000-000000000000';
  for (const load of [async () => loadSession(id), () => readSession(id)]) {
    await assert.rejects(load, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, `Unknown session: ${id}`);
      assert.equal(isMissing(error), true);
      return true;
    });
  }
});
