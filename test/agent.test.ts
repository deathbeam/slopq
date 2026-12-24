import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { listAgents } from '../src/project.ts';
import { sessionConfig } from '../src/session.ts';
import { gitProject, home, localHome, withEnvironment, writeAgent } from './home.ts';

test('agent metadata validates optional matching name and nonempty description without storing it', (t) => {
  const { cli, ok, agentDir, json } = home(t);
  writeFileSync(join(agentDir, 'good.md'), '---\nname: good\ndescription: Good agent\n---\nPrompt');
  const id = ok(['new', '--agent', 'good', '--model', 'faux/faux-1']).trim();
  const meta = json(id, 'meta');
  assert.deepEqual(meta.tools, []);
  assert.equal(meta.systemPrompt, withEnvironment('Prompt', meta.cwd));
  assert.ok(!('name' in meta));
  assert.ok(!('description' in meta));
  for (const [agent, source, message] of [
    ['mismatch', '---\nname: other\ndescription: Good\n---\nPrompt', /name must match/],
    ['empty', '---\ndescription: ""\n---\nPrompt', /description must be nonempty/],
    ['blank', '---\ndescription: "  "\n---\nPrompt', /description must be nonempty/],
    ['null', '---\ndescription:\n---\nPrompt', /description must be nonempty/],
    ['list', '---\ndescription: [a]\n---\nPrompt', /description must be nonempty/],
  ] as const) {
    writeFileSync(join(agentDir, `${agent}.md`), source);
    const result = cli(['new', '--agent', agent, '--model', 'faux/faux-1']);
    assert.equal(result.status, 1, agent);
    assert.match(result.stderr, message);
  }
});

test('agent discovery uses shared overrides, skips malformed agents and never falls back to bundled', (t) => {
  const { env, agentDir } = localHome(t);
  writeFileSync(
    join(agentDir, 'alpha.md'),
    '---\nname: alpha\ndescription: Alpha agent\n---\nSecret alpha prompt',
  );
  writeFileSync(join(agentDir, 'plain.md'), '---\ntools: [bash]\n---\nSecret plain prompt');
  writeFileSync(join(agentDir, 'broken.md'), '---\nname: wrong\ndescription: Broken\n---\nSecret');
  writeFileSync(join(agentDir, 'empty.md'), '---\ndescription: " "\n---\nSecret');
  writeFileSync(join(agentDir, 'worker.md'), '---\nname: wrong\ndescription: Broken\n---\nSecret');
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\ndescription: Override\ntools: [bash]\n---\nSecret override prompt',
  );
  const found = listAgents(env.HOME);
  assert.deepEqual(
    found.find((agent) => agent.id === 'alpha'),
    {
      id: 'alpha',
      description: 'Alpha agent',
      tools: [],
      path: join(agentDir, 'alpha.md'),
    },
  );
  assert.deepEqual(
    found.find((agent) => agent.id === 'orchestrator'),
    {
      id: 'orchestrator',
      description: 'Override',
      tools: ['bash'],
      path: join(agentDir, 'orchestrator.md'),
    },
  );
  assert.equal(found.find((agent) => agent.id === 'plain')?.description, undefined);
  for (const id of ['worker', 'broken', 'empty'])
    assert.ok(!found.some((agent) => agent.id === id), id);
});

test('agent lookup uses the Git root through cwd for .git directories and files', (t) => {
  const { env } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const outer = join(env.HOME, 'outer');
  const repo = join(outer, 'repo');
  const nested = join(repo, 'a', 'b');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeAgent(outer, 'outside', 'Outside prompt');
  writeAgent(repo, 'root-agent', 'Root prompt');
  writeAgent(join(repo, 'a'), 'middle-agent', 'Middle prompt');
  writeAgent(nested, 'leaf-agent', 'Leaf prompt');
  for (const [id, prompt] of [
    ['root-agent', 'Root prompt'],
    ['middle-agent', 'Middle prompt'],
    ['leaf-agent', 'Leaf prompt'],
  ] as const) {
    assert.equal(
      sessionConfig({ model: 'faux/faux-1', agent: id, cwd: nested }).systemPrompt,
      withEnvironment(prompt, nested),
    );
  }
  assert.throws(
    () => sessionConfig({ model: 'faux/faux-1', agent: 'outside', cwd: nested }),
    /Unknown agent/,
  );
  const listed = listAgents(nested).map((agent) => agent.id);
  assert.ok(listed.includes('root-agent'));
  assert.ok(listed.includes('middle-agent'));
  assert.ok(listed.includes('leaf-agent'));
  assert.ok(!listed.includes('outside'));

  const worktree = join(outer, 'worktree');
  const worktreeNested = join(worktree, 'x', 'y');
  mkdirSync(worktreeNested, { recursive: true });
  writeFileSync(join(worktree, '.git'), 'gitdir: /somewhere\n');
  writeAgent(outer, 'file-outside', 'File outside');
  writeAgent(worktree, 'file-root', 'File root prompt');
  writeAgent(worktreeNested, 'file-leaf', 'File leaf prompt');
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'file-root', cwd: worktreeNested }).systemPrompt,
    withEnvironment('File root prompt', worktreeNested),
  );
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'file-leaf', cwd: worktreeNested }).systemPrompt,
    withEnvironment('File leaf prompt', worktreeNested),
  );
  assert.throws(
    () => sessionConfig({ model: 'faux/faux-1', agent: 'file-outside', cwd: worktreeNested }),
    /Unknown agent/,
  );
  assert.ok(listAgents(worktreeNested).some((agent) => agent.id === 'file-root'));
  assert.ok(!listAgents(worktreeNested).some((agent) => agent.id === 'file-outside'));
});

test('agent lookup without Git uses only cwd and ignores parent .agents', (t) => {
  const { env } = localHome(t);
  const parent = join(env.HOME, 'plain', 'parent');
  const child = join(parent, 'child');
  mkdirSync(child, { recursive: true });
  writeAgent(parent, 'parent-only', 'Parent prompt');
  writeAgent(child, 'child-only', 'Child prompt');
  assert.throws(
    () => sessionConfig({ model: 'faux/faux-1', agent: 'parent-only', cwd: child }),
    /Unknown agent/,
  );
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'child-only', cwd: child }).systemPrompt,
    withEnvironment('Child prompt', child),
  );
  const listed = listAgents(child).map((agent) => agent.id);
  assert.ok(listed.includes('child-only'));
  assert.ok(!listed.includes('parent-only'));
});

test('agent lookup precedence is nearest local, parent project, global, then bundled', (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const { project, nested } = gitProject(env.HOME);
  function prompt(cwd: string) {
    return sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd }).systemPrompt;
  }
  assert.match(prompt(nested), /You are a delegated coding agent/);
  writeFileSync(join(agentDir, 'worker.md'), '---\ndescription: Global worker\n---\nGlobal prompt');
  assert.equal(prompt(nested), withEnvironment('Global prompt', nested));
  writeAgent(project, 'worker', '---\ndescription: Root worker\n---\nRoot prompt');
  assert.equal(prompt(nested), withEnvironment('Root prompt', nested));
  writeAgent(nested, 'worker', '---\ndescription: Leaf worker\n---\nLeaf prompt');
  assert.equal(prompt(nested), withEnvironment('Leaf prompt', nested));
  assert.equal(
    listAgents(nested).find((agent) => agent.id === 'worker')?.description,
    'Leaf worker',
  );
});

test('malformed nearer agents mask lower-priority copies for selection and listing', (t) => {
  const { env, agentDir } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  writeFileSync(join(agentDir, 'worker.md'), '---\ndescription: Global worker\n---\nGlobal prompt');
  writeAgent(project, 'worker', '---\nname: wrong\n---\nBroken');
  assert.throws(
    () => sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd: nested }),
    /name must match/,
  );
  assert.equal(
    listAgents(nested).find((agent) => agent.id === 'worker'),
    undefined,
  );
  writeFileSync(join(agentDir, 'orchestrator.md'), '---\nname: wrong\n---\nBroken');
  assert.throws(
    () => sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: nested }),
    /name must match/,
  );
  assert.equal(
    listAgents(nested).find((agent) => agent.id === 'orchestrator'),
    undefined,
  );
});

test('old XDG agent directory is ignored', (t) => {
  const { env } = localHome(t);
  const legacy = join(env.XDG_CONFIG_HOME, 'slopq', 'agents');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'legacy.md'), 'Legacy prompt');
  writeFileSync(
    join(legacy, 'worker.md'),
    '---\ndescription: Legacy worker\n---\nLegacy worker prompt',
  );
  assert.throws(
    () => sessionConfig({ model: 'faux/faux-1', agent: 'legacy', cwd: env.HOME }),
    /Unknown agent/,
  );
  assert.ok(!listAgents(env.HOME).some((agent) => agent.id === 'legacy'));
  assert.match(
    sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd: env.HOME }).systemPrompt,
    /You are a delegated coding agent/,
  );
});

test('regular .agents files do not break agent discovery', (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  writeFileSync(join(agentDir, 'shared.md'), 'Shared prompt');
  const agentsFile = join(env.HOME, 'agents-file');
  const agentsDirFile = join(env.HOME, 'agents-dir-file');
  mkdirSync(agentsFile);
  mkdirSync(join(agentsDirFile, '.agents'), { recursive: true });
  writeFileSync(join(agentsFile, '.agents'), 'not a directory');
  writeFileSync(join(agentsDirFile, '.agents', 'agents'), 'not a directory');
  for (const cwd of [agentsFile, agentsDirFile]) {
    assert.equal(
      sessionConfig({ model: 'faux/faux-1', agent: 'shared', cwd }).systemPrompt,
      withEnvironment('Shared prompt', cwd),
    );
    assert.match(
      sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd }).systemPrompt,
      /You are a delegated coding agent/,
    );
    assert.ok(listAgents(cwd).some((agent) => agent.id === 'shared'));
  }
});

test('non-file agent entries fail directly, are omitted from listings and mask lower copies', (t) => {
  const { env, agentDir } = localHome(t);
  for (const id of ['fifo-agent', 'link-agent', 'device-agent']) {
    writeFileSync(join(agentDir, `${id}.md`), `Lower ${id} prompt`);
  }
  writeFileSync(join(agentDir, 'lower-agent.md'), 'Lower prompt');
  const project = join(env.HOME, 'project');
  const localAgents = join(project, '.agents', 'agents');
  mkdirSync(localAgents, { recursive: true });
  const fifo = join(localAgents, 'fifo-agent.md');
  const fifoTarget = join(env.HOME, 'target-fifo');
  for (const path of [fifo, fifoTarget]) {
    const made = spawnSync('mkfifo', [path], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
  }
  symlinkSync(fifoTarget, join(localAgents, 'link-agent.md'));
  symlinkSync('/dev/null', join(localAgents, 'device-agent.md'));
  const source = new URL('../src/session.ts', import.meta.url).href;
  const contextSource = new URL('../src/project.ts', import.meta.url).href;
  const script = `
    import { listAgents } from ${JSON.stringify(contextSource)};
    import { sessionConfig } from ${JSON.stringify(source)};
    const cwd = process.env.SLOPQ_TEST_CWD;
    const errors = [];
    for (const agent of ['fifo-agent', 'link-agent', 'device-agent']) {
      try { sessionConfig({ agent, cwd, model: 'faux/faux-1' }); } catch (error) { errors.push(error.message); }
    }
    const listed = listAgents(cwd).map((agent) => agent.id);
    const bundled = sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd }).systemPrompt;
    console.log(JSON.stringify({ errors, listed, bundled }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...env, SLOPQ_TEST_CWD: project },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.errors.length, 3);
  for (const error of result.errors) assert.match(error, /not a file/);
  for (const id of ['fifo-agent', 'link-agent', 'device-agent']) {
    assert.ok(!result.listed.includes(id));
  }
  assert.ok(result.listed.includes('lower-agent'));
  assert.match(result.bundled, /You are a delegated coding agent/);
});
