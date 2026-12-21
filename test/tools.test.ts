import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fauxToolCall, type ToolCall } from '@earendil-works/pi-ai';
import type { SessionMessage } from '../src/session.ts';
import { home, until } from './home.ts';

const call = (name: string, args: ToolCall['arguments']) =>
  JSON.stringify(fauxToolCall(name, args));
const bash = (command: string) => call('bash', { command });
const delegate = (task: string) => call('delegate', { task });

function text(message: SessionMessage | undefined) {
  assert.ok(message && typeof message.content !== 'string');
  const block = message.content[0];
  assert.equal(block.type, 'text');
  return block.text;
}

function setup(t: TestContext) {
  const h = home(t);
  const { env } = h;
  env.NODE_OPTIONS = `--import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  env.SLOPQ_MODEL = 'faux/faux-1';
  return h;
}

test('XDG tools register, but project extensions and unlisted tools stay unavailable', (t) => {
  const { env, roles, cli, ok } = setup(t);
  const extensions = join(env.XDG_CONFIG_HOME, 'slopq/extensions');
  mkdirSync(extensions);
  writeFileSync(
    join(extensions, 'where.mjs'),
    `export default api => api.registerTool({
    name: 'where', label: 'Where', description: 'Show role and cwd', parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: api.session.role + ':' + api.session.cwd }] }; }
  })`,
  );
  writeFileSync(join(roles, 'tester.md'), '---\ntools: [where]\n---\nTest');
  assert.equal(ok(['run', 'tester', call('where', {})]), `tester:${env.HOME}\n`);
  assert.match(ok(['run', 'default', call('where', {})]), /Tool where not found/);
  assert.match(ok(['run', 'orchestrator', bash('touch unexpected')]), /Tool bash not found/);
  assert.ok(!existsSync(join(env.HOME, 'unexpected')));
  assert.match(ok(['run', 'worker', delegate('work')]), /Tool delegate not found/);
  assert.match(ok(['run', 'orchestrator', delegate('work')]), /requires a persistent session/);
  assert.equal(ok(['ls']), '');
  mkdirSync(join(env.HOME, 'extensions'));
  writeFileSync(join(env.HOME, 'extensions/local.mjs'), 'throw new Error("project code ran")');
  writeFileSync(join(roles, 'tester.md'), '---\ntools: [local]\n---');
  assert.match(cli(['run', 'tester', 'x']).stderr, /Unknown tool: local/);
  writeFileSync(join(roles, 'tester.md'), '---\ntools: [../local]\n---');
  assert.match(cli(['new', 'tester']).stderr, /Role tools/);
});

test('worker bash limits environment and output, respects cwd and surfaces errors', (t) => {
  const { env, ok } = setup(t);
  env.OPENAI_API_KEY = env.OTHER_SECRET = 'sentinel';
  env.BASH_ENV = join(env.HOME, 'profile');
  writeFileSync(env.BASH_ENV, 'echo profile-loaded');
  env.LANG = 'C';
  env.TERM = 'dumb';
  env.TMPDIR = env.HOME;
  const result = ok(['run', 'worker', '--cwd', 'config', bash('pwd; env')]);
  assert.equal(result.split('\n')[0], env.XDG_CONFIG_HOME);
  assert.doesNotMatch(result, /sentinel|profile-loaded|BASH_ENV|NODE_OPTIONS|XDG_/);
  for (const key of ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR'])
    assert.ok(result.includes(`${key}=${env[key]}\n`));
  const failed = ok(['run', 'worker', bash("printf '%50000s' x >&2; exit 23")]);
  assert.match(failed, /^Bash exited with 23\n +\n\[output truncated\]\n$/);
  assert.ok(failed.length < 33000);
});

test('interrupt kills the bash group even after the shell exits with a child holding pipes', async (t) => {
  const { env, ok, idle, events, messages } = setup(t);
  const parent = ok(['new', 'orchestrator']).trim();
  const pidFile = join(env.HOME, 'pids');
  const task = bash(`(trap '' TERM; exec sleep 15) & echo "$$ $!" > pids; exit 0`);
  ok(['send', parent, delegate(task)]);
  await idle(parent);
  const id = text(messages(parent).at(-1));
  await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').includes('\n'));
  const [shell, child] = readFileSync(pidFile, 'utf8').trim().split(' ');
  await until(() => !existsSync(`/proc/${shell}`));
  assert.ok(existsSync(`/proc/${child}`));
  ok(['interrupt', id]);
  await idle(id);
  await until(() => !existsSync(`/proc/${child}`));
  const end = events(id).find((event) => event.type === 'tool_execution_end');
  assert.ok(end);
  assert.equal(end.isError, true);
  assert.ok(end.error);
  assert.match(end.error, /cancelled/);
  const last = events(id).at(-1);
  assert.equal(last?.type, 'run_end');
  assert.equal(last.stopReason, 'aborted');
  await idle(parent);
  assert.equal(text(messages(parent).at(-2)), `[worker ${id} aborted]`);
});

test('delegate returns before completion; only the short worker result wakes the idle parent once', async (t) => {
  const { env, roles, ok, idle, messages, events, json } = setup(t);
  writeFileSync(join(roles, 'worker.md'), '---\nmodel: faux/faux-2\ntools: [bash]\n---\nWork.');
  const parent = ok(['new', 'orchestrator', '--dir', 'config', '--thinking', 'xhigh']).trim();
  env.SLOPQ_THINKING = 'low';
  ok(['send', parent, 'parent private']);
  await idle(parent);
  ok(['send', parent, delegate('assigned task')]);
  await idle(parent);
  const id = text(messages(parent).at(-1));
  await until(() => existsSync(join(env.HOME, 'ready')));
  assert.equal(json(id, 'status').state, 'running');
  assert.deepEqual(json(id, 'meta'), {
    parentId: parent,
    role: 'worker',
    systemPrompt: 'Work.',
    tools: ['bash'],
    cwd: env.HOME,
    dirs: [env.XDG_CONFIG_HOME],
    model: 'faux/faux-2',
    thinking: 'xhigh',
  });
  writeFileSync(join(env.HOME, 'release'), '');
  await idle(id);
  await idle(parent);
  const worker = messages(id);
  assert.deepEqual(
    worker.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.equal(text(worker[0]), 'assigned task');
  assert.equal(worker[1].role, 'assistant');
  assert.equal(worker[1].model, 'faux-2');
  assert.equal(worker[1].thinkingLevel, 'xhigh');
  const reply = messages(parent).at(-1);
  assert.equal(reply?.role, 'assistant');
  assert.equal(reply.model, 'faux-1');
  assert.doesNotMatch(JSON.stringify(worker), /parent private/);
  assert.doesNotMatch(JSON.stringify(messages(parent)), /worker private/);
  const report = `[worker ${id} stop] done${'.'.repeat(1996)}…`;
  assert.deepEqual(messages(parent).slice(-2).map(text), [report, 'ack']);
  assert.equal(events(parent).filter((e) => e.type === 'run_start').length, 3);
  ok(['send', id, 'ordinary message']);
  await idle(id);
  await idle(parent);
  assert.equal(events(parent).filter((e) => e.type === 'user').length, 3);
  assert.equal(messages(id).length, 4);
});

test('the final worker result steers a busy parent once without cancelling bash', async (t) => {
  const { env, roles, ok, idle, messages, events, json, pending } = setup(t);
  const file = (name: string) => join(env.HOME, name);
  const wait = (name: string) => until(() => existsSync(file(name)));
  writeFileSync(join(roles, 'tester.md'), '---\ntools: [delegate, bash]\n---\nTest.');
  writeFileSync(join(roles, 'worker.md'), '---\nthinking: off\ntools: [bash]\n---\nWork.');
  env.SLOPQ_THINKING = 'medium';
  const parent = ok(['new', 'tester', '--model', 'faux/faux-2']).trim();
  ok(['send', parent, delegate('assigned task')]);
  await idle(parent);
  const initial = messages(parent);
  const id = text(initial.at(-1));
  const task = bash(`touch parent-ready
    for i in {1..500}; do
      if [[ -e parent-release ]]; then printf finished; exit 0; fi
      sleep 0.02
    done
    exit 1`);
  let requestId: string;
  try {
    await wait('ready');
    assert.equal(json(id, 'meta').model, 'faux/faux-2');
    assert.equal(json(id, 'meta').thinking, 'off');
    const steer = ok(['send', id, bash('printf corrected')]).trim();
    await wait(`steer-${steer}`);
    ok(['send', parent, task]);
    await wait('parent-ready');
    writeFileSync(file('release'), '');
    await until(() => pending(parent).length);
    [requestId] = pending(parent);
    await wait(`steer-${requestId}`);
    assert.deepEqual(pending(parent), [requestId]);
  } finally {
    writeFileSync(file('release'), '');
    writeFileSync(file('parent-release'), '');
    await idle(id);
    await idle(parent);
  }
  assert.equal(events(id).filter((e) => e.type === 'run_start').length, 1);
  assert.equal(text(messages(id).at(-1)), 'corrected');
  assert.equal(events(parent).filter((e) => e.type === 'run_start').length, 2);
  const history = messages(parent).slice(initial.length);
  const report = history.at(-2);
  assert.equal(report?.role, 'user');
  assert.equal(report.requestId, requestId);
  assert.deepEqual(
    history.map((m) => {
      const first = m.content[0];
      assert.ok(typeof first !== 'string');
      return [m.role, first.type === 'toolCall' ? first.name : text(m)];
    }),
    [
      ['user', task],
      ['assistant', 'bash'],
      ['toolResult', 'finished'],
      ['user', `[worker ${id} stop] corrected`],
      ['assistant', 'ack'],
    ],
  );
});

test('failed worker reports status without presenting a partial answer as success', async (t) => {
  const { ok, idle, messages, events } = setup(t);
  const parent = ok(['new', 'orchestrator']).trim();
  ok(['send', parent, delegate('fail')]);
  // The worker can report immediately, so don't probe the parent's lock yet.
  await until(() => messages(parent).some((m) => m.role === 'toolResult'));
  const id = text(messages(parent).find((m) => m.role === 'toolResult'));
  await idle(id);
  await idle(parent);
  assert.equal(events(id).find((e) => e.type === 'error')?.message, 'failed');
  assert.equal(text(messages(parent).at(-2)), `[worker ${id} error]`);
});
