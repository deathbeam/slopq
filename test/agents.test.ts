import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { listAgents, readAgent, readMarkdown } from '../packages/cli/src/agents.ts';
import { createSlopq } from '../packages/cli/src/api.ts';
import { getRuntime } from '../packages/cli/src/extensions.ts';
import { createSession, loadSession, sessionConfig } from '../packages/cli/src/session.ts';
import { oneLine, sanitizeText } from '../packages/cli/src/text.ts';
import { freshAgent } from './support/agent.ts';
import { faux } from './support/faux.ts';
import {
  agentsGuidance,
  bin,
  expectedPrompt,
  freshRuntime,
  gitProject,
  guidance,
  home,
  localHome,
  reverseReadDir,
  scriptSync,
  shippedSkill,
  skillAt,
  skillsGuidance,
  until,
  withEnvironment,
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

test('a session resumed on a later day sends exactly its saved prompt', async (t) => {
  const { env, json } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const created = await createSession({ model: 'faux/faux-1', cwd: env.HOME });
  const saved = json(created.id, 'meta').systemPrompt;
  assert.ok(saved.includes('date: 2026-01-02\n</environment>'));
  let sent = '';
  faux.setResponses([
    (context) => {
      sent = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage('ok');
    },
  ]);
  await (await freshAgent(loadSession(created.id))).prompt('first');
  assert.equal(sent, saved);

  t.mock.timers.setTime(new Date(2026, 0, 3, 12).getTime());
  faux.setResponses([
    (context) => {
      sent = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage('ok');
    },
  ]);
  await (await freshAgent(loadSession(created.id))).prompt('second');
  assert.equal(sent, saved);
  assert.equal(json(created.id, 'meta').systemPrompt, saved);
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
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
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
  writeFileSync(join(agentDir, 'worker.md'), '---\nname: worker\ntools: []\n---\nWorker');
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\nname: orchestrator\ntools: []\n---\nOrchestrator',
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
  assert.equal(
    prompt,
    [
      'Caller prompt',
      '',
      ...withEnvironment('', project).split('\n'),
      '',
      guidance,
      '',
      `<instructions source="${join(project, 'AGENTS.md')}">`,
      'Project rules',
      '</instructions>',
      '',
      skillsGuidance,
      '',
      '<available_skills>',
      '<skill>',
      '<name>B</name>',
      '<description>Skill B "quoted"</description>',
      `<location>${env.HOME}/proj&<>/.agents/skills/B/SKILL.md</location>`,
      '</skill>',
      '<skill>',
      '<name>a</name>',
      '<description>Skill & <a></description>',
      `<location>${env.HOME}/proj&<>/.agents/skills/a/SKILL.md</location>`,
      '</skill>',
      '<skill>',
      '<name>s&<></name>',
      '<description>Special & <skill></description>',
      `<location>${env.HOME}/proj&<>/.agents/skills/s&<>/SKILL.md</location>`,
      '</skill>',
      '</available_skills>',
      '',
      agentsGuidance,
      '',
      '<available_agents>',
      '<agent>',
      '<name>B</name>',
      '<description>Beta & <agent> "quoted"</description>',
      '</agent>',
      '<agent>',
      '<name>a</name>',
      '<description>Alpha & <agent>\nsecond   line</description>',
      '</agent>',
      '<agent>',
      '<name>default</name>',
      '<description>Default helper</description>',
      '</agent>',
      '<agent>',
      '<name>delegator</name>',
      '<description>Can delegate</description>',
      '<tools>worker</tools>',
      '</agent>',
      '</available_agents>',
    ].join('\n'),
  );
  assert.doesNotMatch(
    prompt,
    /SECRET AGENT BODY|SECRET SKILL BODY|SECRET DEFAULT BODY|SECRET DELEGATOR BODY/,
  );
  assert.ok(!prompt.includes('<name>caller</name>'));
  assert.ok(!prompt.includes('<name>worker</name>'));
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
  writeFileSync(
    join(agentDir, 'listed.md'),
    '---\nname: listed\ndescription: Listed agent\ntools: []\n---\nListed',
  );
  writeSkill(
    cwd,
    'listed-skill',
    '---\nname: listed-skill\ndescription: Listed skill\n---\nSecret',
  );
  for (const [agent, tools] of [
    ['bash-only', 'bash'],
    ['worker-only', 'worker'],
    ['both', 'bash, worker'],
    ['neither', ''],
  ]) {
    writeFileSync(
      join(agentDir, `${agent}.md`),
      `---\nname: ${agent}\ntools: [${tools}]\n---\n${agent} prompt`,
    );
  }
  async function prompt(agent: string) {
    return (await sessionConfig({ model: 'faux/faux-1', agent, cwd })).systemPrompt;
  }

  const bashOnly = await prompt('bash-only');
  assert.ok(bashOnly.includes(skillsGuidance));
  assert.ok(bashOnly.includes('<available_skills>'));
  assert.ok(!bashOnly.includes(agentsGuidance));
  assert.ok(!bashOnly.includes('<available_agents>'));

  const workerOnly = await prompt('worker-only');
  assert.ok(workerOnly.includes(agentsGuidance));
  assert.ok(workerOnly.includes('<available_agents>'));
  assert.ok(workerOnly.includes(skillsGuidance));
  assert.ok(workerOnly.includes('<available_skills>'));

  const both = await prompt('both');
  assert.ok(both.includes(agentsGuidance) && both.includes(skillsGuidance));
  assert.ok(both.indexOf(skillsGuidance) < both.indexOf(agentsGuidance));

  const neither = await prompt('neither');
  assert.ok(neither.startsWith(withEnvironment('neither prompt', cwd)));
  assert.ok(neither.includes(skillsGuidance));
  assert.ok(neither.includes('<available_skills>'));
  assert.ok(!neither.includes(agentsGuidance));
  assert.ok(!neither.includes('<available_agents>'));
});

test('omits catalog guidance when both catalogs are empty', async (t) => {
  const { env, agentDir } = localHome(t, { packages: false });
  installExtensionPackages(env, ['bash', 'worker', 'environment', 'skills']);
  for (const { id } of listAgents(env.HOME))
    writeAgent(env.HOME, id, '---\ntools: []\n---\nHidden');
  writeFileSync(join(agentDir, 'solo.md'), '---\nname: solo\ntools: [bash, worker]\n---\nSolo');
  const cwd = join(env.HOME, 'empty');
  mkdirSync(cwd);
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'solo', cwd })).systemPrompt,
    withEnvironment('Solo', cwd),
  );
});

test('skips unlistable agent directories while direct unreadable agents still fail', async (t) => {
  const { env, agentDir } = localHome(t);
  if (process.getuid?.() === 0) return;
  const project = join(env.HOME, 'project');
  const localAgents = join(project, '.agents', 'agents');
  mkdirSync(localAgents, { recursive: true });
  writeFileSync(
    join(localAgents, 'hidden.md'),
    '---\nname: hidden\ndescription: Hidden agent\ntools: []\n---\nHidden',
  );
  writeFileSync(join(agentDir, 'caller.md'), '---\nname: caller\ntools: [bash]\n---\nCaller');
  chmodSync(localAgents, 0o111);
  try {
    const prompt = (await sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: project }))
      .systemPrompt;
    assert.equal(prompt, withShippedSkill(env, 'Caller', project));
    const unreadable = join(agentDir, 'unreadable.md');
    writeFileSync(unreadable, 'Secret');
    chmodSync(unreadable, 0o000);
    try {
      await assert.rejects(
        sessionConfig({ model: 'faux/faux-1', agent: 'unreadable', cwd: project }),
        /EACCES/,
      );
    } finally {
      chmodSync(unreadable, 0o600);
    }
  } finally {
    chmodSync(localAgents, 0o755);
  }
});

test('nested skills and agents are listed, cataloged and usable for new sessions', async (t) => {
  const { env, agentDir, ok, json } = localHome(t);
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  writeFileSync(
    join(agentDir, 'caller.md'),
    '---\nname: caller\ndescription: Caller\ntools: [bash, worker]\n---\nCaller',
  );
  const skillPath = skillAt(project, 'writing/unslop', 'unslop', 'Nested skill');
  const agentPath = agentAt(project, 'team/reviewer', 'nested-reviewer', 'Nested reviewer');
  const scope = createSlopq();
  assert.deepEqual(
    (await scope.agents({ cwd: project })).find((agent) => agent.id === 'nested-reviewer'),
    {
      id: 'nested-reviewer',
      description: 'Nested reviewer',
      tools: [],
      path: agentPath,
    },
  );
  const prompt = (
    await sessionConfig({
      model: 'faux/faux-1',
      agent: 'caller',
      cwd: project,
    })
  ).systemPrompt;
  const described = (await scope.agents({ cwd: project }))
    .filter(({ id, description }) => id !== 'caller' && description)
    .map(({ id, description, tools }) => ({ id, description: description ?? '', tools }));
  assert.equal(
    prompt,
    expectedPrompt('Caller', project, {
      skills: [shippedSkill(env), { id: 'unslop', description: 'Nested skill', path: skillPath }],
      agents: described,
    }),
  );
  const id = ok([
    'new',
    '--agent',
    'nested-reviewer',
    '--cwd',
    project,
    '--model',
    'faux/faux-1',
  ]).trim();
  assert.ok(
    json(id, 'meta').systemPrompt.startsWith(withEnvironment('Nested reviewer prompt', project)),
  );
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

test('recursive duplicates prefer nearer sources, then shallowest and alphabetical paths', async (t) => {
  const { env, agentDir } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  writeFileSync(join(agentDir, 'probe.md'), '---\ntools: [bash]\n---\nProbe');
  const nearSkill = skillAt(nested, 'deep/source', 'source', 'Near skill');
  skillAt(project, 'source', 'source', 'Far skill');
  const shallowSkill = skillAt(project, 'shallow', 'shallow', 'Shallow skill');
  skillAt(project, 'deep/shallow', 'shallow', 'Deep skill');
  const firstSkill = skillAt(project, 'a/tie', 'tie', 'First skill');
  skillAt(project, 'b/tie', 'tie', 'Second skill');
  const nearAgent = agentAt(nested, 'deep/team', 'source', 'Near agent');
  agentAt(project, '', 'source', 'Far agent');
  const shallowAgent = agentAt(project, '', 'shallow', 'Shallow agent');
  agentAt(project, 'deep', 'shallow', 'Deep agent');
  const firstAgent = agentAt(project, 'a', 'tie', 'First agent');
  agentAt(project, 'b', 'tie', 'Second agent');
  reverseReadDir(t);
  const scope = createSlopq();
  assert.equal(
    await scope.prompt({ agent: 'probe', cwd: nested }),
    expectedPrompt('Probe', nested, {
      skills: [
        { id: 'shallow', description: 'Shallow skill', path: shallowSkill },
        shippedSkill(env),
        { id: 'source', description: 'Near skill', path: nearSkill },
        { id: 'tie', description: 'First skill', path: firstSkill },
      ],
    }),
  );
  const agents = await scope.agents({ cwd: nested });
  assert.equal(agents.find((agent) => agent.id === 'source')?.path, nearAgent);
  assert.equal(agents.find((agent) => agent.id === 'shallow')?.path, shallowAgent);
  assert.equal(agents.find((agent) => agent.id === 'tie')?.path, firstAgent);
  assert.ok(
    (
      await sessionConfig({ model: 'faux/faux-1', agent: 'source', cwd: nested })
    ).systemPrompt.startsWith(withEnvironment('Near agent prompt', nested)),
  );
});

test('aliased directories are revisited for skills and agents', async (t) => {
  const { env, agentDir } = localHome(t);
  const project = join(env.HOME, 'project');
  writeFileSync(join(agentDir, 'probe.md'), '---\ntools: [bash]\n---\nProbe');
  const skillPath = skillAt(project, 'unslop', 'unslop', 'Aliased skill');
  const skills = join(project, '.agents', 'skills');
  symlinkSync(join(skills, 'unslop'), join(skills, 'aaa'), 'dir');
  agentAt(project, 'zteam', 'reviewer', 'Aliased agent');
  const agents = join(project, '.agents', 'agents');
  symlinkSync(join(agents, 'zteam'), join(agents, 'ateam'), 'dir');
  const scope = createSlopq();
  assert.equal(
    await scope.prompt({ agent: 'probe', cwd: project }),
    expectedPrompt('Probe', project, {
      skills: [shippedSkill(env), { id: 'unslop', description: 'Aliased skill', path: skillPath }],
    }),
  );
  const aliasedAgent = join(agents, 'ateam', 'reviewer.md');
  assert.equal(
    (await scope.agents({ cwd: project })).find((agent) => agent.id === 'reviewer')?.path,
    aliasedAgent,
  );
  assert.ok(
    (
      await sessionConfig({ model: 'faux/faux-1', agent: 'reviewer', cwd: project })
    ).systemPrompt.startsWith(withEnvironment('Aliased agent prompt', project)),
  );
});

test('a nested agent overrides a bundled agent with the same name', async (t) => {
  const { env, ok, json } = localHome(t);
  const project = join(env.HOME, 'project');
  const path = agentAt(project, 'team', 'worker', 'Nested worker');
  assert.equal(
    (await createSlopq().agents({ cwd: project })).find((agent) => agent.id === 'worker')?.path,
    path,
  );
  const id = ok(['new', '--agent', 'worker', '--cwd', project, '--model', 'faux/faux-1']).trim();
  assert.equal(
    json(id, 'meta').systemPrompt,
    withShippedSkill(env, 'Nested worker prompt', project),
  );
});

test('unreadable nested folders do not break other recursive loading', async (t) => {
  const { env, agentDir } = localHome(t);
  if (process.getuid?.() === 0) return;
  const project = join(env.HOME, 'project');
  writeFileSync(join(agentDir, 'probe.md'), '---\ntools: [bash]\n---\nProbe');
  const skillPath = skillAt(project, 'visible/visible-skill', 'visible-skill');
  const agentPath = agentAt(project, 'visible', 'visible-agent');
  const blockedSkill = join(project, '.agents', 'skills', 'blocked');
  const blockedAgent = join(project, '.agents', 'agents', 'blocked');
  mkdirSync(blockedSkill, { recursive: true });
  mkdirSync(blockedAgent, { recursive: true });
  chmodSync(blockedSkill, 0o000);
  chmodSync(blockedAgent, 0o000);
  try {
    const scope = createSlopq();
    const prompt = await scope.prompt({ agent: 'probe', cwd: project });
    assert.equal(
      prompt,
      expectedPrompt('Probe', project, {
        skills: [
          shippedSkill(env),
          { id: 'visible-skill', description: 'visible-skill', path: skillPath },
        ],
      }),
    );
    assert.equal(
      (await scope.agents({ cwd: project })).find((agent) => agent.id === 'visible-agent')?.path,
      agentPath,
    );
  } finally {
    chmodSync(blockedSkill, 0o755);
    chmodSync(blockedAgent, 0o755);
  }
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

test('nested agent errors mask farther copies and listAgents walks each source once', async (t) => {
  const { env } = localHome(t);
  if (process.getuid?.() === 0) return;
  const { project, nested } = gitProject(env.HOME);
  const malformed = agentAt(nested, 'team', 'broken', 'Near broken');
  writeFileSync(malformed, '---\nname: wrong\n---\nBroken');
  agentAt(project, '', 'broken', 'Far broken');
  const unreadable = agentAt(nested, 'team', 'unreadable', 'Near unreadable');
  agentAt(project, '', 'unreadable', 'Far unreadable');
  const direct = agentAt(nested, '', 'direct', 'Direct');
  const nestedAgents = join(nested, '.agents', 'agents');
  let rootReads = 0;
  reverseReadDir(t, (dir) => {
    if (dir === nestedAgents) rootReads++;
  });
  chmodSync(unreadable, 0o000);
  try {
    assert.throws(() => readAgent('broken', nested), /name must match/);
    assert.throws(() => readAgent('unreadable', nested), /EACCES/);
    rootReads = 0;
    assert.equal(readAgent('direct', nested).agent.path, direct);
    assert.equal(rootReads, 0);
    rootReads = 0;
    const found = await createSlopq().agents({ cwd: nested });
    assert.ok(!found.some(({ id }) => id === 'broken'));
    assert.ok(!found.some(({ id }) => id === 'unreadable'));
    assert.equal(found.find(({ id }) => id === 'direct')?.path, direct);
    assert.equal(rootReads, 1);
  } finally {
    chmodSync(unreadable, 0o600);
  }
});

test('a dangling direct agent masks farther copies consistently', async (t) => {
  const { env } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  agentAt(project, '', 'dangling', 'Far dangling');
  const agents = join(nested, '.agents', 'agents');
  mkdirSync(agents, { recursive: true });
  symlinkSync(join(env.HOME, 'missing'), join(agents, 'dangling.md'));
  assert.throws(() => readAgent('dangling', nested), /ENOENT/);
  assert.ok(!(await createSlopq().agents({ cwd: nested })).some(({ id }) => id === 'dangling'));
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

test('agent discovery keeps a shared orchestrator override without a name', async (t) => {
  const { env, agentDir } = localHome(t);
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\ndescription: Override\ntools: [bash]\n---\nSecret override prompt',
  );
  const { frontmatter } = readMarkdown(
    fileURLToPath(new URL('../packages/extensions/worker/agents/orchestrator.md', import.meta.url)),
  );
  assert.deepEqual(
    listAgents(env.HOME).find((agent) => agent.id === 'orchestrator'),
    {
      id: 'orchestrator',
      description: 'Override',
      readOnly: true,
      tools: frontmatter?.tools,
      path: join(agentDir, 'orchestrator.md'),
    },
  );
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

test('agent lookup uses the Git root through cwd for .git directories and files', async (t) => {
  const { env } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const outer = join(env.HOME, 'outer');
  const repo = join(outer, 'repo');
  const nested = join(repo, 'a', 'b');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeAgent(outer, 'outside', '---\ntools: []\n---\nOutside prompt');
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
    );
  }
  await assert.rejects(
    sessionConfig({ model: 'faux/faux-1', agent: 'outside', cwd: nested }),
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
  writeAgent(outer, 'file-outside', '---\ntools: []\n---\nFile outside');
  writeAgent(worktree, 'file-root', '---\ntools: []\n---\nFile root prompt');
  writeAgent(worktreeNested, 'file-leaf', '---\ntools: []\n---\nFile leaf prompt');
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'file-root', cwd: worktreeNested }))
      .systemPrompt,
    withShippedSkill(env, 'File root prompt', worktreeNested),
  );
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'file-leaf', cwd: worktreeNested }))
      .systemPrompt,
    withShippedSkill(env, 'File leaf prompt', worktreeNested),
  );
  await assert.rejects(
    sessionConfig({ model: 'faux/faux-1', agent: 'file-outside', cwd: worktreeNested }),
    /Unknown agent/,
  );
  assert.ok(listAgents(worktreeNested).some((agent) => agent.id === 'file-root'));
  assert.ok(!listAgents(worktreeNested).some((agent) => agent.id === 'file-outside'));
});

test('agent lookup without Git uses only cwd and ignores parent .agents', async (t) => {
  const { env } = localHome(t);
  const parent = join(env.HOME, 'plain', 'parent');
  const child = join(parent, 'child');
  mkdirSync(child, { recursive: true });
  writeAgent(parent, 'parent-only', '---\ntools: []\n---\nParent prompt');
  writeAgent(child, 'child-only', '---\ntools: []\n---\nChild prompt');
  await assert.rejects(
    sessionConfig({ model: 'faux/faux-1', agent: 'parent-only', cwd: child }),
    /Unknown agent/,
  );
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'child-only', cwd: child })).systemPrompt,
    withShippedSkill(env, 'Child prompt', child),
  );
  const listed = listAgents(child).map((agent) => agent.id);
  assert.ok(listed.includes('child-only'));
  assert.ok(!listed.includes('parent-only'));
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

test('a blank-body agent from a package is valid with an empty prompt', (t) => {
  const { env } = localHome(t, { packages: false });
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  installAgentPackages(env, [['@test/blank', { ghost: '---\ntools: [extra]\n---\n' }]]);
  const read = readAgent('ghost', project);
  const path = join(env.XDG_CONFIG_HOME, 'slopq/packages/node_modules/@test/blank/agents/ghost.md');
  assert.deepEqual(read.agent, {
    id: 'ghost',
    description: undefined,
    tools: ['extra'],
    path,
  });
  assert.equal(read.systemPrompt, '');
  assert.deepEqual(
    listAgents(project).find((agent) => agent.id === 'ghost'),
    read.agent,
  );
});

test('a blank-body agent without a same-name file below keeps working', (t) => {
  const { env } = localHome(t, { packages: false });
  const project = join(env.HOME, 'project');
  const path = writeAgent(
    project,
    'solo',
    '---\ndescription: Solo worker\nmodel: faux/faux-1\ncacheRetention: short\ntools: [bash]\n---\n\n',
  );
  const read = readAgent('solo', project);
  assert.deepEqual(read.agent, {
    id: 'solo',
    description: 'Solo worker',
    model: 'faux/faux-1',
    tools: ['bash'],
    path,
  });
  assert.equal(read.model, 'faux/faux-1');
  assert.equal(read.cacheRetention, 'short');
  assert.equal(read.systemPrompt, '');
  assert.deepEqual(
    listAgents(project).find((agent) => agent.id === 'solo'),
    read.agent,
  );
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
  assert.deepEqual(
    [
      ...(
        await sessionConfig(
          { model: 'faux/faux-1', agent: 'all-tools', cwd },
          undefined,
          undefined,
          runtime,
        )
      ).tools,
    ].sort(),
    [...installed].sort(),
  );
  assert.deepEqual(
    (
      await sessionConfig(
        { model: 'faux/faux-1', agent: 'no-tools', cwd },
        undefined,
        undefined,
        runtime,
      )
    ).tools,
    [],
  );
  assert.deepEqual(
    (
      await sessionConfig(
        { model: 'faux/faux-1', agent: 'some-tools', cwd },
        undefined,
        undefined,
        runtime,
      )
    ).tools,
    ['bash'],
  );
  assert.equal(readAgent('all-tools', cwd).agent.tools, undefined);
  assert.deepEqual(readAgent('no-tools', cwd).agent.tools, []);
  writeAgent(env.HOME, 'helper', '---\ndescription: Helper\n---\nHelper');
  const parent = await sessionConfig(
    { model: 'faux/faux-1', agent: 'all-tools', cwd },
    undefined,
    undefined,
    runtime,
  );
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

test('models lookup handles constructor and __proto__ agent names', async (t) => {
  const { env, settings } = localHome(t, { packages: false });
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  settings({
    models: {
      constructor: 'faux/constructor',
      ['__proto__']: 'faux/proto',
    },
  });
  writeAgent(env.HOME, 'constructor', '---\n---\nConstructor');
  writeAgent(env.HOME, '__proto__', '---\n---\nProto');
  writeAgent(env.HOME, 'plain', '---\n---\nPlain');
  assert.equal((await sessionConfig({ agent: 'constructor', cwd })).model, 'faux/constructor');
  assert.equal((await sessionConfig({ agent: '__proto__', cwd })).model, 'faux/proto');
  await assert.rejects(sessionConfig({ agent: 'plain', cwd }), /models setting/);
  const agents = listAgents(cwd);
  assert.equal(agents.find(({ id }) => id === 'constructor')?.model, 'faux/constructor');
  assert.equal(agents.find(({ id }) => id === '__proto__')?.model, 'faux/proto');
  assert.equal(agents.find(({ id }) => id === 'plain')?.model, undefined);

  settings({});
  writeAgent(env.HOME, 'constructor', '---\nmodel: faux/file-constructor\n---\nConstructor');
  writeAgent(env.HOME, '__proto__', '---\n---\nProto');
  assert.equal((await sessionConfig({ agent: 'constructor', cwd })).model, 'faux/file-constructor');
  assert.equal(
    (
      await sessionConfig(
        { agent: '__proto__', cwd },
        { agent: 'parent', model: 'faux/parent', tools: [], systemPrompt: '', cwd },
      )
    ).model,
    'faux/parent',
  );
  const withoutSetting = listAgents(cwd);
  assert.equal(
    withoutSetting.find(({ id }) => id === 'constructor')?.model,
    'faux/file-constructor',
  );
  assert.equal(withoutSetting.find(({ id }) => id === '__proto__')?.model, undefined);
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

test('a direct overlay in a 0111 agents directory resolves the same in readAgent and listAgents', (t) => {
  const { env } = localHome(t, { packages: false });
  if (process.getuid?.() === 0) return;
  const project = join(env.HOME, 'project');
  const overlay = writeAgent(project, 'default', '---\ntools: [extra]\n---\n');
  const agentsDir = join(project, '.agents', 'agents');
  chmodSync(agentsDir, 0o111);
  try {
    const read = readAgent('default', project);
    assert.equal(read.agent.path, overlay);
    assert.deepEqual(read.agent.tools, ['extra']);
    assert.equal(read.systemPrompt, readMarkdown(bundled('default.md')).body.trim());
    assert.deepEqual(
      listAgents(project).find((agent) => agent.id === 'default'),
      read.agent,
    );
  } finally {
    chmodSync(agentsDir, 0o755);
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

test('package order picks fields and bodies while all package tools merge', (t) => {
  const { env } = localHome(t, { packages: false });
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  function body(name: string) {
    return `---\ndescription: ${name} body\nmodel: faux/${name}\ntools: [${name}]\n---\n${name} prompt`;
  }
  for (const [first, second] of [
    ['first', 'second'],
    ['second', 'first'],
  ]) {
    installAgentPackages(env, [
      [`@test/${first}`, { worker: body(first) }],
      [`@test/${second}`, { worker: body(second) }],
    ]);
    const read = readAgent('worker', project);
    assert.equal(read.agent.description, `${first} body`);
    assert.equal(read.model, `faux/${first}`);
    assert.deepEqual(read.agent.tools, [second, first]);
    assert.equal(read.systemPrompt, `${first} prompt`);
    assert.equal(
      read.agent.path,
      join(
        env.XDG_CONFIG_HOME,
        'slopq/packages/node_modules',
        `@test/${first}`,
        'agents/worker.md',
      ),
    );
    assert.deepEqual(
      listAgents(project).find((agent) => agent.id === 'worker'),
      read.agent,
    );
  }
});

test('a home file merges with package files', (t) => {
  const { env } = localHome(t, { packages: false });
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  const home = writeAgent(
    env.HOME,
    'worker',
    '---\ndescription: Home worker\nmodel: faux/home\ntools: [home]\n---\nHome prompt',
  );
  installAgentPackages(env, [
    [
      '@test/base',
      {
        worker:
          '---\ndescription: Package worker\nmodel: faux/package\ntools: [package, home]\n---\nPackage prompt',
      },
    ],
  ]);
  const read = readAgent('worker', project);
  assert.deepEqual(read.agent, {
    id: 'worker',
    description: 'Home worker',
    model: 'faux/home',
    tools: ['package', 'home'],
    path: home,
  });
  assert.equal(read.systemPrompt, 'Home prompt');
  assert.deepEqual(
    listAgents(project).find((agent) => agent.id === 'worker'),
    read.agent,
  );
});

test('an invalid package file fails a merge and removes the agent from listAgents', (t) => {
  const { env } = localHome(t, { packages: false });
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  installAgentPackages(env, [
    ['@test/body', { worker: '---\ndescription: Body\ntools: [bash]\n---\nBody prompt' }],
    ['@test/invalid', { worker: '---\nname: wrong\n---\nBroken' }],
  ]);
  assert.throws(() => readAgent('worker', project), /name must match/);
  assert.ok(!listAgents(project).some((agent) => agent.id === 'worker'));
});

test('a source directory contributes only its selected file to a merge', (t) => {
  const { env } = localHome(t, { packages: false });
  const project = join(env.HOME, 'project');
  writeAgent(env.HOME, 'worker', '---\ndescription: Home worker\ntools: [bash]\n---\nHome prompt');
  const overlay = writeAgent(project, 'worker', '---\ntools: [extra]\n---\n');
  agentAt(project, 'team', 'worker', 'Team worker');
  const read = readAgent('worker', project);
  assert.deepEqual(read.agent, {
    id: 'worker',
    description: 'Home worker',
    tools: ['bash', 'extra'],
    path: overlay,
  });
  assert.equal(read.model, undefined);
  assert.equal(read.systemPrompt, 'Home prompt');
  assert.deepEqual(
    listAgents(project).find((agent) => agent.id === 'worker'),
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

test('old XDG agent directory is ignored', async (t) => {
  const { env } = localHome(t);
  const legacy = join(env.XDG_CONFIG_HOME, 'slopq', 'agents');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'legacy.md'), 'Legacy prompt');
  writeFileSync(
    join(legacy, 'worker.md'),
    '---\ndescription: Legacy worker\n---\nLegacy worker prompt',
  );
  await assert.rejects(
    sessionConfig({ model: 'faux/faux-1', agent: 'legacy', cwd: env.HOME }),
    /Unknown agent/,
  );
  assert.ok(!listAgents(env.HOME).some((agent) => agent.id === 'legacy'));
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd: env.HOME })).systemPrompt,
    withShippedSkill(env, bundledWorker().body, env.HOME),
  );
});

test('regular .agents files do not break agent discovery', async (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  writeFileSync(join(agentDir, 'shared.md'), '---\ntools: []\n---\nShared prompt');
  const agentsFile = join(env.HOME, 'agents-file');
  const agentsDirFile = join(env.HOME, 'agents-dir-file');
  mkdirSync(agentsFile);
  mkdirSync(join(agentsDirFile, '.agents'), { recursive: true });
  writeFileSync(join(agentsFile, '.agents'), 'not a directory');
  writeFileSync(join(agentsDirFile, '.agents', 'agents'), 'not a directory');
  const worker = bundledWorker();
  for (const cwd of [agentsFile, agentsDirFile]) {
    assert.equal(
      (await sessionConfig({ model: 'faux/faux-1', agent: 'shared', cwd })).systemPrompt,
      withShippedSkill(env, 'Shared prompt', cwd),
    );
    assert.equal(
      (await sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd })).systemPrompt,
      withShippedSkill(env, worker.body, cwd),
    );
    assert.ok(listAgents(cwd).some((agent) => agent.id === 'shared'));
  }
});

test('non-file agent entries fail directly, are omitted from listings and mask lower copies', async (t) => {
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
  const source = new URL('../packages/cli/src/session.ts', import.meta.url).href;
  const contextSource = new URL('../packages/cli/src/agents.ts', import.meta.url).href;
  const script = `
    import { listAgents } from ${JSON.stringify(contextSource)};
    import { sessionConfig } from ${JSON.stringify(source)};
    const cwd = process.env.SLOPQ_TEST_CWD;
    const errors = [];
    for (const agent of ['fifo-agent', 'link-agent', 'device-agent']) {
      try { await sessionConfig({ agent, cwd, model: 'faux/faux-1' }); } catch (error) { errors.push(error.message); }
    }
    const listed = listAgents(cwd).map((agent) => agent.id);
    const bundled = (await sessionConfig({ model: 'faux/faux-1', agent: 'worker', cwd })).systemPrompt;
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

test('agents() reports effective agents sorted by ID with paths and masks invalid nearer copies', async (t) => {
  const { env, extension } = localHome(t);
  extension('boom.mjs', `throw new Error('extension loaded')`);
  const { project, nested } = gitProject(env.HOME);
  const globalWorker = describedAgent(env.HOME, 'worker', 'Global worker');
  const projectWorker = describedAgent(project, 'worker', 'Project worker');
  const nestedWorker = describedAgent(nested, 'worker', 'Nested worker', ['bash', 'worker']);
  const projectMasked = describedAgent(project, 'masked', 'Project masked');
  describedAgent(env.HOME, 'masked', 'Global masked');
  writeAgent(nested, 'masked', '---\nname: wrong\ndescription: Broken\n---\nBroken');
  const plain = writeAgent(nested, 'plain', '---\ntools: [bash]\n---\nPlain');

  let agents = await slopq.agents({ cwd: nested });
  assert.deepEqual(
    agents.map((entry) => entry.id),
    agents.map((entry) => entry.id).sort(),
  );
  assert.ok(agents.every((entry) => isAbsolute(entry.path)));
  assert.deepEqual(
    agents.find((entry) => entry.id === 'worker'),
    {
      id: 'worker',
      description: 'Nested worker',
      tools: ['bash', 'plan_get', 'worker'],
      path: nestedWorker,
    },
  );
  assert.equal(
    agents.find((entry) => entry.id === 'masked'),
    undefined,
  );
  assert.deepEqual(
    agents.find((entry) => entry.id === 'plain'),
    {
      id: 'plain',
      description: undefined,
      tools: ['bash'],
      path: plain,
    },
  );
  assert.equal(agents.find((entry) => entry.id === 'default')?.path, bundled('default.md'));

  agents = await slopq.agents({ cwd: project });
  assert.equal(agents.find((entry) => entry.id === 'masked')?.path, projectMasked);
  assert.equal(agents.find((entry) => entry.id === 'worker')?.path, projectWorker);

  rmSync(nestedWorker);
  assert.equal(
    (await slopq.agents({ cwd: nested })).find((entry) => entry.id === 'worker')?.path,
    projectWorker,
  );
  rmSync(projectWorker);
  assert.equal(
    (await slopq.agents({ cwd: nested })).find((entry) => entry.id === 'worker')?.path,
    globalWorker,
  );
  rmSync(globalWorker);
  const worker = bundledWorker();
  assert.deepEqual(
    (await slopq.agents({ cwd: nested })).find((entry) => entry.id === 'worker'),
    {
      id: 'worker',
      description: worker.description,
      tools: worker.tools,
      path: join(env.XDG_CONFIG_HOME, 'slopq/packages/node_modules/@slopq/worker/agents/worker.md'),
    },
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('inventory agrees with composed prompts for agents, skills and instructions', async (t) => {
  const { env } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  const global = writeAgents(join(env.HOME, '.agents'), 'Global rules');
  const root = writeAgents(project, 'Root rules');
  const leaf = writeAgents(nested, 'Nested rules');
  describedAgent(nested, 'caller', 'Caller agent', ['bash', 'worker']);
  describedAgent(nested, 'helper', 'Helper agent', []);
  writeAgent(nested, 'plain', '---\ntools: []\n---\nPlain');
  describedAgent(env.HOME, 'global-agent', 'Global agent', []);
  const betaSkill = describedSkill(nested, 'b-skill', 'Beta skill');
  const alphaSkill = describedSkill(nested, 'a-skill', 'Alpha skill');
  const globalSkill = describedSkill(env.HOME, 'global-skill', 'Global skill');

  const config = await sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: nested });
  const scope = createSlopq(config);
  const prompt = config.systemPrompt;
  assert.equal(await scope.prompt({ agent: 'caller' }), prompt);
  const agents = await scope.agents();
  assert.ok(agents.some((entry) => entry.id === 'caller'));
  assert.ok(agents.some((entry) => entry.id === 'plain' && entry.description === undefined));
  const described = agents
    .filter(({ id, description }) => id !== 'caller' && description)
    .map(({ id, description, tools }) => ({ id, description: description ?? '', tools }));
  assert.equal(
    prompt,
    expectedPrompt('Secret caller', nested, {
      instructions: [
        [global, 'Global rules'],
        [root, 'Root rules'],
        [leaf, 'Nested rules'],
      ],
      skills: [
        { id: 'a-skill', description: 'Alpha skill', path: alphaSkill },
        { id: 'b-skill', description: 'Beta skill', path: betaSkill },
        { id: 'global-skill', description: 'Global skill', path: globalSkill },
        shippedSkill(env),
      ],
      agents: described,
    }),
  );
});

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
    timeout: 10000,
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

test('CLI agents and skills align IDs and shorten home paths in a terminal, while pipes stay full TSV', async (t) => {
  const { env, ok } = localHome(t);
  const { nested } = gitProject(env.HOME);
  for (const { id } of listAgents(nested)) writeAgent(nested, id, '---\nname: wrong\n---\nBroken');
  describedAgent(nested, 'a', 'Short', []);
  describedAgent(nested, 'longer-id', 'Longer', ['bash']);
  const sSkill = describedSkill(nested, 's', 'Short skill');
  const longSkill = describedSkill(nested, 'long-skill', 'Long skill');
  const shipped = shippedSkill(env);
  writeAgents(nested, 'Nested rules');
  function terminal(command: string, cwd: string) {
    const child = scriptSync(`exec "$NODE" "$BIN" ${command} --cwd "$CWD"`, {
      ...env,
      NODE: process.execPath,
      BIN: bin,
      CWD: cwd,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.replace(/\r\n/g, '\n').replace(/\n$/, '');
  }
  function short(path: string) {
    return path.startsWith(`${env.HOME}/`) ? `~${path.slice(env.HOME.length)}` : path;
  }

  const agents = await slopq.agents({ cwd: nested });
  assert.deepEqual(
    agents.map(({ id }) => id),
    ['a', 'longer-id'],
  );
  const agentWidth = Math.max('agent'.length, ...agents.map(({ id }) => id.length));
  assert.deepEqual(terminal('agents', nested).split('\n'), [
    `agent${' '.repeat(agentWidth - 'agent'.length + 2)}path`,
    ...agents.map(({ id, path }) => `${id}${' '.repeat(agentWidth - id.length + 2)}${short(path)}`),
  ]);
  assert.equal(
    ok(['agents', '--cwd', nested]),
    `${agents.map(({ id, path }) => `${id}\t${path}`).join('\n')}\n`,
  );

  assert.deepEqual(terminal('skills', nested).split('\n'), [
    'skill       path',
    `long-skill  ${short(longSkill)}`,
    `s${' '.repeat(11)}${short(sSkill)}`,
    `slopq${' '.repeat(7)}${short(shipped.path)}`,
  ]);
  assert.equal(
    ok(['skills', '--cwd', nested]),
    `long-skill\t${longSkill}\ns\t${sSkill}\nslopq\t${shipped.path}\n`,
  );

  const instructions = join(nested, 'AGENTS.md');
  assert.equal(terminal('instructions', nested), short(instructions));
  assert.equal(ok(['instructions', '--cwd', nested]), `${instructions}\n`);

  const sibling = `${env.HOME}2`;
  mkdirSync(sibling);
  const outsidePath = describedAgent(sibling, 'outside', 'Outside', []);
  const outside = terminal('agents', sibling);
  assert.ok(outside.includes(outsidePath));
  assert.ok(!outside.includes('~2'));
  assert.ok(ok(['agents', '--cwd', sibling]).includes(`outside\t${outsidePath}\n`));
});

test('CLI inventory rejects unknown options and extra arguments', async (t) => {
  const { fail, cli } = home(t);
  for (const args of [
    ['agents', 'extra'],
    ['agents', '--bad'],
    ['agents', '--cwd'],
    ['skills', 'extra'],
    ['skills', '--unknown'],
    ['skills', '--cwd=x', 'extra'],
    ['instructions', 'extra'],
    ['instructions', '--bad'],
    ['instructions', '--cwd'],
    ['prompt', 'extra'],
    ['prompt', '--bad'],
    ['prompt', '--cwd'],
    ['prompt', '--agent'],
  ]) {
    assert.match(fail(args), /^error: /);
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
    const tty = scriptSync(`exec "$NODE" "$BIN" ${command} --cwd "$CWD"`, {
      ...env,
      NODE: process.execPath,
      BIN: bin,
      CWD: project,
    });
    assert.equal(tty.error, undefined);
    assert.equal(tty.status, 0, tty.stderr);
    const shortPath = shipped.path.replace(env.HOME, '~');
    assert.equal(
      tty.stdout,
      command === 'skills'
        ? `${warning}\r\nskill  path\r\nslopq  ${shortPath}\r\n`
        : `${warning}\r\n`,
    );
  }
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
