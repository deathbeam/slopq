import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { fauxToolCall } from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { plain, tty } from './support/attach-helpers.ts';
import { bin, home, localHome, until, writeAgent, writeSkill } from './support/home.ts';
import {
  blockedNpm,
  cliAt,
  commandEntry,
  fakeNpm,
  fixture,
  install,
  killLater,
  manifest,
  manifestPath,
  npmPids,
  uninstall,
} from './support/packages.ts';

const toolsFixture = new URL('./support/tools-fixture.ts', import.meta.url).href;
const repo = fileURLToPath(new URL('..', import.meta.url));

const packageEntry = `export default api => {
  api.registerTool({
    name: 'pkg_tool',
    description: 'Package tool',
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { content: [{ type: 'text', text: 'from package tool' }] };
    },
  });
  api.registerCommand('pkgcmd', (command, ctx) => {
    command.description('Package command').action(() => ctx.print('from package command'));
  });
};`;

test('slopq loads no extensions by default', (t) => {
  const h = home(t, { packages: false });
  assert.doesNotMatch(h.ok(['--help']), /\nExtensions:/);
  assert.doesNotMatch(h.ok(['providers']), /inferhub|combo/);
  assert.doesNotMatch(h.ok(['prompt', '--agent', 'orchestrator']), /<environment>/);
  assert.match(h.cli(['plans']).stderr, /unknown command 'plans'/);
});

test('an installed package provides a tool, command, agent and skill', (t) => {
  const h = home(t, { packages: false });
  h.env.NODE_OPTIONS = `--import=${toolsFixture}`;
  const root = join(h.env.HOME, 'fixtures');
  const dir = fixture(root, 'good', 'slopq-fixture', packageEntry, {
    agents: {
      pkgagent:
        '---\nname: pkgagent\ndescription: Package agent\ntools: [pkg_tool]\n---\nPackage agent prompt\n',
      reader: '---\nname: reader\ndescription: Package reader\ntools: [bash]\n---\nReader prompt\n',
      reviewer:
        '---\nname: reviewer\ndescription: Package reviewer\ntools: []\n---\nPackage reviewer prompt\n',
    },
    skills: {
      pkgskill:
        '---\nname: pkgskill\ndescription: Package skill description\n---\nPackage skill body\n',
      shared:
        '---\nname: shared\ndescription: Package shared description\n---\nPackage shared body\n',
    },
    files: {
      'extensions/ignored.d.ts': "throw new Error('declaration');",
      'extensions/extra.js': commandEntry('jscmd'),
    },
  });
  install(h, join(repo, 'packages', 'extensions', 'skills'));
  install(h, join(repo, 'packages', 'extensions', 'bash'));
  const installed = h.cli(['install', dir]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /added 1 package/);
  assert.doesNotMatch(installed.stdout, /Restart attach/);
  assert.equal(manifest(h).private, true);
  assert.ok(manifest(h).dependencies?.['slopq-fixture']);
  assert.ok(manifest(h).dependencies?.['@slopq/skills']);

  const onlySkills = fixture(root, 'skills-only', 'slopq-only', undefined, {
    skills: { only: '---\nname: only\ndescription: Only skill description\n---\nOnly body\n' },
  });
  install(h, onlySkills);

  const transitive = join(h.env.XDG_CONFIG_HOME, 'slopq/packages/node_modules/slopq-extra');
  mkdirSync(join(transitive, 'extensions'), { recursive: true });
  writeFileSync(
    join(transitive, 'package.json'),
    JSON.stringify({ name: 'slopq-extra', version: '1.0.0', type: 'module' }),
  );
  writeFileSync(join(transitive, 'extensions/extra.mjs'), commandEntry('extracmd'));

  assert.equal(h.ok(['pkgcmd']), 'from package command\n');
  assert.equal(h.ok(['jscmd']), 'jscmd\n');
  assert.match(h.ok(['agents']), /^pkgagent\t/m);
  assert.ok(h.ok(['prompt', '--agent', 'pkgagent']).includes('Package agent prompt'));
  assert.equal(
    h.ok([
      'run',
      JSON.stringify(fauxToolCall('pkg_tool', {})),
      '--agent',
      'pkgagent',
      '--model',
      'faux/faux-1',
    ]),
    'from package tool\n',
  );
  assert.match(h.cli(['extracmd']).stderr, /unknown command 'extracmd'/);

  const skills = h.ok(['skills', '--cwd', h.env.HOME]);
  assert.match(skills, /^pkgskill\t/m);
  assert.match(skills, /^shared\t/m);
  assert.match(skills, /^only\t/m);
  assert.match(skills, /^slopq\t.*\/@slopq\/skills\/skills\/slopq\/SKILL\.md$/m);
  const fromHome = h.ok(['prompt', '--agent', 'reader', '--cwd', h.env.HOME]);
  assert.ok(fromHome.includes('Package skill description'));
  assert.ok(fromHome.includes('Package shared description'));
  assert.ok(fromHome.includes('Only skill description'));
  assert.ok(fromHome.includes('<name>slopq</name>'));

  assert.ok(h.ok(['prompt', '--agent', 'reviewer']).includes('Package reviewer prompt'));
  writeAgent(
    h.env.HOME,
    'reviewer',
    '---\nname: reviewer\ndescription: Home reviewer\ntools: []\n---\nHome reviewer prompt\n',
  );
  const fromHomeAgent = h.ok(['prompt', '--agent', 'reviewer']);
  assert.ok(fromHomeAgent.includes('Home reviewer prompt'));
  assert.ok(!fromHomeAgent.includes('Package reviewer prompt'));
  writeSkill(
    h.env.HOME,
    'shared',
    '---\nname: shared\ndescription: Home shared description\n---\nHome shared body\n',
  );
  const withHomeSkill = h.ok(['prompt', '--agent', 'reader', '--cwd', h.env.HOME]);
  assert.ok(withHomeSkill.includes('Home shared description'));
  assert.ok(!withHomeSkill.includes('Package shared description'));

  const project = join(h.env.HOME, 'project');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, '.agents/agents'), { recursive: true });
  writeFileSync(
    join(project, '.agents/agents/reviewer.md'),
    '---\nname: reviewer\ndescription: Project reviewer\ntools: []\n---\nProject reviewer prompt\n',
  );
  writeSkill(
    project,
    'shared',
    '---\nname: shared\ndescription: Project shared description\n---\nProject shared body\n',
  );
  const fromProject = h.ok(['prompt', '--agent', 'reviewer', '--cwd', project]);
  assert.ok(fromProject.includes('Project reviewer prompt'));
  assert.ok(!fromProject.includes('Home reviewer prompt'));
  const projectSkills = h.ok(['prompt', '--agent', 'reader', '--cwd', project]);
  assert.ok(projectSkills.includes('Project shared description'));
  assert.ok(!projectSkills.includes('Home shared description'));
  assert.ok(projectSkills.includes('Package skill description'));
});

test('uninstall removes an installed package', (t) => {
  const h = home(t, { packages: false });
  const dir = fixture(join(h.env.HOME, 'fixtures'), 'main', 'slopq-main', commandEntry('maincmd'));
  install(h, dir);
  assert.equal(h.ok(['maincmd']), 'maincmd\n');
  uninstall(h, 'slopq-main');
  assert.match(h.cli(['maincmd']).stderr, /unknown command 'maincmd'/);
  assert.equal(manifest(h).private, true);
  assert.ok(!('slopq-main' in (manifest(h).dependencies ?? {})));
});

test('two installed packages with the same extension name fail clearly', (t) => {
  const h = home(t, { packages: false });
  const root = join(h.env.HOME, 'fixtures');
  const first = fixture(root, 'first', '@slopq/dup', commandEntry('dupcmd'));
  const second = fixture(root, 'second', 'slopq-dup', commandEntry('dupcmd'));
  install(h, first);
  install(h, second);

  const failed = h.cli(['prompt']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /@slopq\/dup/);
  assert.match(failed.stderr, /slopq-dup/);
  assert.match(failed.stderr, /both provide extension dup/);

  const listed = h.cli(['agents']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stderr, /both provide extension dup/);
  assert.match(h.cli(['dupcmd']).stderr, /unknown command 'dupcmd'/);
});

test('install resolves relative paths, tarballs and name@file specs from the user cwd', (t) => {
  const h = home(t, { packages: false });
  const work = join(h.env.HOME, 'work');
  fixture(work, 'fixture', 'slopq-relative', commandEntry('relcmd'));
  const project = join(work, 'project');
  mkdirSync(project, { recursive: true });
  const relative = cliAt(h, project, ['install', '../fixture']);
  assert.equal(relative.status, 0, relative.stderr);
  const tarballSource = fixture(work, 'tarball', 'slopq-tarball', commandEntry('tgzcmd'));
  const packed = spawnSync('npm', ['pack'], {
    cwd: tarballSource,
    env: h.env,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(packed.status, 0, packed.stderr);
  renameSync(
    join(tarballSource, packed.stdout.trim().split('\n').at(-1) ?? ''),
    join(project, 'web-1.0.0.tgz'),
  );
  fixture(work, 'x', 'slopq-alias', commandEntry('aliascmd'));
  const result = cliAt(h, project, ['install', 'web-1.0.0.tgz', 'slopq-alias@file:../x']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(manifest(h).dependencies?.['slopq-tarball']);
  assert.ok(manifest(h).dependencies?.['slopq-alias']);
  assert.equal(h.ok(['relcmd']), 'relcmd\n');
  assert.equal(h.ok(['tgzcmd']), 'tgzcmd\n');
  assert.equal(h.ok(['aliascmd']), 'aliascmd\n');
});

test('client install and uninstall use the given cwd', async (t) => {
  const h = localHome(t, { packages: false });
  const work = join(h.env.HOME, 'work');
  fixture(work, 'fixture', 'slopq-client', commandEntry('clientcmd'));
  const project = join(work, 'project');
  mkdirSync(project, { recursive: true });
  const installed = await slopq.install(['../fixture'], { cwd: project });
  assert.match(installed, /added 1 package/);
  assert.equal(h.ok(['clientcmd']), 'clientcmd\n');
  const removed = await slopq.uninstall(['slopq-client']);
  assert.match(removed, /removed 1 package/);
  assert.match(h.cli(['clientcmd']).stderr, /unknown command 'clientcmd'/);
});

test('npm failure shows its stderr in the error message and exits 1', (t) => {
  const h = home(t, { packages: false });
  fakeNpm(h, `printf 'fake npm exploded\n' >&2\nexit 254`);
  const result = h.cli(['install', 'anything']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'slopq: npm install failed: fake npm exploded\n');
});
test('specs starting with -- go to npm after -- instead of being parsed as options', (t) => {
  const h = home(t, { packages: false });
  fakeNpm(h, `printf '%s\n' "$@"`);
  const result = h.cli(['install', '--', '--save-dev']);
  assert.equal(result.status, 0, result.stderr);
  const args = result.stdout.trim().split('\n');
  assert.equal(args[0], 'install');
  assert.ok(args.includes('--no-global'));
  assert.ok(args.includes('--save-prod'));
  assert.ok(args.includes('--save'));
  const separator = args.indexOf('--');
  const prefix = args.indexOf('--prefix');
  assert.ok(separator > prefix);
  assert.equal(args.indexOf('--save-dev'), separator + 1);
});

test('install --update updates only registry dependencies to latest', (t) => {
  const h = home(t, { packages: false });
  mkdirSync(join(h.env.XDG_CONFIG_HOME, 'slopq/packages'), { recursive: true });
  const dependencies = {
    '@slopq/bash': '^0.0.1',
    'slopq-plain': '~1.2.3',
    'slopq-local': 'file:../local',
    'slopq-tarball': 'https://example.com/slopq-tarball-1.0.0.tgz',
    'slopq-git': 'git+https://example.com/repo.git',
    'slopq-short': 'user/repo',
    'slopq-npm': 'npm:other@^1.0.0',
  };
  writeFileSync(manifestPath(h), JSON.stringify({ private: true, dependencies }));
  fakeNpm(h, `printf '%s\n' "$@"`);
  const result = h.cli(['install', '-u']);
  assert.equal(result.status, 0, result.stderr);
  const args = result.stdout.trim().split('\n');
  assert.equal(args[0], 'install');
  assert.ok(args.includes('--no-global'));
  assert.ok(args.includes('--save-prod'));
  assert.ok(args.includes('--save'));
  const separator = args.indexOf('--');
  assert.ok(separator > args.indexOf('--prefix'));
  assert.deepEqual(args.slice(separator + 1), ['@slopq/bash@latest', 'slopq-plain@latest']);
  assert.deepEqual(manifest(h).dependencies, dependencies);
});

test('install --update with no registry dependencies restores without failing', (t) => {
  const h = home(t, { packages: false });
  fakeNpm(h, `printf '%s\n' "$@"`);
  const absent = h.cli(['install', '--update']);
  assert.equal(absent.status, 0, absent.stderr);
  const absentArgs = absent.stdout.trim().split('\n');
  assert.equal(absentArgs[0], 'install');
  assert.ok(!absentArgs.includes('--'));
  const dependencies = { 'slopq-local': 'file:../local' };
  writeFileSync(manifestPath(h), JSON.stringify({ private: true, dependencies }));
  const local = h.cli(['install', '--update']);
  assert.equal(local.status, 0, local.stderr);
  const localArgs = local.stdout.trim().split('\n');
  assert.equal(localArgs[0], 'install');
  assert.ok(!localArgs.includes('--'));
  assert.deepEqual(manifest(h).dependencies, dependencies);
});

test('install --update rejects package specs without running npm', async (t) => {
  const h = localHome(t, { packages: false });
  const marker = join(h.env.HOME, 'npm-ran');
  fakeNpm(h, `touch ${JSON.stringify(marker)}\nprintf '%s\n' "$@"`);
  const result = h.cli(['install', '-u', '@slopq/bash@latest']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /<name>@latest/);
  await assert.rejects(slopq.install(['@slopq/bash@latest'], { update: true }), /<name>@latest/);
  assert.equal(existsSync(marker), false);
});

test('npm config cannot redirect installs, skip dependencies or block workspaces', (t) => {
  const h = home(t, { packages: false });
  h.env.npm_config_global = 'true';
  h.env.npm_config_save = 'false';
  h.env.npm_config_workspaces = 'true';
  const dir = fixture(join(h.env.HOME, 'fixtures'), 'env', 'slopq-env', commandEntry('envcmd'));
  const result = h.cli(['install', dir]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(manifest(h).dependencies?.['slopq-env']);
  assert.equal(
    existsSync(join(h.env.XDG_CONFIG_HOME, 'slopq/packages/node_modules/slopq-env')),
    true,
  );
  assert.equal(h.ok(['envcmd']), 'envcmd\n');
  uninstall(h, 'slopq-env');
  assert.ok(!('slopq-env' in (manifest(h).dependencies ?? {})));
});

test('installed packages load in extension-name order', (t) => {
  const h = home(t, { packages: false });
  h.fake();
  const root = join(h.env.HOME, 'fixtures');
  function transform(marker: string) {
    return `export default api => api.on('transformContext', messages => messages.map(m =>
      m.role === 'user' ? { ...m, content: [{ type: 'text', text: m.content[0].text + '-${marker}' }] } : m));`;
  }
  const zed = fixture(root, 'zed', '@me/slopq-zed', transform('zed'));
  const alpha = fixture(root, 'alpha', 'slopq-alpha', transform('alpha'));
  assert.equal(h.cli(['install', zed, alpha]).status, 0);
  const current = manifest(h);
  writeFileSync(
    manifestPath(h),
    JSON.stringify({
      ...current,
      dependencies: {
        '@me/slopq-zed': current.dependencies?.['@me/slopq-zed'],
        'slopq-alpha': current.dependencies?.['slopq-alpha'],
      },
    }),
  );
  assert.equal(h.ok(['run', 'test', '--model', 'faux/faux-1']), 'test-alpha-zed\n');
});

test('attach /install shows npm output in the command panel and asks to restart', async (t) => {
  const h = home(t);
  h.fake();
  const dir = fixture(
    join(h.env.HOME, 'fixtures'),
    'attach',
    'slopq-attach',
    commandEntry('attachcmd'),
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const screen = tty(t, h.env, id);
  function frame() {
    return plain(screen.rawFrame());
  }
  await until(() => frame().includes('Ctrl+C detach'));
  screen.type(`/install ${dir}\r`);
  await until(
    () =>
      frame().includes('added 1 package') && frame().includes('Restart attach to use the change'),
  );
  assert.match(frame(), /added 1 package/);
  assert.ok(manifest(h).dependencies?.['slopq-attach']);
  for (const [input, expected] of [
    ['/install --help', 'Usage: slopq install'],
    ['/install --bad', "unknown option '--bad'"],
  ]) {
    const before = screen.text().length;
    screen.type(`${input}\r`);
    await until(() => screen.text().slice(before).includes(expected));
    assert.doesNotMatch(screen.text().slice(before), /Restart attach to use the change/);
  }
  screen.type('\x03');
  await screen.done();
});

test('aborting install rejects with the abort error and frees the caller at once', async (t) => {
  const h = home(t, { packages: false });
  const pidFile = join(h.env.HOME, 'npm-pids');
  blockedNpm(h, pidFile);
  const script = `
    import { existsSync } from 'node:fs';
    import { slopq } from '@slopq/cli';
    const controller = new AbortController();
    const wait = setInterval(() => {
      if (!existsSync(${JSON.stringify(pidFile)})) return;
      clearInterval(wait);
      setTimeout(() => controller.abort(), 150);
    }, 10);
    try {
      await slopq.install(['anything'], {
        cwd: ${JSON.stringify(h.env.HOME)},
        signal: controller.signal,
      });
      console.log('resolved');
    } catch (error) {
      console.log('rejected:' + error.name);
    }
  `;
  const started = Date.now();
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repo,
    env: h.env,
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  const elapsed = Date.now() - started;
  const pids = existsSync(pidFile) ? npmPids(pidFile) : undefined;
  killLater(t, pids);
  assert.equal(result.error, undefined, `caller did not exit promptly: ${result.error?.message}`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /rejected:AbortError/);
  assert.ok(elapsed < 4000, `caller took ${elapsed}ms`);
  assert.ok(pids, 'fake npm did not start');
  await until(() => !existsSync(`/proc/${pids.npm}`), 2000);
});
test('Ctrl+C in a PTY cancels install and reaches npm and its child', async (t) => {
  const h = home(t, { packages: false });
  const pidFile = join(h.env.HOME, 'npm-pids');
  blockedNpm(h, pidFile);
  const pty = spawn('script', ['-qec', 'exec "$NODE" "$BIN" install anything', '/dev/null'], {
    cwd: h.env.HOME,
    env: { ...h.env, NODE: process.execPath, BIN: bin },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 10000,
  });
  const closed = once(pty, 'close');
  t.after(() => pty.kill('SIGKILL'));
  await until(() => existsSync(pidFile), 2000);
  const pids = npmPids(pidFile);
  killLater(t, pids);
  const started = Date.now();
  pty.stdin.write('\x03');
  const [code, signal] = await closed;
  assert.ok(Date.now() - started < 4000, 'slopq took too long to exit');
  assert.equal(signal, null);
  assert.equal(code, 130);
  await until(() => !existsSync(`/proc/${pids.npm}`), 2000);
  await until(() => !existsSync(`/proc/${pids.descendant}`), 2000);
});
test('missing cwd is rejected before spawning npm', async (t) => {
  const h = localHome(t, { packages: false });
  const missing = join(h.env.HOME, 'missing');
  for (const operation of [
    () => slopq.install(['anything'], { cwd: missing }),
    () => slopq.uninstall(['anything'], { cwd: missing }),
  ]) {
    await assert.rejects(operation(), /ENOENT: no such file or directory/);
  }
  assert.equal(existsSync(join(h.env.XDG_CONFIG_HOME, 'slopq/packages')), false);
});

test('broken installed packages fail as before while install and uninstall still repair', (t) => {
  const h = home(t, { packages: false });
  const root = join(h.env.HOME, 'fixtures');
  const good = fixture(root, 'good', 'slopq-good', commandEntry('goodcmd'));
  const bad = fixture(root, 'bad', 'slopq-bad', `throw new Error('broken package boom');`);
  install(h, good);
  install(h, bad);

  const failed = h.cli(['prompt']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /broken package boom/);
  assert.match(failed.stderr, /slopq-bad/);

  const managed = h.cli(['agents']);
  assert.equal(managed.status, 0, managed.stderr);
  assert.match(managed.stderr, /broken package boom/);

  const extra = fixture(root, 'extra', 'slopq-extra', commandEntry('extracmd'));
  install(h, extra);
  uninstall(h, 'slopq-bad');
  assert.equal(h.ok(['goodcmd']), 'goodcmd\n');
  assert.equal(h.ok(['extracmd']), 'extracmd\n');

  const modulePath = join(h.env.XDG_CONFIG_HOME, 'slopq/packages/node_modules/slopq-good');
  rmSync(modulePath, { recursive: true, force: true });
  const missing = h.cli(['prompt']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /slopq-good/);
  assert.match(missing.stderr, /Cannot find package 'slopq-good'; run `slopq install`/);
  install(h, good);
  assert.equal(h.ok(['goodcmd']), 'goodcmd\n');
  rmSync(modulePath, { recursive: true, force: true });
  uninstall(h, 'slopq-good');
  assert.ok(!('slopq-good' in (manifest(h).dependencies ?? {})));

  const flat = join(root, 'flat');
  mkdirSync(flat);
  writeFileSync(
    join(flat, 'package.json'),
    JSON.stringify({ name: 'slopq-flat', version: '1.0.0', type: 'module' }),
  );
  writeFileSync(join(flat, 'extensions'), 'not a directory');
  install(h, flat);
  const flatPrompt = h.cli(['prompt']);
  assert.equal(flatPrompt.status, 1);
  assert.match(flatPrompt.stderr, /slopq-flat.*ENOTDIR/);
  const flatAgents = h.cli(['agents']);
  assert.equal(flatAgents.status, 0, flatAgents.stderr);
  assert.match(flatAgents.stderr, /slopq-flat.*ENOTDIR/);
  const fixed = fixture(root, 'fixed', 'slopq-fixed', commandEntry('fixedcmd'));
  install(h, fixed);
  uninstall(h, 'slopq-flat');
  assert.equal(h.ok(['fixedcmd']), 'fixedcmd\n');
});

test('extensions resolve @slopq/cli, pi-ai and commander to the running copies, not copies beside them', (t) => {
  const h = home(t, { packages: false });
  const dir = fixture(
    join(h.env.HOME, 'fixtures'),
    'copy',
    'slopq-copy',
    `import { slopq } from '@slopq/cli';
     import { getSystemMessageText } from '@earendil-works/pi-ai';
     import { Command } from 'commander';
     import { marker } from '@slopq/other';
     export default api => api.registerCommand('copycmd', (command, ctx) => {
       command.action(() =>
         ctx.print([typeof slopq.run, typeof getSystemMessageText, typeof Command, marker].join(':')),
       );
     });`,
    {
      files: {
        'node_modules/@slopq/cli/package.json':
          '{"name":"@slopq/cli","version":"0.0.0","type":"module","exports":"./index.mjs"}',
        'node_modules/@slopq/cli/index.mjs': `throw new Error('decoy @slopq/cli loaded');`,
        'node_modules/@slopq/other/package.json':
          '{"name":"@slopq/other","version":"0.0.0","type":"module","exports":"./index.mjs"}',
        'node_modules/@slopq/other/index.mjs': `export const marker = 'local';`,
        'node_modules/@earendil-works/pi-ai/package.json':
          '{"name":"@earendil-works/pi-ai","version":"0.0.0","type":"module","exports":"./index.mjs"}',
        'node_modules/@earendil-works/pi-ai/index.mjs': `throw new Error('decoy pi-ai loaded');`,
        'node_modules/commander/package.json':
          '{"name":"commander","version":"0.0.0","type":"module","exports":"./index.mjs"}',
        'node_modules/commander/index.mjs': `throw new Error('decoy commander loaded');`,
      },
    },
  );
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'slopq-copy', version: '1.0.0', type: 'commonjs' }),
  );
  writeFileSync(
    join(dir, 'extensions/cjs.js'),
    `const { slopq } = require('@slopq/cli');
     const { getSystemMessageText } = require('@earendil-works/pi-ai');
     const { Command } = require('commander');
     const { marker } = require('@slopq/other');
     module.exports = api => api.registerCommand('cjscmd', (command, ctx) => {
       command.action(() =>
         ctx.print([typeof slopq.run, typeof getSystemMessageText, typeof Command, marker].join(':')),
       );
     });`,
  );
  install(h, dir);
  assert.equal(h.ok(['copycmd']), 'function:function:function:local\n');
  assert.equal(h.ok(['cjscmd']), 'function:function:function:local\n');
});

test('install without arguments restores a local package inside the config directory, through a symlink too', (t) => {
  for (const symlink of [false, true]) {
    const h = home(t, { packages: false });
    const config = join(h.env.XDG_CONFIG_HOME, 'slopq');
    const base = symlink ? join(h.env.HOME, 'dotfiles', 'slopq') : config;
    if (symlink) {
      rmSync(config, { recursive: true, force: true });
      mkdirSync(base, { recursive: true });
      symlinkSync(base, config, 'dir');
    }
    fixture(base, 'local-ext', 'slopq-local', commandEntry('localcmd'));
    const installed = cliAt(h, config, ['install', './local-ext']);
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(manifest(h).dependencies?.['slopq-local'], 'file:../local-ext');
    assert.equal(readFileSync(join(base, 'packages/.gitignore'), 'utf8'), 'node_modules/\n');
    assert.equal(h.ok(['localcmd']), 'localcmd\n');

    const restored = home(t, { packages: false });
    const restoredConfig = join(restored.env.XDG_CONFIG_HOME, 'slopq');
    const restoredBase = symlink ? join(restored.env.HOME, 'dotfiles', 'slopq') : restoredConfig;
    if (symlink) {
      rmSync(restoredConfig, { recursive: true, force: true });
      mkdirSync(restoredBase, { recursive: true });
      symlinkSync(restoredBase, restoredConfig, 'dir');
    }
    cpSync(join(base, 'local-ext'), join(restoredBase, 'local-ext'), { recursive: true });
    const restoredPackages = join(restoredBase, 'packages');
    mkdirSync(restoredPackages, { recursive: true });
    for (const file of ['package.json', 'package-lock.json']) {
      cpSync(join(base, 'packages', file), join(restoredPackages, file));
    }
    const restore = restored.cli(['install']);
    assert.equal(restore.status, 0, restore.stderr);
    assert.doesNotMatch(restore.stderr, /Cannot find package 'slopq-local'/);
    assert.equal(readFileSync(join(restoredPackages, '.gitignore'), 'utf8'), 'node_modules/\n');
    assert.equal(restored.ok(['localcmd']), 'localcmd\n');
    const removed = restored.cli(['uninstall', 'slopq-local']);
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(restored.cli(['localcmd']).stderr, /unknown command 'localcmd'/);
  }
});

test('importing @slopq/cli installs no resolver hooks', (t) => {
  const h = home(t, { packages: false });
  const script = `
    import module from 'node:module';
    let calls = 0;
    const registerHooks = module.registerHooks;
    module.registerHooks = (...args) => { calls++; return registerHooks(...args); };
    module.syncBuiltinESMExports();
    await import('@slopq/cli');
    console.log(calls);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: h.env,
    cwd: repo,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '0');
});
