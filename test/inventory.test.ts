import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { slopq } from 'slopq';

import { createSlopq } from '../src/api.ts';
import { loadSession, sessionConfig } from '../src/session.ts';
import { oneLine, sanitizeText } from '../src/text.ts';
import {
  bin,
  gitProject,
  home,
  localHome,
  scriptSync,
  writeAgent,
  writeAgents,
  writeSkill,
} from './home.ts';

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
