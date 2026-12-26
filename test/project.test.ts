import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { slopq } from 'slopq';

import { createSlopq } from '../src/api.ts';
import { listAgents, readAgent } from '../src/project.ts';
import { createSession, loadSession, sessionConfig } from '../src/session.ts';
import { oneLine, sanitizeText } from '../src/text.ts';
import { freshAgent } from './support/agent.ts';
import { faux } from './support/faux.ts';
import {
  bin,
  gitProject,
  home,
  localHome,
  scriptSync,
  until,
  withEnvironment,
  writeAgent,
  writeAgents,
  writeSkill,
} from './support/home.ts';
import { planTools } from './support/plan-fixture.ts';
import { toolHome } from './support/tool-helpers.ts';

const guidance = 'Project-specific instructions and guidelines:';

const agentsGuidance = 'Agents the worker tool can start:';

const skillsGuidance = 'Skills to read when a task matches their description:';

function skillAt(root: string, folder: string, id: string, description = id) {
  const dir = join(root, '.agents', 'skills', folder);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  writeFileSync(path, `---\nname: ${id}\ndescription: ${description}\n---\nSECRET`);
  return path;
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

function reverseReadDir(t: TestContext, onRead?: (dir: unknown) => void) {
  const readDir = fs.readdirSync;
  function name(entry: unknown) {
    return typeof entry === 'string' ? entry : (entry as fs.Dirent).name;
  }
  t.mock.method(fs, 'readdirSync', ((...args: unknown[]) => {
    onRead?.(args[0]);
    const entries = Reflect.apply(readDir, fs, args) as unknown[];
    return entries.sort((a, b) => (name(a) < name(b) ? 1 : name(a) > name(b) ? -1 : 0));
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test('composes global then Git root through nested AGENTS.md blocks after the agent prompt', (t) => {
  const { env } = localHome(t);
  const outer = join(env.HOME, 'outer');
  const project = join(outer, 'repo');
  const nested = join(project, 'a', 'b');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const global = join(env.HOME, '.agents', 'AGENTS.md');
  const root = join(project, 'AGENTS.md');
  const leaf = join(nested, 'AGENTS.md');
  writeAgents(join(env.HOME, '.agents'), 'Global & home');
  writeAgents(project, '# Root\nRoot rules');
  writeAgents(nested, 'Nested rules');
  writeAgents(outer, 'OUTSIDE');
  writeAgents(join(project, 'a', 'sibling'), 'SIBLING');
  const config = sessionConfig({ model: 'faux/faux-1', cwd: nested });
  assert.deepEqual(config.tools, []);
  assert.equal(
    config.systemPrompt,
    [
      'You are a helpful assistant.',
      '',
      guidance,
      '',
      `<instructions source="${global}">`,
      'Global & home',
      '</instructions>',
      '',
      `<instructions source="${root}">`,
      '# Root\nRoot rules',
      '</instructions>',
      '',
      `<instructions source="${leaf}">`,
      'Nested rules',
      '</instructions>',
      '',
      ...withEnvironment('', nested).split('\n'),
    ].join('\n'),
  );
});

test('non-Git lookup uses only cwd and ignores ancestors and siblings', (t) => {
  const { env } = localHome(t);
  const parent = join(env.HOME, 'plain', 'parent');
  const cwd = join(parent, 'child');
  const sibling = join(parent, 'sibling');
  writeAgents(parent, 'PARENT');
  writeAgents(cwd, 'CHILD');
  writeAgents(sibling, 'SIBLING');
  const config = sessionConfig({ model: 'faux/faux-1', cwd });
  assert.equal(
    config.systemPrompt,
    [
      'You are a helpful assistant.',
      '',
      guidance,
      '',
      `<instructions source="${join(cwd, 'AGENTS.md')}">`,
      'CHILD',
      '</instructions>',
      '',
      ...withEnvironment('', cwd).split('\n'),
    ].join('\n'),
  );
});

test('preserves raw instruction text and source paths', (t) => {
  const { env } = localHome(t);
  const special = `p&<>"'\n\t`;
  const cwd = join(env.HOME, special);
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'AGENTS.md'), 'A & B < C > D "double" \'single\'\n# Heading');
  const config = sessionConfig({ model: 'faux/faux-1', cwd });
  assert.equal(
    config.systemPrompt,
    [
      'You are a helpful assistant.',
      '',
      guidance,
      '',
      `<instructions source="${env.HOME}/p&<>"'\n\t/AGENTS.md">`,
      'A & B < C > D "double" \'single\'',
      '# Heading',
      '</instructions>',
      '',
      ...withEnvironment('', cwd).split('\n'),
    ].join('\n'),
  );
});

test('skips missing, non-file and whitespace-only AGENTS.md and surfaces read errors', (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  writeFileSync(join(agentDir, 'plain.md'), '---\ntools: []\n---\n\nPlain prompt\n\n');
  const missing = join(env.HOME, 'missing');
  mkdirSync(missing);
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: missing }).systemPrompt,
    withEnvironment('Plain prompt', missing),
  );
  const nonFile = join(env.HOME, 'non-file');
  mkdirSync(nonFile);
  mkdirSync(join(nonFile, 'AGENTS.md'));
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: nonFile }).systemPrompt,
    withEnvironment('Plain prompt', nonFile),
  );
  const blank = join(env.HOME, 'blank');
  mkdirSync(blank);
  writeFileSync(join(blank, 'AGENTS.md'), ' \n\t ');
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: blank }).systemPrompt,
    withEnvironment('Plain prompt', blank),
  );
  const denied = join(env.HOME, 'denied');
  mkdirSync(denied);
  const deniedFile = join(denied, 'AGENTS.md');
  writeFileSync(deniedFile, 'Denied');
  chmodSync(deniedFile, 0o000);
  try {
    if (process.getuid?.() !== 0)
      assert.throws(
        () => sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: denied }),
        /EACCES/,
      );
  } finally {
    chmodSync(deniedFile, 0o600);
  }
});

test('emits shared AGENTS.md once at its project position when the chain includes ~/.agents', (t) => {
  const { env } = localHome(t);
  mkdirSync(join(env.HOME, '.git'), { recursive: true });
  const cwd = join(env.HOME, '.agents', 'work');
  mkdirSync(cwd, { recursive: true });
  writeAgents(env.HOME, 'HOME ROOT');
  writeAgents(join(env.HOME, '.agents'), 'SHARED HOME');
  writeAgents(cwd, 'WORK');
  const config = sessionConfig({ model: 'faux/faux-1', cwd });
  const shared = `<instructions source="${join(env.HOME, '.agents', 'AGENTS.md')}">`;
  assert.equal(config.systemPrompt.split(shared).length - 1, 1);
  const homeRoot = config.systemPrompt.indexOf(
    `<instructions source="${join(env.HOME, 'AGENTS.md')}">`,
  );
  const sharedAt = config.systemPrompt.indexOf(shared);
  const work = config.systemPrompt.indexOf(`<instructions source="${join(cwd, 'AGENTS.md')}">`);
  assert.ok(homeRoot !== -1 && sharedAt > homeRoot && work > sharedAt);
});

test('composes instructions for agents without tools and avoids leading blank lines', (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const project = join(env.HOME, 'project');
  writeAgents(project, 'Project rules');
  writeFileSync(join(agentDir, 'empty.md'), '---\n---\n');
  const defaultConfig = sessionConfig({ model: 'faux/faux-1', cwd: project });
  assert.deepEqual(defaultConfig.tools, []);
  assert.ok(defaultConfig.systemPrompt.startsWith(`You are a helpful assistant.\n\n${guidance}`));
  const empty = sessionConfig({ model: 'faux/faux-1', agent: 'empty', cwd: project });
  assert.equal(
    empty.systemPrompt,
    [
      guidance,
      '',
      `<instructions source="${join(project, 'AGENTS.md')}">`,
      'Project rules',
      '</instructions>',
      '',
      ...withEnvironment('', project).split('\n'),
    ].join('\n'),
  );
  assert.ok(!empty.systemPrompt.startsWith('\n'));
  const bare = join(env.HOME, 'bare');
  mkdirSync(bare);
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'empty', cwd: bare }).systemPrompt,
    withEnvironment('', bare),
  );
});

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
  assert.equal(sent, sessionConfig({ model: 'faux/faux-1', cwd: project }).systemPrompt);
  assert.ok(sent.includes('New rules'));
  assert.ok(!sent.includes('Old rules'));
});

test('a session resumed on a later day sends exactly its saved prompt', async (t) => {
  const { env, json } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const created = createSession({ model: 'faux/faux-1', cwd: env.HOME });
  const saved = json(created.id, 'meta').systemPrompt;
  assert.ok(saved.endsWith('date: 2026-01-02\n</environment>'));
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
  const { project, nested } = gitProject(env.HOME);
  writeFileSync(join(project, 'AGENTS.md'), 'Old root rules');
  const parent = ok([
    'new',
    '--agent',
    'orchestrator',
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

test('appends sorted agent and skill catalogs with raw descriptions for gated tools', (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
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
  const prompt = sessionConfig({
    model: 'faux/faux-1',
    agent: 'caller',
    cwd: project,
  }).systemPrompt;
  const catalogStart = prompt.indexOf(agentsGuidance);
  assert.ok(prompt.startsWith(`Caller prompt\n\n${guidance}\n\n<instructions source=`));
  assert.ok(catalogStart > prompt.indexOf('</instructions>'));
  assert.equal(
    prompt.slice(catalogStart),
    [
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
      '<agent>',
      '<name>explorer</name>',
      '<description>Read-only codebase search for anything beyond one targeted search, or before editing unfamiliar code.</description>',
      '<tools>bash</tools>',
      '</agent>',
      '<agent>',
      '<name>researcher</name>',
      '<description>Web research with cited sources for external docs, versions, or current facts, instead of searching and fetching pages yourself.</description>',
      '<tools>bash, web_search, web_fetch</tools>',
      '</agent>',
      '<agent>',
      '<name>reviewer</name>',
      '<description>Independent review of a diff, plan, or finished change before claiming non-trivial work is done.</description>',
      '<tools>bash</tools>',
      '</agent>',
      '</available_agents>',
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
      ...withEnvironment('', project).split('\n'),
    ].join('\n'),
  );
  assert.doesNotMatch(
    prompt,
    /SECRET AGENT BODY|SECRET SKILL BODY|SECRET DEFAULT BODY|SECRET DELEGATOR BODY/,
  );
  assert.ok(!prompt.includes('<name>caller</name>'));
  assert.ok(!prompt.includes('<name>worker</name>'));
  const noTools = sessionConfig({
    model: 'faux/faux-1',
    agent: 'no-tools',
    cwd: project,
  }).systemPrompt;
  assert.ok(noTools.includes('<instructions source='));
  assert.ok(!noTools.includes(agentsGuidance));
  assert.ok(!noTools.includes(skillsGuidance));
  assert.ok(!noTools.includes('<available_agents>'));
  assert.ok(!noTools.includes('<available_skills>'));
});

test('catalogs are independent and gated by bash and worker', (t) => {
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
    ['neither', 'custom'],
  ]) {
    writeFileSync(
      join(agentDir, `${agent}.md`),
      `---\nname: ${agent}\ntools: [${tools}]\n---\n${agent} prompt`,
    );
  }
  function prompt(agent: string) {
    return sessionConfig({ model: 'faux/faux-1', agent, cwd }).systemPrompt;
  }

  const bashOnly = prompt('bash-only');
  assert.ok(bashOnly.includes(skillsGuidance));
  assert.ok(bashOnly.includes('<available_skills>'));
  assert.ok(!bashOnly.includes(agentsGuidance));
  assert.ok(!bashOnly.includes('<available_agents>'));

  const workerOnly = prompt('worker-only');
  assert.ok(workerOnly.includes(agentsGuidance));
  assert.ok(workerOnly.includes('<available_agents>'));
  assert.ok(!workerOnly.includes(skillsGuidance));
  assert.ok(!workerOnly.includes('<available_skills>'));

  const both = prompt('both');
  assert.ok(both.includes(agentsGuidance) && both.includes(skillsGuidance));
  assert.ok(both.indexOf(agentsGuidance) < both.indexOf(skillsGuidance));
  assert.equal(prompt('neither'), withEnvironment('neither prompt', cwd));
});

test('omits catalog guidance when both catalogs are empty', (t) => {
  const { env, agentDir } = localHome(t);
  writeFileSync(join(agentDir, 'solo.md'), '---\nname: solo\ntools: [bash, worker]\n---\nSolo');
  writeFileSync(join(agentDir, 'worker.md'), '---\nname: worker\ntools: []\n---\nWorker');
  writeFileSync(join(agentDir, 'explorer.md'), '---\nname: explorer\ntools: []\n---\nExplorer');
  writeFileSync(
    join(agentDir, 'researcher.md'),
    '---\nname: researcher\ntools: []\n---\nResearcher',
  );
  writeFileSync(join(agentDir, 'reviewer.md'), '---\nname: reviewer\ntools: []\n---\nReviewer');
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\nname: orchestrator\ntools: []\n---\nOrchestrator',
  );
  const cwd = join(env.HOME, 'empty');
  mkdirSync(cwd);
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'solo', cwd }).systemPrompt,
    withEnvironment('Solo', cwd),
  );
});

test('skills prefer the nearest valid copy and follow symlinks', (t) => {
  const { env, agentDir } = localHome(t);
  writeFileSync(join(agentDir, 'caller.md'), '---\nname: caller\ntools: [bash]\n---\nCaller');
  writeFileSync(join(agentDir, 'worker.md'), '---\nname: worker\ntools: []\n---\nWorker');
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\nname: orchestrator\ntools: []\n---\nOrchestrator',
  );
  const project = join(env.HOME, 'repo');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  function skill(root: string, id: string, description: string) {
    return writeSkill(
      root,
      id,
      `---\nname: '${id}'\ndescription: '${description}'\n---\nSECRET ${id} BODY`,
    );
  }
  skill(env.HOME, 'shared', 'Global shared');
  skill(env.HOME, 'global-only', 'Global only');
  skill(env.HOME, 'masked', 'Global masked');
  skill(env.HOME, 'mismatch', 'Global mismatch');
  skill(project, 'shared', 'Root shared');
  skill(project, 'root-only', 'Root only');
  skill(project, 'masked', 'Root masked');
  skill(project, 'mismatch', 'Root mismatch');
  skill(project, 'empty-near', 'Root empty-near');
  skill(nested, 'shared', 'Nested shared');
  writeSkill(nested, 'masked', '---\nname: masked\n');
  writeSkill(nested, 'mismatch', "---\nname: other\ndescription: 'Nested mismatch'\n---\nSECRET");
  mkdirSync(join(nested, '.agents', 'skills', 'empty-near'), { recursive: true });
  const target = join(env.HOME, 'target-skill');
  mkdirSync(target, { recursive: true });
  writeFileSync(
    join(target, 'SKILL.md'),
    "---\nname: linked\ndescription: 'Linked skill'\n---\nSECRET linked BODY",
  );
  symlinkSync(target, join(nested, '.agents', 'skills', 'linked'), 'dir');
  if (process.getuid?.() !== 0) {
    skill(project, 'unreadable', 'Root unreadable');
    writeSkill(
      nested,
      'unreadable',
      "---\nname: unreadable\ndescription: 'Nested unreadable'\n---\nSECRET",
    );
    chmodSync(join(nested, '.agents', 'skills', 'unreadable', 'SKILL.md'), 0o000);
  }
  const prompt = sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: nested }).systemPrompt;
  const section = prompt.slice(
    prompt.indexOf('<available_skills>'),
    prompt.indexOf('</available_skills>'),
  );
  function location(root: string, id: string) {
    return join(root, '.agents', 'skills', id, 'SKILL.md');
  }
  assert.ok(
    section.includes(
      `<name>shared</name>\n<description>Nested shared</description>\n<location>${location(nested, 'shared')}</location>`,
    ),
  );
  assert.ok(!section.includes('Root shared') && !section.includes('Global shared'));
  assert.ok(
    section.includes(`<name>root-only</name>`) &&
      section.includes(`<location>${location(project, 'root-only')}</location>`),
  );
  assert.ok(
    section.includes(`<name>global-only</name>`) &&
      section.includes(`<location>${location(env.HOME, 'global-only')}</location>`),
  );
  assert.ok(
    section.includes(`<name>empty-near</name>`) &&
      section.includes(`<location>${location(project, 'empty-near')}</location>`),
  );
  assert.ok(!section.includes(location(nested, 'empty-near')));
  assert.ok(
    section.includes(`<name>linked</name>`) &&
      section.includes(`<location>${location(nested, 'linked')}</location>`),
  );
  assert.ok(section.includes(location(project, 'masked')));
  assert.ok(section.includes(location(project, 'mismatch')));
  assert.ok(!section.includes('SECRET'));
  if (process.getuid?.() !== 0) assert.ok(section.includes(location(project, 'unreadable')));
});

test('non-file skills fall back to lower copies without hanging', (t) => {
  const { env, agentDir } = localHome(t);
  writeFileSync(join(agentDir, 'caller.md'), '---\nname: caller\ntools: [bash]\n---\nCaller');
  writeFileSync(join(agentDir, 'worker.md'), '---\nname: worker\ntools: []\n---\nWorker');
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\nname: orchestrator\ntools: []\n---\nOrchestrator',
  );
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  for (const id of ['fifo-skill', 'link-skill', 'device-skill']) {
    writeSkill(env.HOME, id, `---\nname: '${id}'\ndescription: 'Lower ${id}'\n---\nSECRET`);
  }
  const skills = join(project, '.agents', 'skills');
  const fifoDir = join(skills, 'fifo-skill');
  mkdirSync(fifoDir, { recursive: true });
  const fifo = join(fifoDir, 'SKILL.md');
  const fifoTarget = join(env.HOME, 'target-skill-fifo');
  for (const path of [fifo, fifoTarget]) {
    const made = spawnSync('mkfifo', [path], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
  }
  const linkDir = join(skills, 'link-skill');
  mkdirSync(linkDir, { recursive: true });
  symlinkSync(fifoTarget, join(linkDir, 'SKILL.md'));
  const deviceDir = join(skills, 'device-skill');
  mkdirSync(deviceDir, { recursive: true });
  symlinkSync('/dev/null', join(deviceDir, 'SKILL.md'));
  writeSkill(project, 'ok-skill', "---\nname: ok-skill\ndescription: 'OK skill'\n---\nSECRET OK");
  const source = new URL('../src/session.ts', import.meta.url).href;
  const script = `
    import { sessionConfig } from ${JSON.stringify(source)};
    console.log(JSON.stringify(sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: process.env.SLOPQ_TEST_CWD }).systemPrompt));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...env, SLOPQ_TEST_CWD: project },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const prompt = JSON.parse(child.stdout);
  const section = prompt.slice(
    prompt.indexOf('<available_skills>'),
    prompt.indexOf('</available_skills>'),
  );
  assert.ok(section.includes('<name>ok-skill</name>'));
  for (const id of ['fifo-skill', 'link-skill', 'device-skill']) {
    assert.ok(section.includes(`Lower ${id}`));
  }
});

test('skips unlistable agent directories while direct unreadable agents still fail', (t) => {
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
  writeFileSync(join(agentDir, 'worker.md'), '---\nname: worker\ntools: []\n---\nWorker');
  writeFileSync(join(agentDir, 'explorer.md'), '---\nname: explorer\ntools: []\n---\nExplorer');
  writeFileSync(
    join(agentDir, 'researcher.md'),
    '---\nname: researcher\ntools: []\n---\nResearcher',
  );
  writeFileSync(join(agentDir, 'reviewer.md'), '---\nname: reviewer\ntools: []\n---\nReviewer');
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\nname: orchestrator\ntools: []\n---\nOrchestrator',
  );
  chmodSync(localAgents, 0o111);
  try {
    assert.equal(
      sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: project }).systemPrompt,
      withEnvironment('Caller', project),
    );
    const unreadable = join(agentDir, 'unreadable.md');
    writeFileSync(unreadable, 'Secret');
    chmodSync(unreadable, 0o000);
    try {
      assert.throws(
        () => sessionConfig({ model: 'faux/faux-1', agent: 'unreadable', cwd: project }),
        /EACCES/,
      );
    } finally {
      chmodSync(unreadable, 0o600);
    }
  } finally {
    chmodSync(localAgents, 0o755);
  }
});

test('composes prompts when the home has no ~/.agents directory', (t) => {
  const { env } = localHome(t);
  const missingHome = join(env.HOME, 'missing-home');
  mkdirSync(missingHome);
  env.HOME = missingHome;
  const cwd = join(missingHome, 'project');
  mkdirSync(cwd);
  writeAgents(cwd, 'Project rules');
  const prompt = sessionConfig({ model: 'faux/faux-1', cwd }).systemPrompt;
  assert.ok(prompt.includes('Project rules'));
  assert.ok(!prompt.includes(join(missingHome, '.agents')));
});

test('keeps a project AGENTS.md symlink after the global AGENTS.md block', (t) => {
  const { env } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  const global = join(env.HOME, '.agents', 'AGENTS.md');
  const root = join(project, 'AGENTS.md');
  const leaf = join(nested, 'AGENTS.md');
  writeAgents(join(env.HOME, '.agents'), 'Global rules');
  writeAgents(project, 'Root rules');
  symlinkSync(global, leaf);
  const expected = [global, root, leaf];
  const config = sessionConfig({ model: 'faux/faux-1', cwd: nested });
  const sources = [...config.systemPrompt.matchAll(/<instructions source="([^"]*)">/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(sources, expected);
  assert.ok(config.systemPrompt.includes('Global rules\n</instructions>'));
  assert.ok(config.systemPrompt.includes('Root rules\n</instructions>'));
  assert.deepEqual(createSlopq().instructions({ cwd: nested }), expected);
});

test('nested skills and agents are listed, cataloged and usable for new sessions', (t) => {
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
  assert.deepEqual(scope.skills({ cwd: project }), [
    { id: 'unslop', description: 'Nested skill', path: skillPath },
  ]);
  assert.deepEqual(
    scope.agents({ cwd: project }).find((agent) => agent.id === 'nested-reviewer'),
    {
      id: 'nested-reviewer',
      description: 'Nested reviewer',
      tools: [],
      path: agentPath,
    },
  );
  const prompt = sessionConfig({
    model: 'faux/faux-1',
    agent: 'caller',
    cwd: project,
  }).systemPrompt;
  assert.ok(
    prompt.includes(
      `<name>unslop</name>\n<description>Nested skill</description>\n<location>${skillPath}</location>`,
    ),
  );
  assert.ok(
    prompt.includes('<name>nested-reviewer</name>\n<description>Nested reviewer</description>'),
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
  assert.equal(json(id, 'meta').systemPrompt, withEnvironment('Nested reviewer prompt', project));
});

test('a skill folder is a leaf and a root SKILL.md is not a skill', (t) => {
  const { env } = localHome(t);
  const project = join(env.HOME, 'project');
  const path = skillAt(project, 'group/container', 'container', 'Container');
  skillAt(project, 'group/container/nested', 'nested', 'Must not load');
  writeFileSync(
    join(project, '.agents', 'skills', 'SKILL.md'),
    '---\nname: skills\ndescription: Root\n---\nSECRET',
  );
  assert.deepEqual(createSlopq().skills({ cwd: project }), [
    { id: 'container', description: 'Container', path },
  ]);
});

test('recursive loading skips dot-folders and node_modules', (t) => {
  const { env } = localHome(t);
  const project = join(env.HOME, 'project');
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
  assert.deepEqual(scope.skills({ cwd: project }), [
    { id: 'visible-skill', description: 'visible-skill', path: skillPath },
  ]);
  const agents = scope.agents({ cwd: project });
  assert.equal(agents.find((agent) => agent.id === 'visible-agent')?.path, agentPath);
  for (const id of ['hidden-agent', 'module-agent', 'nested-hidden-agent', 'nested-module-agent'])
    assert.ok(!agents.some((agent) => agent.id === id), id);
});

test('recursive duplicates prefer nearer sources, then shallowest and alphabetical paths', (t) => {
  const { env } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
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
  const skills = scope.skills({ cwd: nested });
  assert.equal(skills.find((skill) => skill.id === 'source')?.path, nearSkill);
  assert.equal(skills.find((skill) => skill.id === 'shallow')?.path, shallowSkill);
  assert.equal(skills.find((skill) => skill.id === 'tie')?.path, firstSkill);
  const agents = scope.agents({ cwd: nested });
  assert.equal(agents.find((agent) => agent.id === 'source')?.path, nearAgent);
  assert.equal(agents.find((agent) => agent.id === 'shallow')?.path, shallowAgent);
  assert.equal(agents.find((agent) => agent.id === 'tie')?.path, firstAgent);
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'source', cwd: nested }).systemPrompt,
    withEnvironment('Near agent prompt', nested),
  );
});

test('a malformed shallow skill falls back to a deeper copy', (t) => {
  const { env } = localHome(t);
  const project = join(env.HOME, 'project');
  const malformed = skillAt(project, 'fallback', 'fallback', 'Malformed');
  writeFileSync(malformed, '---\nname: wrong\ndescription: Malformed\n---\nSECRET');
  const valid = skillAt(project, 'deep/fallback', 'fallback', 'Valid deeper');
  assert.deepEqual(createSlopq().skills({ cwd: project }), [
    { id: 'fallback', description: 'Valid deeper', path: valid },
  ]);
});

test('recursive loading follows directory symlinks and ends cycles', (t) => {
  const { env } = localHome(t);
  const project = join(env.HOME, 'project');
  const target = join(env.HOME, 'target');
  mkdirSync(join(target, 'linked'), { recursive: true });
  writeFileSync(
    join(target, 'linked', 'SKILL.md'),
    '---\nname: linked\ndescription: Linked\n---\nSECRET',
  );
  const group = join(project, '.agents', 'skills', 'group');
  mkdirSync(group, { recursive: true });
  symlinkSync(target, join(group, 'linked'), 'dir');
  symlinkSync(group, join(target, 'cycle'), 'dir');
  assert.deepEqual(createSlopq().skills({ cwd: project }), [
    {
      id: 'linked',
      description: 'Linked',
      path: join(group, 'linked', 'linked', 'SKILL.md'),
    },
  ]);
});

test('aliased directories are revisited for skills and agents', (t) => {
  const { env } = localHome(t);
  const project = join(env.HOME, 'project');
  const skillPath = skillAt(project, 'unslop', 'unslop', 'Aliased skill');
  const skills = join(project, '.agents', 'skills');
  symlinkSync(join(skills, 'unslop'), join(skills, 'aaa'), 'dir');
  agentAt(project, 'zteam', 'reviewer', 'Aliased agent');
  const agents = join(project, '.agents', 'agents');
  symlinkSync(join(agents, 'zteam'), join(agents, 'ateam'), 'dir');
  const scope = createSlopq();
  assert.deepEqual(scope.skills({ cwd: project }), [
    { id: 'unslop', description: 'Aliased skill', path: skillPath },
  ]);
  const aliasedAgent = join(agents, 'ateam', 'reviewer.md');
  assert.equal(
    scope.agents({ cwd: project }).find((agent) => agent.id === 'reviewer')?.path,
    aliasedAgent,
  );
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'reviewer', cwd: project }).systemPrompt,
    withEnvironment('Aliased agent prompt', project),
  );
});

test('a nested agent overrides a bundled agent with the same name', (t) => {
  const { env, ok, json } = localHome(t);
  const project = join(env.HOME, 'project');
  const path = agentAt(project, 'team', 'worker', 'Nested worker');
  assert.equal(
    createSlopq()
      .agents({ cwd: project })
      .find((agent) => agent.id === 'worker')?.path,
    path,
  );
  const id = ok(['new', '--agent', 'worker', '--cwd', project, '--model', 'faux/faux-1']).trim();
  assert.equal(json(id, 'meta').systemPrompt, withEnvironment('Nested worker prompt', project));
});

test('unreadable nested folders do not break other recursive loading', (t) => {
  const { env } = localHome(t);
  if (process.getuid?.() === 0) return;
  const project = join(env.HOME, 'project');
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
    assert.equal(scope.skills({ cwd: project })[0]?.path, skillPath);
    assert.equal(
      scope.agents({ cwd: project }).find((agent) => agent.id === 'visible-agent')?.path,
      agentPath,
    );
  } finally {
    chmodSync(blockedSkill, 0o755);
    chmodSync(blockedAgent, 0o755);
  }
});

test('bad entries are contained per entry for skills, including SKILL.md probes', (t) => {
  const { env } = localHome(t);
  if (process.getuid?.() === 0) return;
  const project = join(env.HOME, 'project');
  const valid = skillAt(project, 'a-valid', 'a-valid', 'Valid');
  const childB = skillAt(project, 'b-probe/0-child', '0-child', 'Child B');
  const childC = skillAt(project, 'c-probe/0-child-c', '0-child-c', 'Child C');
  const skills = join(project, '.agents', 'skills');
  symlinkSync('z-loop', join(skills, 'z-loop'));
  symlinkSync('SKILL.md', join(skills, 'b-probe', 'SKILL.md'));
  const denied = join(env.HOME, 'denied');
  const target = join(denied, 'target');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'file'), 'secret');
  symlinkSync(target, join(skills, 'y-denied'), 'dir');
  symlinkSync(join(target, 'file'), join(skills, 'c-probe', 'SKILL.md'));
  reverseReadDir(t);
  chmodSync(denied, 0o000);
  try {
    const found = createSlopq().skills({ cwd: project });
    assert.deepEqual(
      found.map(({ id }) => id),
      ['0-child', '0-child-c', 'a-valid'],
    );
    assert.equal(found.find(({ id }) => id === '0-child')?.path, childB);
    assert.equal(found.find(({ id }) => id === '0-child-c')?.path, childC);
    assert.equal(found.find(({ id }) => id === 'a-valid')?.path, valid);
  } finally {
    chmodSync(denied, 0o755);
  }
});

test('bad entries are contained per entry for agents and matching errors still mask', (t) => {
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
    const found = createSlopq().agents({ cwd: project });
    assert.equal(found.find(({ id }) => id === 'a-valid')?.path, valid);
    assert.ok(!found.some(({ id }) => id === 'z-loop'));
    assert.ok(!found.some(({ id }) => id === 'y-denied'));
    assert.throws(() => readAgent('z-loop', project), /ELOOP/);
    assert.throws(() => readAgent('y-denied', project), /EACCES/);
    assert.equal(
      sessionConfig({ model: 'faux/faux-1', agent: 'a-valid', cwd: project }).systemPrompt,
      withEnvironment('Valid agent prompt', project),
    );
  } finally {
    chmodSync(denied, 0o755);
  }
});

test('nested agent errors mask farther copies and listAgents walks each source once', (t) => {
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
    assert.equal(readAgent('direct', nested).path, direct);
    assert.equal(rootReads, 0);
    rootReads = 0;
    const found = createSlopq().agents({ cwd: nested });
    assert.ok(!found.some(({ id }) => id === 'broken'));
    assert.ok(!found.some(({ id }) => id === 'unreadable'));
    assert.equal(found.find(({ id }) => id === 'direct')?.path, direct);
    assert.equal(rootReads, 1);
  } finally {
    chmodSync(unreadable, 0o600);
  }
});

test('a dangling direct agent masks farther copies consistently', (t) => {
  const { env } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  agentAt(project, '', 'dangling', 'Far dangling');
  const agents = join(nested, '.agents', 'agents');
  mkdirSync(agents, { recursive: true });
  symlinkSync(join(env.HOME, 'missing'), join(agents, 'dangling.md'));
  assert.throws(() => readAgent('dangling', nested), /ENOENT/);
  assert.ok(
    !createSlopq()
      .agents({ cwd: nested })
      .some(({ id }) => id === 'dangling'),
  );
});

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

test('agent discovery keeps a shared orchestrator override without a name', (t) => {
  const { env, agentDir } = localHome(t);
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\ndescription: Override\ntools: [bash]\n---\nSecret override prompt',
  );
  assert.deepEqual(
    listAgents(env.HOME).find((agent) => agent.id === 'orchestrator'),
    {
      id: 'orchestrator',
      description: 'Override',
      tools: ['bash'],
      path: join(agentDir, 'orchestrator.md'),
    },
  );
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
  return fileURLToPath(new URL(`../agents/${name}`, import.meta.url));
}

test('agents() reports effective agents sorted by ID with paths and masks invalid nearer copies', (t) => {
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

  let agents = slopq.agents({ cwd: nested });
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
      tools: ['bash', 'worker'],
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
  assert.ok(existsSync(bundled('default.md')));

  agents = slopq.agents({ cwd: project });
  assert.equal(agents.find((entry) => entry.id === 'masked')?.path, projectMasked);
  assert.equal(agents.find((entry) => entry.id === 'worker')?.path, projectWorker);

  rmSync(nestedWorker);
  assert.equal(
    slopq.agents({ cwd: nested }).find((entry) => entry.id === 'worker')?.path,
    projectWorker,
  );
  rmSync(projectWorker);
  assert.equal(
    slopq.agents({ cwd: nested }).find((entry) => entry.id === 'worker')?.path,
    globalWorker,
  );
  rmSync(globalWorker);
  assert.deepEqual(
    slopq.agents({ cwd: nested }).find((entry) => entry.id === 'worker'),
    {
      id: 'worker',
      description:
        'Multi-step implementation, debugging loops (reproduce, fix, verify), wide repetitive edits, and test or build runs whose output you need summarized.',
      tools: ['bash', 'plan_get'],
      path: bundled('worker.md'),
    },
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('skills() reports sorted skills and skips malformed nearer copies', (t) => {
  const { env } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  const globalOnly = describedSkill(env.HOME, 'global-only', 'Global only');
  describedSkill(env.HOME, 'shared', 'Global shared');
  const globalMasked = describedSkill(env.HOME, 'masked', 'Global masked');
  describedSkill(project, 'shared', 'Root shared');
  const rootMasked = describedSkill(project, 'masked', 'Root masked');
  const nestedShared = describedSkill(nested, 'shared', 'Nested shared');
  const nearOnly = describedSkill(nested, 'near-only', 'Near only');
  writeSkill(nested, 'masked', "---\nname: other\ndescription: 'Nested mask'\n---\nSECRET");
  const skills = slopq.skills({ cwd: nested });
  assert.deepEqual(skills, [
    { id: 'global-only', description: 'Global only', path: globalOnly },
    { id: 'masked', description: 'Root masked', path: rootMasked },
    { id: 'near-only', description: 'Near only', path: nearOnly },
    { id: 'shared', description: 'Nested shared', path: nestedShared },
  ]);
  assert.ok(skills.every((entry) => isAbsolute(entry.path)));
  assert.ok(!skills.some((entry) => entry.path === globalMasked));
});

test('instructions() returns contributing AGENTS.md paths in prompt order', (t) => {
  const { env } = localHome(t);
  const project = join(env.HOME, 'project');
  const middle = join(project, 'a');
  const nested = join(middle, 'b');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const global = writeAgents(join(env.HOME, '.agents'), 'Global rules');
  const root = writeAgents(project, 'Root rules');
  writeAgents(middle, ' \n\t ');
  const leaf = writeAgents(nested, 'Nested rules');
  const expected = [global, root, leaf];
  assert.deepEqual(slopq.instructions({ cwd: nested }), expected);
  const prompt = sessionConfig({ model: 'faux/faux-1', cwd: nested }).systemPrompt;
  const sources = [...prompt.matchAll(/<instructions source="([^"]*)">/g)].map((match) => match[1]);
  assert.deepEqual(sources, expected);

  const plain = join(env.HOME, 'plain');
  mkdirSync(plain);
  const plainAgents = join(plain, 'AGENTS.md');
  writeAgents(plain, 'Plain rules');
  assert.deepEqual(slopq.instructions({ cwd: plain }), [global, plainAgents]);

  rmSync(join(env.HOME, '.agents'), { recursive: true });
  assert.deepEqual(slopq.instructions({ cwd: nested }), [root, leaf]);
});

test('inventory agrees with composed prompts for agents, skills and instructions', (t) => {
  const { env } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  const global = writeAgents(join(env.HOME, '.agents'), 'Global rules');
  const root = writeAgents(project, 'Root rules');
  const leaf = writeAgents(nested, 'Nested rules');
  describedAgent(nested, 'caller', 'Caller agent', ['bash', 'worker']);
  describedAgent(nested, 'helper', 'Helper agent', []);
  writeAgent(nested, 'plain', '---\ntools: []\n---\nPlain');
  describedAgent(env.HOME, 'global-agent', 'Global agent', []);
  describedSkill(nested, 'b-skill', 'Beta skill');
  describedSkill(nested, 'a-skill', 'Alpha skill');
  describedSkill(env.HOME, 'global-skill', 'Global skill');

  const config = sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: nested });
  const scope = createSlopq(config);
  const prompt = config.systemPrompt;
  assert.equal(scope.prompt({ agent: 'caller' }), prompt);
  const instructions = scope.instructions();
  assert.deepEqual(instructions, [global, root, leaf]);
  assert.deepEqual(
    [...prompt.matchAll(/<instructions source="([^"]*)">/g)].map((match) => match[1]),
    instructions,
  );
  const skills = scope.skills();
  assert.deepEqual(
    [
      ...prompt.matchAll(
        /<skill>\n<name>(.*?)<\/name>\n<description>(.*?)<\/description>\n<location>(.*?)<\/location>\n<\/skill>/g,
      ),
    ].map((match) => ({ id: match[1], description: match[2], path: match[3] })),
    skills,
  );
  const agents = scope.agents();
  assert.ok(agents.some((entry) => entry.id === 'caller'));
  assert.ok(agents.some((entry) => entry.id === 'plain' && entry.description === undefined));
  assert.deepEqual(
    [
      ...prompt.matchAll(
        /<agent>\n<name>(.*?)<\/name>\n<description>(.*?)<\/description>\n(?:<tools>.*?<\/tools>\n)?<\/agent>/g,
      ),
    ].map((match) => ({ id: match[1], description: match[2] })),
    agents
      .filter(({ id, description }) => id !== 'caller' && description)
      .map(({ id, description }) => ({ id, description })),
  );
});

test('inventory uses bound session cwd, explicit cwd or process cwd and validates it', (t) => {
  const { env, ok } = localHome(t);
  const project = join(env.HOME, 'project');
  const other = join(env.HOME, 'other');
  mkdirSync(project);
  mkdirSync(other);
  describedAgent(project, 'local-only', 'Local agent', []);
  describedSkill(project, 'local-skill', 'Local skill');
  writeAgents(project, 'Project rules');
  describedAgent(other, 'other-only', 'Other agent', []);
  describedSkill(other, 'other-skill', 'Other skill');
  writeAgents(other, 'Other rules');

  const bound = createSlopq(sessionConfig({ model: 'faux/faux-1', cwd: project }));
  assert.ok(bound.agents().some((entry) => entry.id === 'local-only'));
  assert.deepEqual(
    bound.skills().map((entry) => entry.id),
    ['local-skill'],
  );
  assert.deepEqual(bound.instructions(), [join(project, 'AGENTS.md')]);

  assert.ok(bound.agents({ cwd: other }).some((entry) => entry.id === 'other-only'));
  assert.ok(!bound.agents({ cwd: other }).some((entry) => entry.id === 'local-only'));
  assert.deepEqual(
    bound.skills({ cwd: other }).map((entry) => entry.id),
    ['other-skill'],
  );
  assert.deepEqual(bound.instructions({ cwd: other }), [join(other, 'AGENTS.md')]);

  const id = ok(['new', '--cwd', project, '--model', 'faux/faux-1']).trim();
  const loaded = createSlopq(loadSession(id));
  assert.ok(loaded.agents().some((entry) => entry.id === 'local-only'));
  assert.deepEqual(loaded.instructions(), [join(project, 'AGENTS.md')]);

  const previous = process.cwd();
  process.chdir(other);
  try {
    assert.ok(slopq.agents().some((entry) => entry.id === 'other-only'));
    assert.ok(!slopq.agents().some((entry) => entry.id === 'local-only'));
    assert.deepEqual(
      slopq.skills().map((entry) => entry.id),
      ['other-skill'],
    );
    assert.deepEqual(slopq.instructions(), [join(other, 'AGENTS.md')]);
  } finally {
    process.chdir(previous);
  }

  assert.throws(() => bound.agents({ cwd: 'missing' }), /ENOENT/);
  // @ts-expect-error JS callers may pass a non-string cwd.
  assert.throws(() => bound.skills({ cwd: null }), /Expected a directory path/);
  assert.throws(() => bound.instructions({ cwd: join(project, 'AGENTS.md') }), /Not a directory/);
});

test('CLI prints headerless inventories with --cwd or process cwd and leaves ls session-only', (t) => {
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
  const expectedAgents = `${slopq
    .agents({ cwd: nested })
    .map(({ id, path }) => row([id, path]))
    .join('\n')}\n`;
  const expectedSkills = `${slopq
    .skills({ cwd: nested })
    .map(({ id, path }) => row([id, path]))
    .join('\n')}\n`;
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

test('CLI inventory escapes tabs, newlines and control characters like ls', (t) => {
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

test('CLI agents and skills align IDs and shorten home paths in a terminal, while pipes stay full TSV', (t) => {
  const { env, ok } = localHome(t);
  const { nested } = gitProject(env.HOME);
  for (const id of ['default', 'orchestrator', 'worker'])
    writeAgent(nested, id, '---\nname: wrong\n---\nBroken');
  describedAgent(nested, 'a', 'Short', []);
  describedAgent(nested, 'longer-id', 'Longer', ['bash']);
  describedSkill(nested, 's', 'Short skill');
  describedSkill(nested, 'long-skill', 'Long skill');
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

  const agents = slopq.agents({ cwd: nested });
  assert.deepEqual(
    agents.map(({ id }) => id),
    ['a', 'explorer', 'longer-id', 'researcher', 'reviewer'],
  );
  assert.equal(agents[1].path, bundled('explorer.md'));
  assert.equal(agents[3].path, bundled('researcher.md'));
  assert.equal(agents[4].path, bundled('reviewer.md'));
  assert.deepEqual(terminal('agents', nested).split('\n'), [
    `a${' '.repeat(11)}${short(agents[0].path)}`,
    `explorer${' '.repeat(4)}${short(agents[1].path)}`,
    `longer-id${' '.repeat(3)}${short(agents[2].path)}`,
    `researcher${' '.repeat(2)}${short(agents[3].path)}`,
    `reviewer${' '.repeat(4)}${short(agents[4].path)}`,
  ]);
  assert.equal(
    ok(['agents', '--cwd', nested]),
    `${agents.map(({ id, path }) => `${id}\t${path}`).join('\n')}\n`,
  );

  const skills = slopq.skills({ cwd: nested });
  assert.deepEqual(
    skills.map(({ id }) => id),
    ['long-skill', 's'],
  );
  assert.deepEqual(terminal('skills', nested).split('\n'), [
    `long-skill  ${short(skills[0].path)}`,
    `s${' '.repeat(11)}${short(skills[1].path)}`,
  ]);
  assert.equal(
    ok(['skills', '--cwd', nested]),
    `${skills.map(({ id, path }) => `${id}\t${path}`).join('\n')}\n`,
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

test('CLI inventory rejects unknown options and extra arguments', (t) => {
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
  const missing = cli(['agents', '--cwd', 'missing']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
});

test('CLI inventory prints no entries but warns about broken extensions without state', (t) => {
  const { env, cli, extension } = home(t);
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  for (const id of ['default', 'explorer', 'orchestrator', 'researcher', 'reviewer', 'worker'])
    writeAgent(project, id, '---\nname: wrong\n---\nBroken');
  const boom = extension('boom.mjs', `throw new Error('extension loaded')`);
  const warning = `slopq: warning: ${boom}: extension loaded`;
  for (const command of ['agents', 'skills', 'instructions']) {
    const result = cli([command, '--cwd', project]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `${warning}\n`);
    const tty = scriptSync(`exec "$NODE" "$BIN" ${command} --cwd "$CWD"`, {
      ...env,
      NODE: process.execPath,
      BIN: bin,
      CWD: project,
    });
    assert.equal(tty.error, undefined);
    assert.equal(tty.status, 0, tty.stderr);
    assert.equal(tty.stdout, `${warning}\r\n`);
  }
  const listed = cli(['ls']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, '');
  assert.equal(listed.stderr, `${warning}\n`);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('bundled agents expose their tool inventories', async (t) => {
  const { env, ok, json, project, tools } = await planTools(t);
  const agents = listAgents(env.HOME);
  assert.deepEqual(
    agents.map(({ id }) => id),
    ['default', 'explorer', 'orchestrator', 'researcher', 'reviewer', 'worker'],
  );
  assert.ok(!existsSync(join(project, '.pi')));
  const plans = ['plan', 'plan_task', 'plan_update', 'plan_get', 'plan_list'];
  for (const [agent, expected] of [
    ['default', []],
    ['explorer', ['bash']],
    ['orchestrator', ['bash', 'worker', 'worker_list', 'worker_cancel', ...plans]],
    ['researcher', ['bash', 'web_search', 'web_fetch']],
    ['reviewer', ['bash']],
    ['worker', ['bash', 'plan_get']],
  ] as const) {
    assert.deepEqual(agents.find((entry) => entry.id === agent)?.tools, expected);
    const args = agent === 'default' ? [] : ['--agent', agent];
    const id = ok(['new', ...args, '--cwd', project, '--model', 'faux/faux-1']).trim();
    assert.deepEqual(json(id, 'meta').tools, expected);
  }
  for (const name of plans) assert.ok(tools.has(name), name);
  assert.ok(!existsSync(join(project, '.pi')));
});
