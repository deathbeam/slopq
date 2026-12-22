import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSession, sessionConfig } from '../src/session.ts';
import { createSlopq } from '../src/slopq.ts';
import { oneLine, safe } from '../src/view.ts';
import { bin, home } from './home.ts';

function withEnv(t: TestContext, env: NodeJS.ProcessEnv) {
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
}

function agentSource(id: string, description: string, tools = ['bash']) {
  return `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\ntools: [${tools.join(', ')}]\n---\nSecret ${id}`;
}

function writeAgent(root: string, id: string, source: string) {
  const dir = join(root, '.agents', 'agents');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.md`);
  writeFileSync(path, source);
  return path;
}

function writeSkill(root: string, id: string, description: string) {
  const dir = join(root, '.agents', 'skills', id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  writeFileSync(
    path,
    `---\nname: ${JSON.stringify(id)}\ndescription: ${JSON.stringify(description)}\n---\nSECRET`,
  );
  return path;
}

function writeAgents(root: string, content: string) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'AGENTS.md'), content);
}

const bundled = (name: string) => fileURLToPath(new URL(`../agents/${name}`, import.meta.url));

test('agents() reports effective agents sorted by ID with paths and masks invalid nearer copies', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  const extensions = join(env.XDG_CONFIG_HOME, 'slopq', 'extensions');
  mkdirSync(extensions, { recursive: true });
  writeFileSync(join(extensions, 'boom.mjs'), `throw new Error('extension loaded')`);
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const globalWorker = writeAgent(env.HOME, 'worker', agentSource('worker', 'Global worker'));
  const projectWorker = writeAgent(project, 'worker', agentSource('worker', 'Project worker'));
  const nestedWorker = writeAgent(
    nested,
    'worker',
    agentSource('worker', 'Nested worker', ['bash', 'delegate']),
  );
  const projectMasked = writeAgent(project, 'masked', agentSource('masked', 'Project masked'));
  writeAgent(env.HOME, 'masked', agentSource('masked', 'Global masked'));
  writeAgent(nested, 'masked', '---\nname: wrong\ndescription: Broken\n---\nBroken');
  const plain = writeAgent(nested, 'plain', '---\ntools: [bash]\n---\nPlain');
  const scope = createSlopq();

  let agents = scope.agents({ cwd: nested });
  assert.deepEqual(
    agents.map((entry) => entry.id),
    [...agents.map((entry) => entry.id)].sort(),
  );
  assert.ok(agents.every((entry) => isAbsolute(entry.path)));
  assert.deepEqual(
    agents.find((entry) => entry.id === 'worker'),
    {
      id: 'worker',
      description: 'Nested worker',
      tools: ['bash', 'delegate'],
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

  agents = scope.agents({ cwd: project });
  assert.equal(agents.find((entry) => entry.id === 'masked')?.path, projectMasked);
  assert.equal(agents.find((entry) => entry.id === 'worker')?.path, projectWorker);

  rmSync(nestedWorker);
  assert.equal(
    scope.agents({ cwd: nested }).find((entry) => entry.id === 'worker')?.path,
    projectWorker,
  );
  rmSync(projectWorker);
  assert.equal(
    scope.agents({ cwd: nested }).find((entry) => entry.id === 'worker')?.path,
    globalWorker,
  );
  rmSync(join(agentDir, 'worker.md'));
  assert.deepEqual(
    scope.agents({ cwd: nested }).find((entry) => entry.id === 'worker'),
    {
      id: 'worker',
      description: 'Complete an assigned task and return a short report.',
      tools: ['bash'],
      path: bundled('worker.md'),
    },
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('skills() reports effective sorted skills and masks malformed nearer copies', (t) => {
  const { env } = home(t);
  withEnv(t, env);
  const scope = createSlopq();
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const globalOnly = writeSkill(env.HOME, 'global-only', 'Global only');
  writeSkill(env.HOME, 'shared', 'Global shared');
  const globalMasked = writeSkill(env.HOME, 'masked', 'Global masked');
  writeSkill(project, 'shared', 'Root shared');
  writeSkill(project, 'masked', 'Root masked');
  const nestedShared = writeSkill(nested, 'shared', 'Nested shared');
  const nearOnly = writeSkill(nested, 'near-only', 'Near only');
  const malformed = join(nested, '.agents', 'skills', 'masked', 'SKILL.md');
  mkdirSync(join(nested, '.agents', 'skills', 'masked'), { recursive: true });
  writeFileSync(malformed, "---\nname: other\ndescription: 'Nested mask'\n---\nSECRET");
  const skills = scope.skills({ cwd: nested });
  assert.deepEqual(
    skills.map((entry) => entry.id),
    ['global-only', 'near-only', 'shared'],
  );
  assert.ok(skills.every((entry) => isAbsolute(entry.path)));
  assert.deepEqual(
    skills.find((entry) => entry.id === 'global-only'),
    {
      id: 'global-only',
      description: 'Global only',
      path: globalOnly,
    },
  );
  assert.deepEqual(
    skills.find((entry) => entry.id === 'near-only'),
    {
      id: 'near-only',
      description: 'Near only',
      path: nearOnly,
    },
  );
  assert.deepEqual(
    skills.find((entry) => entry.id === 'shared'),
    {
      id: 'shared',
      description: 'Nested shared',
      path: nestedShared,
    },
  );
  assert.ok(!skills.some((entry) => entry.path === globalMasked));
});

test('instructions() returns contributing AGENTS.md paths in prompt order', (t) => {
  const { env } = home(t);
  withEnv(t, env);
  const scope = createSlopq();
  const project = join(env.HOME, 'project');
  const middle = join(project, 'a');
  const nested = join(middle, 'b');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const global = join(env.HOME, '.agents', 'AGENTS.md');
  const root = join(project, 'AGENTS.md');
  const leaf = join(nested, 'AGENTS.md');
  writeAgents(join(env.HOME, '.agents'), 'Global rules');
  writeAgents(project, 'Root rules');
  writeAgents(middle, ' \n\t ');
  writeAgents(nested, 'Nested rules');
  const expected = [global, root, leaf];
  assert.deepEqual(scope.instructions({ cwd: nested }), expected);
  const prompt = sessionConfig({ cwd: nested }).systemPrompt;
  const sources = [...prompt.matchAll(/<instructions source="([^"]*)">/g)].map((match) => match[1]);
  assert.deepEqual(sources, expected);

  const plain = join(env.HOME, 'plain');
  mkdirSync(plain);
  const plainAgents = join(plain, 'AGENTS.md');
  writeAgents(plain, 'Plain rules');
  assert.deepEqual(scope.instructions({ cwd: plain }), [global, plainAgents]);

  rmSync(join(env.HOME, '.agents'), { recursive: true });
  assert.deepEqual(scope.instructions({ cwd: nested }), [root, leaf]);
});

test('inventory agrees with composed prompts for agents, skills and instructions', (t) => {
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
  writeAgents(nested, 'Nested rules');
  writeAgent(nested, 'caller', agentSource('caller', 'Caller agent', ['bash']));
  writeAgent(nested, 'helper', agentSource('helper', 'Helper agent', []));
  writeAgent(nested, 'plain', '---\ntools: []\n---\nPlain');
  writeAgent(env.HOME, 'global-agent', agentSource('global-agent', 'Global agent', []));
  writeSkill(nested, 'b-skill', 'Beta skill');
  writeSkill(nested, 'a-skill', 'Alpha skill');
  writeSkill(env.HOME, 'global-skill', 'Global skill');

  const scope = createSlopq(sessionConfig({ agent: 'caller', cwd: nested }));
  const prompt = sessionConfig({ agent: 'caller', cwd: nested }).systemPrompt;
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
        /<agent>\n<name>(.*?)<\/name>\n<description>(.*?)<\/description>\n<\/agent>/g,
      ),
    ].map((match) => ({ id: match[1], description: match[2] })),
    agents
      .filter(({ id, description }) => id !== 'caller' && description)
      .map(({ id, description }) => ({ id, description })),
  );
});

test('inventory uses bound session cwd, explicit cwd or process cwd and validates it', (t) => {
  const { env, ok } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'project');
  const other = join(env.HOME, 'other');
  mkdirSync(project);
  mkdirSync(other);
  writeAgent(project, 'local-only', agentSource('local-only', 'Local agent', []));
  writeSkill(project, 'local-skill', 'Local skill');
  writeAgents(project, 'Project rules');
  writeAgent(other, 'other-only', agentSource('other-only', 'Other agent', []));
  writeSkill(other, 'other-skill', 'Other skill');
  writeAgents(other, 'Other rules');

  const bound = createSlopq(sessionConfig({ cwd: project }));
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

  const id = ok(['new', '--cwd', project]).trim();
  const loaded = createSlopq(loadSession(id));
  assert.ok(loaded.agents().some((entry) => entry.id === 'local-only'));
  assert.deepEqual(loaded.instructions(), [join(project, 'AGENTS.md')]);

  const previous = process.cwd();
  process.chdir(other);
  try {
    const stateless = createSlopq();
    assert.ok(stateless.agents().some((entry) => entry.id === 'other-only'));
    assert.ok(!stateless.agents().some((entry) => entry.id === 'local-only'));
    assert.deepEqual(
      stateless.skills().map((entry) => entry.id),
      ['other-skill'],
    );
    assert.deepEqual(stateless.instructions(), [join(other, 'AGENTS.md')]);
  } finally {
    process.chdir(previous);
  }

  assert.throws(() => bound.agents({ cwd: 'missing' }), /ENOENT/);
  // @ts-expect-error JS callers may pass a non-string cwd.
  assert.throws(() => bound.skills({ cwd: null }), /Expected a directory path/);
  assert.throws(() => bound.instructions({ cwd: join(project, 'AGENTS.md') }), /Not a directory/);
  // @ts-expect-error JS callers may pass a non-object options value.
  assert.throws(() => bound.agents(null), /Expected options object/);
});

test('CLI prints headerless inventories with --cwd or process cwd and leaves ls session-only', (t) => {
  const { env, ok } = home(t);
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
  writeAgents(nested, 'Nested rules');
  const agentPath = writeAgent(
    nested,
    'local-agent',
    agentSource('local-agent', 'Local agent', ['bash', 'delegate']),
  );
  const skillPath = writeSkill(nested, 'skill-one', 'Skill one');
  const scope = createSlopq();
  const row = (fields: string[]) => fields.map(oneLine).join('\t');
  const expectedAgents = `${scope
    .agents({ cwd: nested })
    .map(({ id, path }) => row([id, path]))
    .join('\n')}\n`;
  const expectedSkills = `${scope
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
  const agentPath = writeAgent(cwd, 'odd', agentSource('odd', description));
  const skillPath = writeSkill(cwd, 'odd-skill', description);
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

  const tty = spawnSync(
    'script',
    ['-qec', 'exec "$NODE" "$BIN" agents --cwd "$CWD"', '/dev/null'],
    {
      env: { ...env, NODE: process.execPath, BIN: bin, CWD: cwd },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.equal(tty.error, undefined);
  assert.equal(tty.status, 0, tty.stderr);
  assert.ok(!tty.stdout.includes('\x1b'));
  assert.ok(!tty.stdout.includes('\x07'));
  assert.ok(!tty.stdout.includes('\u202e'));
  assert.ok(tty.stdout.includes('odd'));
  assert.ok(tty.stdout.includes(safe(oneLine(agentPath)).replace(env.HOME, '~')));
});

test('CLI agents and skills align IDs and shorten home paths in a terminal, while pipes stay full TSV', (t) => {
  const { env, ok } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  for (const id of ['default', 'orchestrator', 'worker'])
    writeAgent(nested, id, '---\nname: wrong\n---\nBroken');
  writeAgent(nested, 'a', agentSource('a', 'Short', []));
  writeAgent(nested, 'longer-id', agentSource('longer-id', 'Longer', ['bash']));
  writeSkill(nested, 's', 'Short skill');
  writeSkill(nested, 'long-skill', 'Long skill');
  writeAgents(nested, 'Nested rules');
  const scope = createSlopq();
  const terminal = (command: string, cwd: string) => {
    const child = spawnSync(
      'script',
      ['-qec', `exec "$NODE" "$BIN" ${command} --cwd "$CWD"`, '/dev/null'],
      {
        env: { ...env, NODE: process.execPath, BIN: bin, CWD: cwd },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.replace(/\r\n/g, '\n').replace(/\n$/, '');
  };
  const short = (path: string) => `~${path.slice(env.HOME.length)}`;

  const agents = scope.agents({ cwd: nested });
  assert.deepEqual(
    agents.map(({ id }) => id),
    ['a', 'longer-id'],
  );
  assert.deepEqual(terminal('agents', nested).split('\n'), [
    `a${' '.repeat(10)}${short(agents[0].path)}`,
    `longer-id  ${short(agents[1].path)}`,
  ]);
  assert.equal(
    ok(['agents', '--cwd', nested]),
    `${agents.map(({ id, path }) => `${id}\t${path}`).join('\n')}\n`,
  );

  const skills = scope.skills({ cwd: nested });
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
  const outsidePath = writeAgent(sibling, 'outside', agentSource('outside', 'Outside', []));
  const outside = terminal('agents', sibling);
  assert.ok(outside.includes(outsidePath));
  assert.ok(!outside.includes('~2'));
  assert.ok(ok(['agents', '--cwd', sibling]).includes(`outside\t${outsidePath}\n`));
});

test('CLI inventory rejects unknown options and extra arguments', (t) => {
  const { cli } = home(t);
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
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: /);
  }
  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  for (const command of ['agents', 'skills', 'instructions']) {
    assert.match(help.stdout, new RegExp(`^\\s+${command}\\b`, 'm'));
    const sub = cli([command, '--help']);
    assert.equal(sub.status, 0);
    assert.equal(sub.stderr, '');
    assert.match(sub.stdout, new RegExp(`Usage: slopq ${command}`));
    assert.match(sub.stdout, /--cwd <path>/);
  }
  const missing = cli(['agents', '--cwd', 'missing']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
});

test('CLI inventory prints nothing for no entries without state or extensions', (t) => {
  const { env, ok, cli } = home(t);
  const project = join(env.HOME, 'project');
  mkdirSync(project);
  for (const id of ['default', 'orchestrator', 'worker'])
    writeAgent(project, id, '---\nname: wrong\n---\nBroken');
  const extensions = join(env.XDG_CONFIG_HOME, 'slopq', 'extensions');
  mkdirSync(extensions, { recursive: true });
  writeFileSync(join(extensions, 'boom.mjs'), `throw new Error('extension loaded')`);
  for (const command of ['agents', 'skills', 'instructions']) {
    const result = cli([command, '--cwd', project]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    const tty = spawnSync(
      'script',
      ['-qec', `exec "$NODE" "$BIN" ${command} --cwd "$CWD"`, '/dev/null'],
      {
        env: { ...env, NODE: process.execPath, BIN: bin, CWD: project },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    assert.equal(tty.error, undefined);
    assert.equal(tty.status, 0, tty.stderr);
    assert.equal(tty.stdout, '');
  }
  assert.equal(ok(['ls']), '');
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});
