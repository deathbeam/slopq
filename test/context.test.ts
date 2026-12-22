import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { createAgent } from '../src/agent.ts';
import { createSlopq } from '../src/api.ts';
import { loadSession, sessionConfig } from '../src/session.ts';
import { faux } from './faux.ts';
import { home, until, withEnv, writeAgents } from './home.ts';

const guidance =
  'The agent prompt defines the task and constraints. AGENTS.md instructions supplement it without overriding it. Among AGENTS.md files, nearer project instructions take precedence over more general project files and global instructions.';

const catalogGuidance =
  "Use these only if the available tools make it possible. A skill's file at its location must be read before following it.";

function writeSkill(root: string, id: string, source: string) {
  const dir = join(root, '.agents', 'skills', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), source);
}

test('composes global then Git root through nested AGENTS.md blocks after the agent prompt', (t) => {
  const { env } = home(t);
  withEnv(t, env);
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
      'Global &amp; home',
      '</instructions>',
      '',
      `<instructions source="${root}">`,
      '# Root\nRoot rules',
      '</instructions>',
      '',
      `<instructions source="${leaf}">`,
      'Nested rules',
      '</instructions>',
    ].join('\n'),
  );
});

test('non-Git lookup uses only cwd and ignores ancestors, siblings and --dir', (t) => {
  const { env } = home(t);
  withEnv(t, env);
  const parent = join(env.HOME, 'plain', 'parent');
  const cwd = join(parent, 'child');
  const sibling = join(parent, 'sibling');
  const extra = join(env.HOME, 'extra');
  writeAgents(parent, 'PARENT');
  writeAgents(cwd, 'CHILD');
  writeAgents(sibling, 'SIBLING');
  writeAgents(extra, 'EXTRA');
  const config = sessionConfig({ model: 'faux/faux-1', cwd, dir: [extra] });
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
    ].join('\n'),
  );
  assert.deepEqual(config.dirs, [extra]);
});

test('escapes XML text and attribute values', (t) => {
  const { env } = home(t);
  withEnv(t, env);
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
      `<instructions source="${env.HOME}/p&amp;&lt;&gt;&quot;&apos;&#10;&#9;/AGENTS.md">`,
      'A &amp; B &lt; C &gt; D "double" \'single\'',
      '# Heading',
      '</instructions>',
    ].join('\n'),
  );
});

test('skips missing, non-file and whitespace-only AGENTS.md and surfaces read errors', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  writeFileSync(join(agentDir, 'plain.md'), '---\ntools: []\n---\n\nPlain prompt\n\n');
  const missing = join(env.HOME, 'missing');
  mkdirSync(missing);
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: missing }).systemPrompt,
    'Plain prompt',
  );
  const nonFile = join(env.HOME, 'non-file');
  mkdirSync(nonFile);
  mkdirSync(join(nonFile, 'AGENTS.md'));
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: nonFile }).systemPrompt,
    'Plain prompt',
  );
  const blank = join(env.HOME, 'blank');
  mkdirSync(blank);
  writeFileSync(join(blank, 'AGENTS.md'), ' \n\t ');
  assert.equal(
    sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: blank }).systemPrompt,
    'Plain prompt',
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
  const { env } = home(t);
  withEnv(t, env);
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
  const { env, agentDir } = home(t);
  withEnv(t, env);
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
    ].join('\n'),
  );
  assert.ok(!empty.systemPrompt.startsWith('\n'));
});

test('new and restarted sessions keep stored prompts after edits while run snapshots fresh', async (t) => {
  const { env, ok, json } = home(t);
  withEnv(t, env);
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
  await (await createAgent(loadSession(id))).prompt('question');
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

test('delegated children snapshot current AGENTS.md while the parent keeps its saved prompt', async (t) => {
  const { env, ok, idle, messages, json } = home(t);
  env.NODE_OPTIONS = `--import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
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
  ok(['send', parent, JSON.stringify(fauxToolCall('delegate', { task: 'assigned task' }))]);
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

test('appends sorted escaped agent and skill catalogs only for agents with tools', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'proj&<>');
  mkdirSync(project);
  writeAgents(project, 'Project rules');
  writeFileSync(
    join(agentDir, 'caller.md'),
    '---\nname: caller\ndescription: Caller agent\ntools: [my_custom_tool]\n---\nCaller prompt',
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
    '---\nname: delegator\ndescription: Can delegate\ntools: [delegate]\n---\nSECRET DELEGATOR BODY',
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
  const catalogStart = prompt.indexOf(catalogGuidance);
  assert.ok(prompt.startsWith(`Caller prompt\n\n${guidance}\n\n<instructions source=`));
  assert.ok(catalogStart > prompt.indexOf('</instructions>'));
  assert.equal(
    prompt.slice(catalogStart),
    [
      catalogGuidance,
      '',
      '<available_agents>',
      '<agent>',
      '<name>B</name>',
      '<description>Beta &amp; &lt;agent&gt; "quoted"</description>',
      '</agent>',
      '<agent>',
      '<name>a</name>',
      '<description>Alpha &amp; &lt;agent&gt;\nsecond   line</description>',
      '</agent>',
      '<agent>',
      '<name>default</name>',
      '<description>Default helper</description>',
      '</agent>',
      '<agent>',
      '<name>delegator</name>',
      '<description>Can delegate</description>',
      '</agent>',
      '</available_agents>',
      '',
      '<available_skills>',
      '<skill>',
      '<name>B</name>',
      '<description>Skill B "quoted"</description>',
      `<location>${env.HOME}/proj&amp;&lt;&gt;/.agents/skills/B/SKILL.md</location>`,
      '</skill>',
      '<skill>',
      '<name>a</name>',
      '<description>Skill &amp; &lt;a&gt;</description>',
      `<location>${env.HOME}/proj&amp;&lt;&gt;/.agents/skills/a/SKILL.md</location>`,
      '</skill>',
      '<skill>',
      '<name>s&amp;&lt;&gt;</name>',
      '<description>Special &amp; &lt;skill&gt;</description>',
      `<location>${env.HOME}/proj&amp;&lt;&gt;/.agents/skills/s&amp;&lt;&gt;/SKILL.md</location>`,
      '</skill>',
      '</available_skills>',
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
  assert.ok(!noTools.includes(catalogGuidance));
  assert.ok(!noTools.includes('<available_agents>'));
  assert.ok(!noTools.includes('<available_skills>'));
});

test('omits catalog guidance when both catalogs are empty', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  writeFileSync(join(agentDir, 'solo.md'), '---\nname: solo\ntools: [bash]\n---\nSolo');
  writeFileSync(join(agentDir, 'worker.md'), '---\nname: worker\ntools: []\n---\nWorker');
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\nname: orchestrator\ntools: []\n---\nOrchestrator',
  );
  const cwd = join(env.HOME, 'empty');
  mkdirSync(cwd);
  assert.equal(sessionConfig({ model: 'faux/faux-1', agent: 'solo', cwd }).systemPrompt, 'Solo');
});

test('skills prefer nearest projects, mask invalid copies and follow symlinks', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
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
  const skill = (root: string, id: string, description: string) =>
    writeSkill(
      root,
      id,
      `---\nname: '${id}'\ndescription: '${description}'\n---\nSECRET ${id} BODY`,
    );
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
  const location = (root: string, id: string) => join(root, '.agents', 'skills', id, 'SKILL.md');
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
  assert.ok(!section.includes('<name>masked</name>'));
  assert.ok(!section.includes('<name>mismatch</name>'));
  assert.ok(!section.includes('SECRET'));
  if (process.getuid?.() !== 0) assert.ok(!section.includes('<name>unreadable</name>'));
});

test('non-file skill files fail closed and mask lower copies without hanging', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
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
    assert.ok(!section.includes(`<name>${id}</name>`));
    assert.ok(!section.includes(`Lower ${id}`));
  }
});

test('skips unlistable agent directories while direct unreadable agents still fail', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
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
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\nname: orchestrator\ntools: []\n---\nOrchestrator',
  );
  chmodSync(localAgents, 0o111);
  try {
    assert.equal(
      sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: project }).systemPrompt,
      'Caller',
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

test('deduplicates shared AGENTS.md canonically when HOME is a symlink', (t) => {
  const { env } = home(t);
  withEnv(t, env);
  const realHome = env.HOME;
  const link = join(realHome, 'home-link');
  symlinkSync(realHome, link, 'dir');
  env.HOME = link;
  mkdirSync(join(realHome, '.git'), { recursive: true });
  const cwd = join(link, '.agents', 'work');
  mkdirSync(cwd, { recursive: true });
  writeAgents(realHome, 'HOME ROOT');
  writeAgents(join(realHome, '.agents'), 'SHARED HOME');
  writeAgents(join(realHome, '.agents', 'work'), 'WORK');
  const config = sessionConfig({ model: 'faux/faux-1', cwd });
  const shared = `<instructions source="${join(realHome, '.agents', 'AGENTS.md')}">`;
  assert.equal(config.systemPrompt.split(shared).length - 1, 1);
  assert.ok(!config.systemPrompt.includes(link));
  const homeRoot = config.systemPrompt.indexOf(
    `<instructions source="${join(realHome, 'AGENTS.md')}">`,
  );
  const sharedAt = config.systemPrompt.indexOf(shared);
  const work = config.systemPrompt.indexOf(
    `<instructions source="${join(realHome, '.agents', 'work', 'AGENTS.md')}">`,
  );
  assert.ok(homeRoot !== -1 && sharedAt > homeRoot && work > sharedAt);
});

test('composes prompts when the home has no ~/.agents directory', (t) => {
  const { env } = home(t);
  withEnv(t, env);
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
  const { env } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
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
