import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';

import { createSlopq } from '../../src/api.ts';
import { sessionConfig } from '../../src/session.ts';
import {
  gitProject,
  home,
  localHome,
  reverseReadDir,
  skillsFromPrompt,
  writeAgent,
  writeSkill,
} from '../support/home.ts';

function skillAt(root: string, folder: string, id: string, description = id) {
  const dir = join(root, '.agents', 'skills', folder);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  writeFileSync(path, `---\nname: ${id}\ndescription: ${description}\n---\nSECRET`);
  return path;
}

async function skillsInPrompt(agentDir: string, cwd: string) {
  writeFileSync(join(agentDir, 'probe.md'), '---\ntools: [bash]\n---\nProbe');
  return skillsFromPrompt(await createSlopq().prompt({ agent: 'probe', cwd }));
}

test('skills prefer the nearest valid copy and follow symlinks', async (t) => {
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
  const prompt = (await sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: nested }))
    .systemPrompt;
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
  const source = new URL('../../src/session.ts', import.meta.url).href;
  const script = `
    import { sessionConfig } from ${JSON.stringify(source)};
    console.log(JSON.stringify((await sessionConfig({ model: 'faux/faux-1', agent: 'caller', cwd: process.env.SLOPQ_TEST_CWD })).systemPrompt));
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

test('a skill folder is a leaf and a root SKILL.md is not a skill', async (t) => {
  const { env, agentDir } = localHome(t);
  const project = join(env.HOME, 'project');
  const path = skillAt(project, 'group/container', 'container', 'Container');
  skillAt(project, 'group/container/nested', 'nested', 'Must not load');
  writeFileSync(
    join(project, '.agents', 'skills', 'SKILL.md'),
    '---\nname: skills\ndescription: Root\n---\nSECRET',
  );
  assert.deepEqual(await skillsInPrompt(agentDir, project), [
    { id: 'container', description: 'Container', path },
  ]);
});

test('a malformed shallow skill falls back to a deeper copy', async (t) => {
  const { env, agentDir } = localHome(t);
  const project = join(env.HOME, 'project');
  const malformed = skillAt(project, 'fallback', 'fallback', 'Malformed');
  writeFileSync(malformed, '---\nname: wrong\ndescription: Malformed\n---\nSECRET');
  const valid = skillAt(project, 'deep/fallback', 'fallback', 'Valid deeper');
  assert.deepEqual(await skillsInPrompt(agentDir, project), [
    { id: 'fallback', description: 'Valid deeper', path: valid },
  ]);
});

test('recursive loading follows directory symlinks and ends cycles', async (t) => {
  const { env, agentDir } = localHome(t);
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
  assert.deepEqual(await skillsInPrompt(agentDir, project), [
    {
      id: 'linked',
      description: 'Linked',
      path: join(group, 'linked', 'linked', 'SKILL.md'),
    },
  ]);
});

test('bad entries are contained per entry for skills, including SKILL.md probes', async (t) => {
  const { env, agentDir } = localHome(t);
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
    const found = await skillsInPrompt(agentDir, project);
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

test('skills are listed sorted and skip malformed nearer copies', async (t) => {
  const { env } = localHome(t);
  const { project, nested } = gitProject(env.HOME);
  writeAgent(env.HOME, 'probe', '---\ntools: [bash]\n---\nProbe');
  const globalOnly = writeSkill(
    env.HOME,
    'global-only',
    "---\nname: 'global-only'\ndescription: 'Global only'\n---\nSECRET",
  );
  writeSkill(env.HOME, 'shared', "---\nname: 'shared'\ndescription: 'Global shared'\n---\nSECRET");
  writeSkill(env.HOME, 'masked', "---\nname: 'masked'\ndescription: 'Global masked'\n---\nSECRET");
  writeSkill(project, 'shared', "---\nname: 'shared'\ndescription: 'Root shared'\n---\nSECRET");
  const rootMasked = writeSkill(
    project,
    'masked',
    "---\nname: 'masked'\ndescription: 'Root masked'\n---\nSECRET",
  );
  const nestedShared = writeSkill(
    nested,
    'shared',
    "---\nname: 'shared'\ndescription: 'Nested shared'\n---\nSECRET",
  );
  const nearOnly = writeSkill(
    nested,
    'near-only',
    "---\nname: 'near-only'\ndescription: 'Near only'\n---\nSECRET",
  );
  writeSkill(nested, 'masked', "---\nname: other\ndescription: 'Nested mask'\n---\nSECRET");
  const prompt = await createSlopq().prompt({ agent: 'probe', cwd: nested });
  const skills = skillsFromPrompt(prompt);
  assert.deepEqual(skills, [
    { id: 'global-only', description: 'Global only', path: globalOnly },
    { id: 'masked', description: 'Root masked', path: rootMasked },
    { id: 'near-only', description: 'Near only', path: nearOnly },
    { id: 'shared', description: 'Nested shared', path: nestedShared },
  ]);
  assert.ok(skills.every((entry) => isAbsolute(entry.path)));
});

test('a user extension named skills replaces the bundled skills extension', (t) => {
  const h = home(t);
  const project = join(h.env.HOME, 'project');
  mkdirSync(project);
  writeAgent(project, 'caller', '---\ntools: [bash]\n---\nCaller');
  writeSkill(project, 'tidy', '---\nname: tidy\ndescription: Tidy\n---\nTidy.');
  h.extension(
    'skills.mjs',
    `export default api => {
      api.registerCommand('skills', (command, ctx) => {
        command.description('Replacement skills').action(() => ctx.print('replacement'));
      });
      api.on('buildSystemPrompt', () => ({ skills: 'Replacement skills section' }));
    };`,
  );
  assert.equal(h.ok(['skills']), 'replacement\n');
  assert.match(h.ok(['skills', '--help']), /Replacement skills/);
  const prompt = h.ok(['prompt', '--agent', 'caller', '--cwd', project]);
  assert.ok(prompt.includes('Replacement skills section'));
  assert.ok(!prompt.includes('<available_skills>'));
});
