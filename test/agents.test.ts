import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { listAgents, readAgent, readMarkdown } from '../packages/cli/src/agents.ts';
import { createSlopq } from '../packages/cli/src/api.ts';
import { getRuntime } from '../packages/cli/src/extensions.ts';
import { loadSession, sessionConfig } from '../packages/cli/src/session.ts';
import { oneLine, sanitizeText } from '../packages/cli/src/text.ts';
import { freshAgent } from './support/agent.ts';
import { faux } from './support/faux.ts';
import {
  agentsGuidance,
  bin,
  expectedPrompt,
  freshRuntime,
  gitProject,
  home,
  localHome,
  reverseReadDir,
  scriptSync,
  shippedSkill,
  skillAt,
  skillsGuidance,
  until,
  writeAgent,
  writeAgents,
  writeSkill,
} from './support/home.ts';
import { installExtensionPackages } from './support/packages.ts';
import { toolHome } from './support/tool-helpers.ts';

function withShippedSkill(env: { XDG_CONFIG_HOME: string }, prompt: string, cwd: string) {
  return expectedPrompt(prompt, cwd, { skills: [shippedSkill(env)] });
}

function agentAt(root: string, folder: string, id: string, description = id) {
  const dir = join(root, '.agents', 'agents', folder);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.md`);
  writeFileSync(
    path,
    `---\nname: ${id}\ndescription: ${description}\ntools: []\n---\n${description} prompt`,
  );
  return path;
}

function installAgentPackages(
  env: { XDG_CONFIG_HOME: string },
  packages: [string, Record<string, string>][],
) {
  const root = join(env.XDG_CONFIG_HOME, 'slopq/packages');
  const dependencies: Record<string, string> = {};
  mkdirSync(root, { recursive: true });
  for (const [name, agents] of packages) {
    dependencies[name] = '1.0.0';
    const dir = join(root, 'node_modules', ...name.split('/'));
    mkdirSync(join(dir, 'agents'), { recursive: true });
    for (const [id, source] of Object.entries(agents))
      writeFileSync(join(dir, 'agents', `${id}.md`), source);
  }
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({ private: true, dependencies }, null, 2)}\n`,
  );
}

test('new and restarted sessions keep stored prompts after edits while run snapshots fresh', async (t) => {
  const { env, ok, json } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'AGENTS.md'), 'Old rules');
  const id = ok(['new', '--cwd', project, '--model', 'faux/faux-1']).trim();
  const saved = json(id, 'meta').systemPrompt;
  assert.ok(saved.includes('Old rules'));
  writeFileSync(join(project, 'AGENTS.md'), 'New rules');
  assert.equal(json(id, 'meta').systemPrompt, saved);
  assert.equal(loadSession(id).systemPrompt, saved);
  let sent = '';
  faux.setResponses([
    (context) => {
      sent = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage('ok');
    },
  ]);
  await (await freshAgent(loadSession(id))).prompt('question');
  assert.equal(sent, saved);
  assert.ok(!sent.includes('New rules'));
  t.mock.timers.setTime(new Date(2026, 0, 3, 12).getTime());
  faux.setResponses([
    (context) => {
      sent = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage('ok');
    },
  ]);
  await (await freshAgent(loadSession(id))).prompt('next day');
  assert.equal(sent, saved);
  assert.equal(json(id, 'meta').systemPrompt, saved);
  faux.setResponses([
    (context) => {
      sent = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage('ok');
    },
  ]);
  await createSlopq().run('question', { cwd: project, model: 'faux/faux-1' });
  assert.equal(sent, (await sessionConfig({ model: 'faux/faux-1', cwd: project })).systemPrompt);
  assert.ok(sent.includes('New rules'));
  assert.ok(!sent.includes('Old rules'));
});

test('children from the worker tool snapshot current AGENTS.md while the parent keeps its saved prompt', async (t) => {
  const { env, ok, idle, messages, json } = toolHome(t);
  writeAgent(
    env.HOME,
    'delegator',
    '---\ndescription: Delegator\ntools: [worker]\n---\nDelegator prompt',
  );
  const { project, nested } = gitProject(env.HOME);
  writeFileSync(join(project, 'AGENTS.md'), 'Old root rules');
  const parent = ok([
    'new',
    '--agent',
    'delegator',
    '--cwd',
    nested,
    '--model',
    'faux/faux-1',
  ]).trim();
  const parentPrompt = json(parent, 'meta').systemPrompt;
  assert.ok(parentPrompt.includes('Old root rules'));
  writeFileSync(join(project, 'AGENTS.md'), 'New root rules');
  writeFileSync(join(nested, 'AGENTS.md'), 'New nested rules');
  ok([
    'send',
    parent,
    JSON.stringify(fauxToolCall('worker', { task: 'assigned task', model: 'faux/faux-1' })),
  ]);
  await idle(parent);
  const reply = messages(parent).at(-1);
  assert.ok(reply && typeof reply.content !== 'string');
  const block = reply.content.find((entry) => entry.type === 'text');
  assert.ok(block && block.type === 'text');
  const id = block.text;
  const meta = json(id, 'meta');
  assert.ok(meta.systemPrompt.includes('New root rules'));
  assert.ok(meta.systemPrompt.includes('New nested rules'));
  assert.ok(!meta.systemPrompt.includes('Old root rules'));
  assert.equal(json(parent, 'meta').systemPrompt, parentPrompt);
  await until(() => existsSync(join(meta.cwd, 'ready')));
  writeFileSync(join(meta.cwd, 'release'), '');
  await idle(id);
  await idle(parent);
});

test('appends sorted agent and skill catalogs with raw descriptions for gated tools', async (t) => {
  const { env, agentDir } = localHome(t, { packages: false });
  installExtensionPackages(env, ['bash', 'worker', 'environment', 'skills']);
  for (const { id } of listAgents(env.HOME))
    writeAgent(env.HOME, id, '---\ntools: []\n---\nHidden');
  const project = join(env.HOME, 'proj&<>');
  mkdirSync(project);
  writeAgents(project, 'Project rules');
  writeFileSync(
    join(agentDir, 'caller.md'),
    '---\nname: caller\ndescription: Caller agent\ntools: [bash, worker]\n---\nCaller prompt',
  );
  writeFileSync(
    join(agentDir, 'B.md'),
    '---\nname: B\ndescription: \'Beta & <agent> "quoted"\'\ntools: []\n---\nSECRET AGENT BODY B',
  );
  writeFileSync(
    join(agentDir, 'a.md'),
    '---\nname: a\ndescription: |\n  Alpha & <agent>\n  second   line\ntools: []\n---\nSECRET AGENT BODY A',
  );
  writeFileSync(
    join(agentDir, 'default.md'),
    '---\nname: default\ndescription: Default helper\ntools: []\n---\nSECRET DEFAULT BODY',
  );
  writeFileSync(
    join(agentDir, 'delegator.md'),
    '---\nname: delegator\ndescription: Can delegate\ntools: [worker]\n---\nSECRET DELEGATOR BODY',
  );
  writeFileSync(join(agentDir, 'no-tools.md'), '---\nname: no-tools\ntools: []\n---\nNo tools');
  writeSkill(
    project,
    'B',
    '---\nname: B\ndescription: \'Skill B "quoted"\'\n---\nSECRET SKILL BODY B',
  );
  writeSkill(project, 'a', "---\nname: a\ndescription: 'Skill & <a>'\n---\nSECRET SKILL BODY A");
  writeSkill(
    project,
    's&<>',
    "---\nname: 's&<>'\ndescription: 'Special & <skill>'\n---\nSECRET SKILL BODY S",
  );
  const prompt = (
    await sessionConfig({
      model: 'faux/faux-1',
      agent: 'caller',
      cwd: project,
    })
  ).systemPrompt;
  assert.ok(prompt.startsWith('Caller prompt\n\n<environment>'));
  assert.ok(
    prompt.includes(
      `<instructions source="${join(project, 'AGENTS.md')}">\nProject rules\n</instructions>`,
    ),
  );
  assert.ok(prompt.includes(skillsGuidance));
  assert.ok(prompt.includes(agentsGuidance));
  assert.ok(prompt.indexOf(skillsGuidance) < prompt.indexOf(agentsGuidance));
  const skills = prompt.slice(prompt.indexOf(skillsGuidance), prompt.indexOf(agentsGuidance));
  assert.ok(skills.includes('<name>B</name>\n<description>Skill B "quoted"</description>'));
  assert.ok(skills.includes('<name>a</name>\n<description>Skill & <a></description>'));
  assert.ok(skills.includes('<name>s&<></name>\n<description>Special & <skill></description>'));
  assert.ok(skills.indexOf('<name>B</name>') < skills.indexOf('<name>a</name>'));
  const agents = prompt.slice(prompt.indexOf(agentsGuidance));
  assert.ok(agents.includes('<name>B</name>\n<description>Beta & <agent> "quoted"</description>'));
  assert.ok(
    agents.includes('<name>a</name>\n<description>Alpha & <agent>\nsecond   line</description>'),
  );
  assert.ok(agents.includes('<name>default</name>\n<description>Default helper</description>'));
  assert.ok(
    agents.includes(
      '<name>delegator</name>\n<description>Can delegate</description>\n<tools>worker</tools>',
    ),
  );
  assert.ok(agents.indexOf('<name>B</name>') < agents.indexOf('<name>a</name>'));
  assert.doesNotMatch(
    prompt,
    /SECRET AGENT BODY|SECRET SKILL BODY|SECRET DEFAULT BODY|SECRET DELEGATOR BODY/,
  );
  assert.ok(!agents.includes('<name>caller</name>'));
  assert.ok(!agents.includes('<name>worker</name>'));
  const noTools = (
    await sessionConfig({
      model: 'faux/faux-1',
      agent: 'no-tools',
      cwd: project,
    })
  ).systemPrompt;
  assert.ok(noTools.includes('<instructions source='));
  assert.ok(!noTools.includes(agentsGuidance));
  assert.ok(noTools.includes(skillsGuidance));
  assert.ok(!noTools.includes('<available_agents>'));
  assert.ok(noTools.includes('<available_skills>'));
});

test('skills are always listed and the agent catalog is gated by worker', async (t) => {
  const { env, agentDir } = localHome(t);
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  writeSkill(
    cwd,
    'listed-skill',
    '---\nname: listed-skill\ndescription: Listed skill\n---\nSecret',
  );
  for (const [agent, tools, hasAgents] of [
    ['bash-only', 'bash', false],
    ['worker-only', 'worker', true],
  ] as const) {
    writeFileSync(
      join(agentDir, `${agent}.md`),
      `---\nname: ${agent}\ntools: [${tools}]\n---\n${agent} prompt`,
    );
    const prompt = (await sessionConfig({ model: 'faux/faux-1', agent, cwd })).systemPrompt;
    assert.ok(prompt.includes(skillsGuidance), agent);
    assert.ok(prompt.includes('<available_skills>'), agent);
    assert.equal(prompt.includes(agentsGuidance), hasAgents, agent);
    assert.equal(prompt.includes('<available_agents>'), hasAgents, agent);
  }
});

test('recursive loading skips dot-folders and node_modules', async (t) => {
  const { env, agentDir } = localHome(t);
  const project = join(env.HOME, 'project');
  writeFileSync(join(agentDir, 'probe.md'), '---\ntools: [bash]\n---\nProbe');
  skillAt(project, '.hidden', '.hidden');
  skillAt(project, 'node_modules', 'node_modules');
  skillAt(project, 'visible/.hidden/nested-hidden-skill', 'nested-hidden-skill');
  skillAt(project, 'visible/node_modules/nested-module-skill', 'nested-module-skill');
  agentAt(project, '.hidden', 'hidden-agent');
  agentAt(project, 'node_modules', 'module-agent');
  agentAt(project, 'visible/.hidden', 'nested-hidden-agent');
  agentAt(project, 'visible/node_modules', 'nested-module-agent');
  const skillPath = skillAt(project, 'visible/visible-skill', 'visible-skill');
  const agentPath = agentAt(project, 'visible', 'visible-agent');
  const scope = createSlopq();
  assert.equal(
    await scope.prompt({ agent: 'probe', cwd: project }),
    expectedPrompt('Probe', project, {
      skills: [
        shippedSkill(env),
        { id: 'visible-skill', description: 'visible-skill', path: skillPath },
      ],
    }),
  );
  const agents = await scope.agents({ cwd: project });
  assert.equal(agents.find((agent) => agent.id === 'visible-agent')?.path, agentPath);
  for (const id of ['hidden-agent', 'module-agent', 'nested-hidden-agent', 'nested-module-agent'])
    assert.ok(!agents.some((agent) => agent.id === id), id);
});

test('bad entries are contained per entry for agents and matching errors still mask', async (t) => {
  const { env } = localHome(t);
  if (process.getuid?.() === 0) return;
  const project = join(env.HOME, 'project');
  const valid = agentAt(project, 'visible', 'a-valid', 'Valid agent');
  const agents = join(project, '.agents', 'agents');
  symlinkSync('z-loop.md', join(agents, 'z-loop.md'));
  agentAt(env.HOME, '', 'z-loop', 'Far loop');
  const denied = join(env.HOME, 'denied');
  const target = join(denied, 'target');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'file'), 'secret');
  symlinkSync(join(target, 'file'), join(agents, 'y-denied.md'));
  agentAt(env.HOME, '', 'y-denied', 'Far denied');
  reverseReadDir(t);
  chmodSync(denied, 0o000);
  try {
    const found = await createSlopq().agents({ cwd: project });
    assert.equal(found.find(({ id }) => id === 'a-valid')?.path, valid);
    assert.ok(!found.some(({ id }) => id === 'z-loop'));
    assert.ok(!found.some(({ id }) => id === 'y-denied'));
    assert.throws(() => readAgent('z-loop', project), /ELOOP/);
    assert.throws(() => readAgent('y-denied', project), /EACCES/);
    assert.equal(
      (await sessionConfig({ model: 'faux/faux-1', agent: 'a-valid', cwd: project })).systemPrompt,
      withShippedSkill(env, 'Valid agent prompt', project),
    );
  } finally {
    chmodSync(denied, 0o755);
  }
});

test('agent metadata validates optional matching name and nonempty description without storing it', async (t) => {
  const { env, cli, ok, agentDir, json } = home(t);
  writeFileSync(
    join(agentDir, 'good.md'),
    '---\nname: good\ndescription: Good agent\ntools: []\n---\nPrompt',
  );
  const id = ok(['new', '--agent', 'good', '--model', 'faux/faux-1']).trim();
  const meta = json(id, 'meta');
  assert.deepEqual(meta.tools, []);
  assert.equal(meta.systemPrompt, withShippedSkill(env, 'Prompt', meta.cwd));
  assert.ok(!('name' in meta));
  assert.ok(!('description' in meta));
  for (const [agent, source, message] of [
    ['mismatch', '---\nname: other\ndescription: Good\n---\nPrompt', /name must match/],
    ['empty', '---\ndescription: ""\n---\nPrompt', /description must be nonempty/],
    ['blank', '---\ndescription: "  "\n---\nPrompt', /description must be nonempty/],
    ['null', '---\ndescription:\n---\nPrompt', /description must be nonempty/],
    ['list', '---\ndescription: [a]\n---\nPrompt', /description must be nonempty/],
    ['model-list', '---\nmodel: [a]\n---\nPrompt', /Invalid model/],
  ] as const) {
    writeFileSync(join(agentDir, `${agent}.md`), source);
    const result = cli(['new', '--agent', agent, '--model', 'faux/faux-1']);
    assert.equal(result.status, 1, agent);
    assert.match(result.stderr, message);
  }
});

test('readOnly follows the nearest agent layer and rejects non-boolean values', (t) => {
  const { env } = localHome(t);
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  writeAgent(env.HOME, 'inherited', '---\nreadOnly: true\ntools: []\n---\nFar');
  writeAgent(project, 'inherited', '---\ntools: []\n---\nNear');
  assert.equal(readAgent('inherited', project).agent.readOnly, true);

  writeAgent(env.HOME, 'disabled', '---\nreadOnly: true\ntools: []\n---\nFar');
  writeAgent(project, 'disabled', '---\nreadOnly: false\ntools: []\n---\nNear');
  assert.equal(readAgent('disabled', project).agent.readOnly, false);

  writeAgent(env.HOME, 'enabled', '---\nreadOnly: false\ntools: []\n---\nFar');
  writeAgent(project, 'enabled', '---\nreadOnly: true\ntools: []\n---\nNear');
  assert.equal(readAgent('enabled', project).agent.readOnly, true);
  assert.equal(listAgents(project).find(({ id }) => id === 'inherited')?.readOnly, true);
  assert.notEqual(listAgents(project).find(({ id }) => id === 'disabled')?.readOnly, true);

  for (const value of ['"true"', 'yes', '1', 'null', '[]']) {
    writeAgent(project, 'bad', `---\nreadOnly: ${value}\ntools: []\n---\nBad`);
    assert.throws(() => readAgent('bad', project), /readOnly must be true or false/, value);
  }
});

test('agent lookup uses the Git root through cwd for a .git file worktree', async (t) => {
  const { env } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const outer = join(env.HOME, 'outer');
  const repo = join(outer, 'worktree');
  const nested = join(repo, 'a', 'b');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(repo, '.git'), 'gitdir: /somewhere\n');
  writeAgent(outer, 'outside', '---\ntools: []\n---\nOutside');
  writeAgent(repo, 'root-agent', '---\ntools: []\n---\nRoot prompt');
  writeAgent(join(repo, 'a'), 'middle-agent', '---\ntools: []\n---\nMiddle prompt');
  writeAgent(nested, 'leaf-agent', '---\ntools: []\n---\nLeaf prompt');
  for (const [id, prompt] of [
    ['root-agent', 'Root prompt'],
    ['middle-agent', 'Middle prompt'],
    ['leaf-agent', 'Leaf prompt'],
  ] as const) {
    assert.equal(
      (await sessionConfig({ model: 'faux/faux-1', agent: id, cwd: nested })).systemPrompt,
      withShippedSkill(env, prompt, nested),
      id,
    );
  }
  await assert.rejects(
    sessionConfig({ model: 'faux/faux-1', agent: 'outside', cwd: nested }),
    /Unknown agent/,
  );
  const listed = listAgents(nested).map((agent) => agent.id);
  assert.ok(listed.includes('root-agent'));
  assert.ok(listed.includes('leaf-agent'));
  assert.ok(!listed.includes('outside'));
});

test('agent lookup precedence is nearest local, parent project, global, then bundled', async (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const { project, nested } = gitProject(env.HOME);
  const worker = bundledWorker();
  async function prompt(cwd: string) {
    return (await sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd })).systemPrompt;
  }
  assert.equal(await prompt(nested), withShippedSkill(env, worker.body, nested));
  writeFileSync(join(agentDir, 'worker.md'), '---\ndescription: Global worker\n---\nGlobal prompt');
  assert.equal(await prompt(nested), withShippedSkill(env, 'Global prompt', nested));
  writeAgent(project, 'worker', '---\ndescription: Root worker\n---\nRoot prompt');
  assert.equal(await prompt(nested), withShippedSkill(env, 'Root prompt', nested));
  writeAgent(nested, 'worker', '---\ndescription: Leaf worker\n---\nLeaf prompt');
  assert.equal(await prompt(nested), withShippedSkill(env, 'Leaf prompt', nested));
  assert.equal(
    listAgents(nested).find((agent) => agent.id === 'worker')?.description,
    'Leaf worker',
  );
});

test('listAgents shows the effective model from settings and the agent file', (t) => {
  const { env, settings } = localHome(t, { packages: false });
  const { project } = gitProject(env.HOME);
  settings({ models: { pick: 'faux/setting', default: 'faux/default' } });
  writeAgent(env.HOME, 'pick', '---\nmodel: faux/file\n---\nPick');
  writeAgent(env.HOME, 'file-model', '---\nmodel: faux/file\n---\nFile');
  writeAgent(env.HOME, 'fallback', 'Fallback');
  const agents = listAgents(project);
  assert.equal(agents.find((agent) => agent.id === 'pick')?.model, 'faux/setting');
  assert.equal(agents.find((agent) => agent.id === 'file-model')?.model, 'faux/file');
  assert.equal(agents.find((agent) => agent.id === 'fallback')?.model, 'faux/default');
  assert.equal(agents.find((agent) => agent.id === 'default')?.model, 'faux/default');
});

test('agent files merge across project, home, package and bundled sources', (t) => {
  const { env } = localHome(t, { packages: false });
  const { project, nested } = gitProject(env.HOME);
  installAgentPackages(env, [
    [
      '@test/base',
      {
        default:
          '---\ndescription: Package default\nmodel: faux/package\ncacheRetention: short\ntools: [pkg, shared]\n---\nPackage prompt',
      },
    ],
  ]);
  writeAgent(
    env.HOME,
    'default',
    '---\ndescription: Home default\ncacheRetention: long\ntools: [home, shared]\n---\nHome prompt',
  );
  writeAgent(project, 'default', '---\ntools: [root]\n---\nRoot prompt');
  const path = writeAgent(
    nested,
    'default',
    '---\ntools: [nested, pkg, shared]\n---\nNested prompt',
  );
  const read = readAgent('default', nested);
  assert.deepEqual(read.agent, {
    id: 'default',
    description: 'Home default',
    model: 'faux/package',
    tools: ['pkg', 'shared', 'home', 'root', 'nested'],
    path,
  });
  assert.equal(read.model, 'faux/package');
  assert.equal(read.cacheRetention, 'long');
  assert.equal(read.systemPrompt, 'Nested prompt');
  assert.deepEqual(
    listAgents(nested).find((agent) => agent.id === 'default'),
    read.agent,
  );
});

test('a body only sets the prompt and the nearest nonempty body wins', (t) => {
  const { env } = localHome(t, { packages: false });
  const { project, nested } = gitProject(env.HOME);
  writeAgent(
    project,
    'worker',
    '---\ndescription: Lower worker\nmodel: faux/faux-1\ncacheRetention: long\ntools: [bash, plan_get]\n---\nLower prompt',
  );
  const full = writeAgent(nested, 'worker', '---\ntools: [plan_get, extra]\n---\nFull prompt\n');
  const read = readAgent('worker', nested);
  assert.deepEqual(read.agent, {
    id: 'worker',
    description: 'Lower worker',
    model: 'faux/faux-1',
    tools: ['bash', 'plan_get', 'extra'],
    path: full,
  });
  assert.equal(read.model, 'faux/faux-1');
  assert.equal(read.cacheRetention, 'long');
  assert.equal(read.systemPrompt, 'Full prompt');
  writeAgent(nested, 'worker', '---\ntools: [extra]\n---\n  \n');
  const blank = readAgent('worker', nested);
  assert.equal(blank.systemPrompt, 'Lower prompt');
  assert.deepEqual(blank.agent.tools, ['bash', 'plan_get', 'extra']);
});

test('unset tools get every installed tool at session creation while [] gets none', async (t) => {
  const { env } = localHome(t, { packages: false });
  installExtensionPackages(env, ['bash', 'worker']);
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  const runtime = await getRuntime();
  const installed = [...runtime.tools.keys()];
  writeAgent(env.HOME, 'all-tools', '---\ndescription: All tools\n---\nAll');
  writeAgent(env.HOME, 'no-tools', '---\ndescription: No tools\ntools: []\n---\nNone');
  writeAgent(env.HOME, 'some-tools', '---\ntools: [bash]\n---\nSome');
  function config(agent: string) {
    return sessionConfig({ model: 'faux/faux-1', agent, cwd }, undefined, undefined, runtime);
  }
  assert.deepEqual([...(await config('all-tools')).tools].sort(), [...installed].sort());
  assert.deepEqual((await config('no-tools')).tools, []);
  assert.deepEqual((await config('some-tools')).tools, ['bash']);
  assert.equal(readAgent('all-tools', cwd).agent.tools, undefined);
  assert.deepEqual(readAgent('no-tools', cwd).agent.tools, []);
  writeAgent(env.HOME, 'helper', '---\ndescription: Helper\n---\nHelper');
  const parent = await config('all-tools');
  assert.match(parent.systemPrompt, new RegExp(agentsGuidance));
  assert.ok(parent.systemPrompt.includes(`<tools>${installed.join(', ')}</tools>`));
  const agents = await slopq.agents({ cwd });
  assert.deepEqual(agents.find(({ id }) => id === 'all-tools')?.tools, installed);
  assert.deepEqual(agents.find(({ id }) => id === 'no-tools')?.tools, []);
});

test('model precedence is explicit, models setting, agent file, parent, then models.default', async (t) => {
  const { env, settings } = localHome(t, { packages: false });
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  writeAgent(env.HOME, 'pick', '---\nmodel: faux/file\n---\nPick');
  const parent = {
    agent: 'parent',
    model: 'faux/parent',
    tools: [],
    systemPrompt: '',
    cwd,
  };
  async function model(model: string | undefined) {
    return (await sessionConfig({ model, agent: 'pick', cwd }, parent)).model;
  }
  settings({
    models: { pick: 'faux/setting', default: 'faux/default' },
  });
  assert.equal(await model('faux/explicit'), 'faux/explicit');
  assert.equal(await model(undefined), 'faux/setting');
  settings({ models: { default: 'faux/default' } });
  assert.equal(await model(undefined), 'faux/file');
  writeAgent(env.HOME, 'pick', 'Pick');
  assert.equal(await model(undefined), 'faux/parent');
  assert.equal((await sessionConfig({ agent: 'pick', cwd })).model, 'faux/default');
  settings({});
  await assert.rejects(
    sessionConfig({ agent: 'pick', cwd }),
    /Select a model with --model provider\/model or configure the models setting/,
  );
});

test('invalid models settings are rejected with an error naming the setting', async (t) => {
  const { env, settings } = localHome(t, { packages: false });
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  writeAgent(env.HOME, 'pick', 'Pick');
  for (const models of [null, [], 'faux/faux-1', { pick: 'bad' }, { pick: 42 }]) {
    settings({ models });
    await assert.rejects(
      sessionConfig({ agent: 'pick', cwd }),
      /Invalid models setting/,
      JSON.stringify(models),
    );
    assert.throws(() => listAgents(cwd), /Invalid models setting/);
  }
});

test('a package file merges with the bundled agent', (t) => {
  const { env } = localHome(t, { packages: false });
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  installAgentPackages(env, [['@test/overlay', { default: '---\ntools: [extra]\n---\n' }]]);
  const read = readAgent('default', project);
  assert.equal(read.agent.description, undefined);
  assert.deepEqual(read.agent.tools, ['extra']);
  assert.equal(
    read.agent.path,
    join(env.XDG_CONFIG_HOME, 'slopq/packages/node_modules/@test/overlay/agents/default.md'),
  );
  assert.equal(read.systemPrompt, readMarkdown(bundled('default.md')).body.trim());
  assert.deepEqual(
    listAgents(project).find((agent) => agent.id === 'default'),
    read.agent,
  );
});

test('every merged file is validated', (t) => {
  const { env } = localHome(t, { packages: false });
  const { project, nested } = gitProject(env.HOME);
  writeAgent(nested, 'worker', '---\ntools: [extra]\n---\n');
  const broken = writeAgent(project, 'worker', '---\nname: wrong\n---\nBroken');
  assert.throws(
    () => readAgent('worker', nested),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /name must match/);
      assert.ok(error.message.includes(broken));
      return true;
    },
  );
  writeFileSync(broken, '---\nname: [unclosed\n---\nBroken');
  assert.throws(
    () => readAgent('worker', nested),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(broken));
      return true;
    },
  );
  assert.ok(!listAgents(nested).some((agent) => agent.id === 'worker'));
  writeAgent(project, 'worker', '---\ndescription: Lower\ntools: [bash]\n---\nLower prompt');
  const read = readAgent('worker', nested);
  assert.deepEqual(read.agent.tools, ['bash', 'extra']);
  assert.equal(read.systemPrompt, 'Lower prompt');
});

test('non-file agent entries fail directly, are omitted from listings and mask lower copies', async (t) => {
  const { env, agentDir } = localHome(t);
  writeFileSync(join(agentDir, 'fifo-agent.md'), 'Lower fifo prompt');
  writeFileSync(join(agentDir, 'lower-agent.md'), 'Lower prompt');
  const project = join(env.HOME, 'project');
  const localAgents = join(project, '.agents', 'agents');
  mkdirSync(localAgents, { recursive: true });
  const fifo = join(localAgents, 'fifo-agent.md');
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const source = new URL('../packages/cli/src/session.ts', import.meta.url).href;
  const contextSource = new URL('../packages/cli/src/agents.ts', import.meta.url).href;
  const script = `
    import { listAgents } from ${JSON.stringify(contextSource)};
    import { sessionConfig } from ${JSON.stringify(source)};
    const cwd = process.env.SLOPQ_TEST_CWD;
    let error = '';
    try { await sessionConfig({ agent: 'fifo-agent', cwd, model: 'faux/faux-1' }); } catch (caught) { error = caught.message; }
    const listed = listAgents(cwd).map((agent) => agent.id);
    const bundled = (await sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd })).systemPrompt;
    console.log(JSON.stringify({ error, listed, bundled }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...env, SLOPQ_TEST_CWD: project },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.match(result.error, /not a file/);
  assert.ok(!result.listed.includes('fifo-agent'));
  assert.ok(result.listed.includes('lower-agent'));
  assert.equal(result.bundled, withShippedSkill(env, bundledWorker().body, project));
});

function describedAgent(root: string, id: string, description: string, tools = ['bash']) {
  return writeAgent(
    root,
    id,
    `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\ntools: [${tools.join(', ')}]\n---\nSecret ${id}`,
  );
}

function describedSkill(root: string, id: string, description: string) {
  return writeSkill(
    root,
    id,
    `---\nname: ${JSON.stringify(id)}\ndescription: ${JSON.stringify(description)}\n---\nSECRET`,
  );
}

function bundled(name: string) {
  return fileURLToPath(new URL(`../packages/cli/agents/${name}`, import.meta.url));
}

function bundledWorker() {
  const path = fileURLToPath(
    new URL('../packages/extensions/worker/agents/worker.md', import.meta.url),
  );
  const { frontmatter, body } = readMarkdown(path);
  return {
    path,
    description: String(frontmatter?.description ?? '').trim(),
    model: frontmatter?.model === undefined ? undefined : String(frontmatter.model),
    tools: (frontmatter?.tools ?? []) as string[],
    body: body.trim(),
  };
}

test('inventory uses bound session cwd, explicit cwd or process cwd and validates it', async (t) => {
  const { env, agentDir, ok } = localHome(t);
  const project = join(env.HOME, 'project');
  const other = join(env.HOME, 'other');
  mkdirSync(project);
  mkdirSync(other);
  writeFileSync(join(agentDir, 'probe.md'), '---\ntools: [bash]\n---\nProbe');
  describedAgent(project, 'local-only', 'Local agent', []);
  const localSkill = describedSkill(project, 'local-skill', 'Local skill');
  writeAgents(project, 'Project rules');
  describedAgent(other, 'other-only', 'Other agent', []);
  const otherSkill = describedSkill(other, 'other-skill', 'Other skill');
  writeAgents(other, 'Other rules');
  const projectPrompt = expectedPrompt('Probe', project, {
    instructions: [[join(project, 'AGENTS.md'), 'Project rules']],
    skills: [
      { id: 'local-skill', description: 'Local skill', path: localSkill },
      shippedSkill(env),
    ],
  });
  const otherPrompt = expectedPrompt('Probe', other, {
    instructions: [[join(other, 'AGENTS.md'), 'Other rules']],
    skills: [
      { id: 'other-skill', description: 'Other skill', path: otherSkill },
      shippedSkill(env),
    ],
  });

  const bound = createSlopq(await sessionConfig({ model: 'faux/faux-1', cwd: project }));
  assert.ok((await bound.agents()).some((entry) => entry.id === 'local-only'));
  assert.equal(await bound.prompt({ agent: 'probe' }), projectPrompt);

  assert.ok((await bound.agents({ cwd: other })).some((entry) => entry.id === 'other-only'));
  assert.ok(!(await bound.agents({ cwd: other })).some((entry) => entry.id === 'local-only'));
  assert.equal(await bound.prompt({ agent: 'probe', cwd: other }), otherPrompt);

  const id = ok(['new', '--cwd', project, '--model', 'faux/faux-1']).trim();
  const loaded = createSlopq(loadSession(id));
  assert.ok((await loaded.agents()).some((entry) => entry.id === 'local-only'));
  assert.equal(await loaded.prompt({ agent: 'probe' }), projectPrompt);

  const previous = process.cwd();
  process.chdir(other);
  try {
    assert.ok((await slopq.agents()).some((entry) => entry.id === 'other-only'));
    assert.ok(!(await slopq.agents()).some((entry) => entry.id === 'local-only'));
    assert.equal(await slopq.prompt({ agent: 'probe' }), otherPrompt);
  } finally {
    process.chdir(previous);
  }

  await assert.rejects(bound.agents({ cwd: 'missing' }), /ENOENT/);
  await assert.rejects(bound.prompt({ agent: 'probe', cwd: 'missing' }), /ENOENT/);
  // @ts-expect-error JS callers may pass a non-string cwd.
  await assert.rejects(bound.prompt({ agent: 'probe', cwd: null }), /Expected a directory path/);
  await assert.rejects(
    bound.prompt({ agent: 'probe', cwd: join(project, 'AGENTS.md') }),
    /Not a directory/,
  );
});

test('CLI prints headerless inventories with --cwd or process cwd and leaves ls session-only', async (t) => {
  const { env, ok } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  const global = writeAgents(join(env.HOME, '.agents'), 'Global rules');
  const root = writeAgents(project, 'Root rules');
  const leaf = writeAgents(nested, 'Nested rules');
  const agentPath = describedAgent(nested, 'local-agent', 'Local agent', ['bash', 'worker']);
  const skillPath = describedSkill(nested, 'skill-one', 'Skill one');
  function row(fields: string[]) {
    return fields.map(oneLine).join('\t');
  }
  const expectedAgents = `${(await slopq.agents({ cwd: nested }))
    .map(({ id, path }) => row([id, path]))
    .join('\n')}\n`;
  const shipped = shippedSkill(env);
  const expectedSkills = `${[row(['skill-one', skillPath]), row([shipped.id, shipped.path])].join('\n')}\n`;
  const expectedInstructions = `${[global, root, leaf].map(oneLine).join('\n')}\n`;
  assert.ok(expectedAgents.includes(`local-agent\t${agentPath}\n`));
  assert.ok(expectedSkills.includes(`skill-one\t${skillPath}\n`));
  assert.equal(ok(['agents', '--cwd', nested]), expectedAgents);
  assert.equal(ok(['skills', '--cwd', nested]), expectedSkills);
  assert.equal(ok(['instructions', '--cwd', nested]), expectedInstructions);
  const defaultAgents = spawnSync(process.execPath, [bin, 'agents'], {
    cwd: nested,
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(defaultAgents.status, 0, defaultAgents.stderr);
  assert.equal(defaultAgents.stdout, expectedAgents);
  assert.equal(ok(['ls']), '');
});

test('CLI inventory escapes tabs, newlines and control characters like ls', async (t) => {
  const { env, ok } = home(t);
  const cwd = join(env.HOME, 'dir\twith\nbreaks\x1b[31m');
  mkdirSync(cwd);
  const description = 'first\tsecond\nthird \x1b[31mred\x1b[0m\x07\u202eend';
  const agentPath = describedAgent(cwd, 'odd', description);
  const skillPath = describedSkill(cwd, 'odd-skill', description);
  writeAgents(cwd, 'Rules');
  const agents = ok(['agents', '--cwd', cwd]);
  const odd = agents.split('\n').find((line) => line.startsWith('odd\t'));
  assert.ok(odd);
  assert.deepEqual(odd.split('\t'), ['odd', oneLine(agentPath)]);
  const skills = ok(['skills', '--cwd', cwd]);
  const skill = skills.split('\n').find((line) => line.startsWith('odd-skill\t'));
  assert.ok(skill);
  assert.deepEqual(skill.split('\t'), ['odd-skill', oneLine(skillPath)]);
  assert.equal(ok(['instructions', '--cwd', cwd]), `${oneLine(join(cwd, 'AGENTS.md'))}\n`);

  const tty = scriptSync('exec "$NODE" "$BIN" agents --cwd "$CWD"', {
    ...env,
    NODE: process.execPath,
    BIN: bin,
    CWD: cwd,
  });
  assert.equal(tty.error, undefined);
  assert.equal(tty.status, 0, tty.stderr);
  assert.ok(!tty.stdout.includes('\x1b'));
  assert.ok(!tty.stdout.includes('\x07'));
  assert.ok(!tty.stdout.includes('\u202e'));
  assert.ok(tty.stdout.includes('odd'));
  assert.ok(tty.stdout.includes(sanitizeText(oneLine(agentPath)).replace(env.HOME, '~')));
});

test('CLI inventory rejects unknown options and extra arguments', async (t) => {
  const { fail, cli } = home(t);
  for (const args of [
    ['agents', 'extra'],
    ['agents', '--bad'],
    ['skills', '--cwd=x', 'extra'],
    ['instructions', '--cwd'],
    ['prompt', '--agent'],
  ]) {
    assert.match(fail(args), /^error: /, args.join(' '));
  }
  for (const command of ['agents', 'skills', 'instructions']) {
    const missing = cli([command, '--cwd', 'missing']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ENOENT/);
  }
});

test('CLI inventory prints only installed package skills and warns about broken extensions without state', async (t) => {
  const { env, cli, extension } = home(t);
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  for (const row of cli(['agents', '--cwd', project]).stdout.split('\n').filter(Boolean)) {
    const id = row.split('\t')[0];
    writeAgent(project, id, '---\nname: wrong\n---\nBroken');
  }
  const boom = extension('boom.mjs', `throw new Error('extension loaded')`);
  const warning = `slopq: warning: ${boom}: extension loaded`;
  const shipped = shippedSkill(env);
  for (const command of ['agents', 'skills', 'instructions']) {
    const result = cli([command, '--cwd', project]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, command === 'skills' ? `slopq\t${shipped.path}\n` : '');
    assert.equal(result.stderr, `${warning}\n`);
  }
  const tty = scriptSync('exec "$NODE" "$BIN" skills --cwd "$CWD"', {
    ...env,
    NODE: process.execPath,
    BIN: bin,
    CWD: project,
  });
  assert.equal(tty.error, undefined);
  assert.equal(tty.status, 0, tty.stderr);
  const shortPath = shipped.path.replace(env.HOME, '~');
  assert.equal(tty.stdout, `${warning}\r\nskill  path\r\nslopq  ${shortPath}\r\n`);
  const listed = cli(['ls']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, '');
  assert.equal(listed.stderr, `${warning}\n`);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('shipped agents load and only name registered tools', async (t) => {
  const { env } = localHome(t);
  const { tools } = await freshRuntime();
  const cliAgents = fileURLToPath(new URL('../packages/cli/agents', import.meta.url));
  const extensions = fileURLToPath(new URL('../packages/extensions', import.meta.url));
  const dirs = [
    cliAgents,
    ...readdirSync(extensions, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(extensions, entry.name, 'agents'))
      .filter((dir) => existsSync(dir)),
  ];
  for (const dir of dirs) {
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.md'))) {
      const id = file.slice(0, -3);
      const { agent } = readAgent(id, env.HOME);
      for (const tool of agent.tools ?? []) {
        assert.ok(tools.has(tool), `${id}: unknown tool ${tool}`);
      }
    }
  }
});
