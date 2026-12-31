import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  expectedPrompt,
  gitProject,
  localHome,
  shippedSkill,
  writeAgents,
} from '../../../../test/support/home.ts';
import { sessionConfig } from '../../../cli/src/session.ts';

const samplePrompt = 'Sample agent prompt';

function writeSampleAgent(agentDir: string) {
  writeFileSync(join(agentDir, 'sample.md'), `---\ntools: []\n---\n\n${samplePrompt}\n\n`);
}

function compose(
  env: { XDG_CONFIG_HOME: string },
  agentPrompt: string,
  cwd: string,
  instructions: [string, string][] = [],
) {
  return expectedPrompt(agentPrompt, cwd, { instructions, skills: [shippedSkill(env)] });
}

test('composes global then Git root through nested AGENTS.md blocks after the agent prompt', async (t) => {
  const { env, agentDir } = localHome(t);
  writeSampleAgent(agentDir);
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
  const config = await sessionConfig({ model: 'faux/faux-1', agent: 'sample', cwd: nested });
  assert.deepEqual(config.tools, []);
  assert.equal(
    config.systemPrompt,
    compose(env, samplePrompt, nested, [
      [global, 'Global & home'],
      [root, '# Root\nRoot rules'],
      [leaf, 'Nested rules'],
    ]),
  );
});

test('non-Git lookup uses only cwd and ignores ancestors and siblings', async (t) => {
  const { env, agentDir } = localHome(t);
  writeSampleAgent(agentDir);
  const parent = join(env.HOME, 'plain', 'parent');
  const cwd = join(parent, 'child');
  const sibling = join(parent, 'sibling');
  writeAgents(parent, 'PARENT');
  writeAgents(cwd, 'CHILD');
  writeAgents(sibling, 'SIBLING');
  const config = await sessionConfig({ model: 'faux/faux-1', agent: 'sample', cwd });
  assert.equal(
    config.systemPrompt,
    compose(env, samplePrompt, cwd, [[join(cwd, 'AGENTS.md'), 'CHILD']]),
  );
});

test('preserves raw instruction text and source paths', async (t) => {
  const { env, agentDir } = localHome(t);
  writeSampleAgent(agentDir);
  const special = `p&<>"'\n\t`;
  const cwd = join(env.HOME, special);
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'AGENTS.md'), 'A & B < C > D "double" \'single\'\n# Heading');
  const config = await sessionConfig({ model: 'faux/faux-1', agent: 'sample', cwd });
  assert.equal(
    config.systemPrompt,
    compose(env, samplePrompt, cwd, [
      [`${env.HOME}/p&<>"'\n\t/AGENTS.md`, 'A & B < C > D "double" \'single\'\n# Heading'],
    ]),
  );
});

test('skips missing, non-file and whitespace-only AGENTS.md and surfaces read errors', async (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  writeFileSync(join(agentDir, 'plain.md'), '---\ntools: []\n---\n\nPlain prompt\n\n');
  const missing = join(env.HOME, 'missing');
  mkdirSync(missing);
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: missing })).systemPrompt,
    compose(env, 'Plain prompt', missing, []),
  );
  const nonFile = join(env.HOME, 'non-file');
  mkdirSync(nonFile);
  mkdirSync(join(nonFile, 'AGENTS.md'));
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: nonFile })).systemPrompt,
    compose(env, 'Plain prompt', nonFile, []),
  );
  const blank = join(env.HOME, 'blank');
  mkdirSync(blank);
  writeFileSync(join(blank, 'AGENTS.md'), ' \n\t ');
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: blank })).systemPrompt,
    compose(env, 'Plain prompt', blank, []),
  );
  const denied = join(env.HOME, 'denied');
  mkdirSync(denied);
  const deniedFile = join(denied, 'AGENTS.md');
  writeFileSync(deniedFile, 'Denied');
  chmodSync(deniedFile, 0o000);
  try {
    if (process.getuid?.() !== 0)
      await assert.rejects(
        sessionConfig({ model: 'faux/faux-1', agent: 'plain', cwd: denied }),
        /EACCES/,
      );
  } finally {
    chmodSync(deniedFile, 0o600);
  }
});

test('emits shared AGENTS.md once at its project position when the chain includes ~/.agents', async (t) => {
  const { env } = localHome(t);
  mkdirSync(join(env.HOME, '.git'), { recursive: true });
  const cwd = join(env.HOME, '.agents', 'work');
  mkdirSync(cwd, { recursive: true });
  writeAgents(env.HOME, 'HOME ROOT');
  writeAgents(join(env.HOME, '.agents'), 'SHARED HOME');
  writeAgents(cwd, 'WORK');
  const config = await sessionConfig({ model: 'faux/faux-1', cwd });
  const shared = `<instructions source="${join(env.HOME, '.agents', 'AGENTS.md')}">`;
  assert.equal(config.systemPrompt.split(shared).length - 1, 1);
  const homeRoot = config.systemPrompt.indexOf(
    `<instructions source="${join(env.HOME, 'AGENTS.md')}">`,
  );
  const sharedAt = config.systemPrompt.indexOf(shared);
  const work = config.systemPrompt.indexOf(`<instructions source="${join(cwd, 'AGENTS.md')}">`);
  assert.ok(homeRoot !== -1 && sharedAt > homeRoot && work > sharedAt);
});

test('composes instructions for agents without tools and avoids leading blank lines', async (t) => {
  const { env, agentDir } = localHome(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12).getTime() });
  const project = join(env.HOME, 'project');
  writeAgents(project, 'Project rules');
  writeSampleAgent(agentDir);
  writeFileSync(join(agentDir, 'empty.md'), '---\ntools: []\n---\n');
  const sample = await sessionConfig({ model: 'faux/faux-1', agent: 'sample', cwd: project });
  assert.deepEqual(sample.tools, []);
  assert.ok(sample.systemPrompt.startsWith(`${samplePrompt}\n\n<environment>`));
  assert.ok(
    sample.systemPrompt.indexOf('<environment>') <
      sample.systemPrompt.indexOf(`<instructions source="${join(project, 'AGENTS.md')}">`),
  );
  const empty = await sessionConfig({ model: 'faux/faux-1', agent: 'empty', cwd: project });
  assert.equal(
    empty.systemPrompt,
    compose(env, '', project, [[join(project, 'AGENTS.md'), 'Project rules']]),
  );
  assert.ok(!empty.systemPrompt.startsWith('\n'));
  const bare = join(env.HOME, 'bare');
  mkdirSync(bare);
  assert.equal(
    (await sessionConfig({ model: 'faux/faux-1', agent: 'empty', cwd: bare })).systemPrompt,
    compose(env, '', bare, []),
  );
});

test('composes prompts when the home has no ~/.agents directory', async (t) => {
  const { env } = localHome(t);
  const missingHome = join(env.HOME, 'missing-home');
  mkdirSync(missingHome);
  env.HOME = missingHome;
  const cwd = join(missingHome, 'project');
  mkdirSync(cwd);
  writeAgents(cwd, 'Project rules');
  const prompt = (await sessionConfig({ model: 'faux/faux-1', cwd })).systemPrompt;
  assert.ok(prompt.includes('Project rules'));
  assert.ok(!prompt.includes(join(missingHome, '.agents')));
});

test('keeps a project AGENTS.md symlink after the global AGENTS.md block', async (t) => {
  const { env, agentDir, ok } = localHome(t);
  writeSampleAgent(agentDir);
  const { project, nested } = gitProject(env.HOME);
  const global = join(env.HOME, '.agents', 'AGENTS.md');
  const root = join(project, 'AGENTS.md');
  const leaf = join(nested, 'AGENTS.md');
  writeAgents(join(env.HOME, '.agents'), 'Global rules');
  writeAgents(project, 'Root rules');
  symlinkSync(global, leaf);
  const expected = [global, root, leaf];
  const config = await sessionConfig({ model: 'faux/faux-1', agent: 'sample', cwd: nested });
  assert.equal(
    config.systemPrompt,
    compose(env, samplePrompt, nested, [
      [global, 'Global rules'],
      [root, 'Root rules'],
      [leaf, 'Global rules'],
    ]),
  );
  assert.equal(ok(['instructions', '--cwd', nested]), `${expected.join('\n')}\n`);
});

test('instructions command lists contributing AGENTS.md paths in prompt order', async (t) => {
  const { env, agentDir, ok } = localHome(t);
  writeSampleAgent(agentDir);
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
  assert.equal(ok(['instructions', '--cwd', nested]), `${expected.join('\n')}\n`);
  const prompt = (await sessionConfig({ model: 'faux/faux-1', agent: 'sample', cwd: nested }))
    .systemPrompt;
  assert.equal(
    prompt,
    compose(env, samplePrompt, nested, [
      [global, 'Global rules'],
      [root, 'Root rules'],
      [leaf, 'Nested rules'],
    ]),
  );

  const plain = join(env.HOME, 'plain');
  mkdirSync(plain);
  const plainAgents = join(plain, 'AGENTS.md');
  writeAgents(plain, 'Plain rules');
  assert.equal(ok(['instructions', '--cwd', plain]), `${global}\n${plainAgents}\n`);

  rmSync(join(env.HOME, '.agents'), { recursive: true });
  assert.equal(ok(['instructions', '--cwd', nested]), `${root}\n${leaf}\n`);
});
