import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { home } from './support/home.ts';

const source = fileURLToPath(new URL('../scripts/sandbox', import.meta.url));

function findMount(argv: string[], flag: string, dir: string) {
  return argv.findIndex(
    (arg, index) => arg === flag && argv[index + 1] === dir && argv[index + 2] === dir,
  );
}

function mountIndex(argv: string[], flag: string, dir: string) {
  const index = findMount(argv, flag, dir);
  assert.notEqual(index, -1, `Missing ${flag} ${dir} in ${argv.join(' ')}`);
  return index;
}

test('sandbox confines optional paths and mounts protected directories last', async (t) => {
  const { env } = home(t);
  const fakeBin = join(env.HOME, 'bin');
  const allowed = join(env.HOME, 'allowed');
  const allowedLink = join(env.HOME, 'allowed-link');
  const work = join(allowed, 'work');
  const research = join(allowed, 'research');
  const parent = join(allowed, 'parent');
  const protectedDir = join(parent, 'config');
  const protectedScript = join(protectedDir, 'bin/.local/bin/sandbox');
  const subdirectory = join(protectedDir, 'sub');
  const protectedLink = join(env.HOME, 'protected-link');
  const secondProtected = join(env.HOME, 'second-protected');
  const unlisted = join(env.HOME, 'unlisted');
  const sibling = join(env.HOME, 'allowed-other');
  for (const dir of [
    fakeBin,
    work,
    research,
    protectedDir,
    subdirectory,
    secondProtected,
    unlisted,
    sibling,
  ])
    mkdirSync(dir, { recursive: true });
  for (const repo of [work, research, protectedDir, unlisted, sibling]) {
    const result = spawnSync('git', ['init', '-q', repo], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  mkdirSync(dirname(protectedScript), { recursive: true });
  copyFileSync(source, protectedScript);
  chmodSync(protectedScript, 0o755);
  symlinkSync(protectedScript, join(fakeBin, 'sandbox'));
  symlinkSync(allowed, allowedLink, 'dir');
  symlinkSync(protectedDir, protectedLink, 'dir');
  symlinkSync(unlisted, join(allowed, 'link'), 'dir');
  writeFileSync(
    join(fakeBin, 'bwrap'),
    `#!${process.execPath}\nimport { existsSync } from 'node:fs';\nconst args = process.argv.slice(2);\nprocess.stdout.write(JSON.stringify(args));\nfor (let i = 0; i < args.length; i++) if (args[i] === '--ro-bind' && !existsSync(args[i + 1])) process.exit(1);\n`,
    { mode: 0o755 },
  );
  env.PATH = `${fakeBin}:${env.PATH}`;
  env.SHELL = '/bin/bash';

  function run(cwd: string, agent: string | undefined, args: readonly string[] = []) {
    const childEnv = { ...env };
    if (agent === undefined) delete childEnv.SLOPQ_AGENT;
    else childEnv.SLOPQ_AGENT = agent;
    const result = spawnSync('sandbox', args, { cwd, env: childEnv, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    return {
      status: result.status,
      stderr: result.stderr,
      argv: result.stdout ? (JSON.parse(result.stdout) as string[]) : [],
    };
  }

  let result = run(work, 'worker', ['--bind', research, '--allow', allowedLink]);
  assert.equal(result.status, 0, result.stderr);
  let index = mountIndex(result.argv, '--bind', work);
  assert.deepEqual(result.argv.slice(index, index + 6), [
    '--bind',
    work,
    work,
    '--ro-bind-try',
    join(work, '.git'),
    join(work, '.git'),
  ]);
  mountIndex(result.argv, '--bind', research);
  assert.equal(findMount(result.argv, '--ro-bind', protectedDir), -1);

  result = run(research, 'researcher', ['--allow', allowed, '--bind', work]);
  assert.equal(result.status, 0, result.stderr);
  mountIndex(result.argv, '--ro-bind', research);
  assert.equal(findMount(result.argv, '--bind', research), -1);

  for (const agent of ['worker', undefined] as const) {
    const mounted = run(unlisted, agent);
    assert.equal(mounted.status, 0, mounted.stderr);
    mountIndex(mounted.argv, '--bind', unlisted);
  }

  result = run(work, undefined, ['--allow', allowed, '--bind', research]);
  assert.equal(result.status, 0, result.stderr);
  mountIndex(result.argv, '--bind', work);
  mountIndex(result.argv, '--bind', research);

  for (const cwd of [protectedDir, subdirectory, parent]) {
    const mounted = run(cwd, 'worker', ['--allow', allowed, '--protect', protectedDir]);
    assert.equal(mounted.status, 0, mounted.stderr);
    const writable = mountIndex(mounted.argv, '--bind', cwd);
    const protectedMount = mountIndex(mounted.argv, '--ro-bind', protectedDir);
    assert.ok(protectedMount > writable, `${cwd}: ${mounted.argv.join(' ')}`);
  }

  result = run(work, 'worker', [
    '--bind',
    protectedDir,
    '--protect',
    protectedDir,
    '--allow',
    allowed,
  ]);
  assert.equal(result.status, 0, result.stderr);
  index = mountIndex(result.argv, '--bind', protectedDir);
  assert.ok(mountIndex(result.argv, '--ro-bind', protectedDir) > index);

  result = run(work, 'worker', [
    '--protect',
    protectedDir,
    '--allow',
    allowed,
    '--protect',
    secondProtected,
  ]);
  assert.equal(result.status, 0, result.stderr);
  index = mountIndex(result.argv, '--bind', work);
  const firstProtected = mountIndex(result.argv, '--ro-bind', protectedDir);
  const secondProtectedMount = mountIndex(result.argv, '--ro-bind', secondProtected);
  assert.ok(firstProtected > index && secondProtectedMount > firstProtected);

  result = run(work, 'worker', ['--allow', allowed, '--protect', protectedLink]);
  assert.equal(result.status, 0, result.stderr);
  mountIndex(result.argv, '--ro-bind', protectedDir);
  assert.equal(findMount(result.argv, '--ro-bind', protectedLink), -1);

  result = run(unlisted, undefined, ['--protect', protectedDir]);
  assert.equal(result.status, 0, result.stderr);
  index = mountIndex(result.argv, '--bind', unlisted);
  assert.ok(mountIndex(result.argv, '--ro-bind', protectedDir) > index);

  for (const [name, cwd, args] of [
    ['unlisted directory', unlisted, ['--allow', allowed]],
    ['allowed directory itself', allowed, ['--allow', allowed]],
    ['shared-prefix sibling', sibling, ['--allow', allowed]],
    ['symlink outside', join(allowed, 'link'), ['--allow', allowed]],
    ['disallowed bind', work, ['--allow', allowed, '--bind', unlisted]],
    ['disallowed symlink bind', work, ['--allow', allowed, '--bind', join(allowed, 'link')]],
    ['bind equals allowed directory', work, ['--allow', allowed, '--bind', allowed]],
  ] as const) {
    const refused = run(cwd, 'worker', args);
    assert.notEqual(refused.status, 0, name);
    assert.match(refused.stderr, /refusing path/, name);
    assert.deepEqual(refused.argv, [], name);
  }

  for (const [name, cwd, args] of [
    ['no-agent unlisted cwd', unlisted, ['--allow', allowed]],
    ['no-agent allowed cwd', allowed, ['--allow', allowed]],
    ['no-agent disallowed bind', work, ['--allow', allowed, '--bind', unlisted]],
  ] as const) {
    const refused = run(cwd, undefined, args);
    assert.notEqual(refused.status, 0, name);
    assert.match(refused.stderr, /refusing path/, name);
    assert.deepEqual(refused.argv, [], name);
  }

  for (const agent of [undefined, 'worker'] as const) {
    for (const dir of [env.HOME, dirname(env.HOME), '/']) {
      for (const bind of [false, true]) {
        const name = `${agent ?? 'no-agent'} ${bind ? 'bind' : 'cwd'} ${dir}`;
        const refused = run(bind ? work : dir, agent, bind ? ['--bind', dir] : []);
        assert.notEqual(refused.status, 0, name);
        assert.match(refused.stderr, /refusing path/, name);
        assert.deepEqual(refused.argv, [], name);
      }
    }
  }

  for (const agent of [undefined, 'worker'] as const) {
    for (const dir of [join(work, '.git'), join(work, '.git', 'objects')]) {
      for (const bind of [false, true]) {
        const name = `${agent ?? 'no-agent'} ${bind ? 'bind' : 'cwd'} ${dir}`;
        const refused = run(bind ? work : dir, agent, bind ? ['--bind', dir] : []);
        assert.notEqual(refused.status, 0, name);
        assert.match(refused.stderr, /refusing path/, name);
        assert.doesNotMatch(refused.stderr, /agent path/, name);
        assert.deepEqual(refused.argv, [], name);
      }
    }
  }

  const display = {
    XDG_RUNTIME_DIR: join(env.HOME, 'runtime'),
    WAYLAND_DISPLAY: 'wayland-test',
    DISPLAY: ':99',
    XAUTHORITY: join(env.HOME, 'xauthority'),
  };
  Object.assign(env, display);
  for (const agent of [undefined, 'worker'] as const) {
    const displayed = run(work, agent, ['--allow', allowed]);
    assert.equal(displayed.status, 0, displayed.stderr);
    assert.equal(displayed.argv.includes('--bind-try'), false);
    for (const value of Object.values(display)) {
      assert.equal(
        displayed.argv.some((arg) => arg.includes(value)),
        false,
      );
    }
  }

  result = run(work, 'worker', ['--allow', allowed, '--protect', join(env.HOME, 'missing')]);
  assert.notEqual(result.status, 0);
  const missing = join(env.HOME, 'missing');
  mountIndex(result.argv, '--ro-bind', missing);
  assert.equal(findMount(result.argv, '--ro-bind-try', missing), -1);
});
