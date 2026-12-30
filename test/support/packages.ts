import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { bin, home } from './home.ts';

export function fixture(
  root: string,
  folder: string,
  name: string,
  entry: string | undefined,
  options: {
    agents?: Record<string, string>;
    skills?: Record<string, string>;
    files?: Record<string, string>;
  } = {},
) {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', type: 'module' }),
  );
  if (entry !== undefined) {
    const extensions = join(dir, 'extensions');
    mkdirSync(extensions, { recursive: true });
    const base = name.slice(name.lastIndexOf('/') + 1).replace(/^slopq-/, '');
    writeFileSync(join(extensions, `${base}.mjs`), entry);
  }
  for (const [id, source] of Object.entries(options.agents ?? {})) {
    mkdirSync(join(dir, 'agents'), { recursive: true });
    writeFileSync(join(dir, 'agents', `${id}.md`), source);
  }
  for (const [id, source] of Object.entries(options.skills ?? {})) {
    const skillDir = join(dir, 'skills', id);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), source);
  }
  for (const [path, content] of Object.entries(options.files ?? {})) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

export function installExtensionPackages(env: { XDG_CONFIG_HOME: string }, names: string[]) {
  const root = join(env.XDG_CONFIG_HOME, 'slopq/packages');
  const dependencies: Record<string, string> = {};
  mkdirSync(root, { recursive: true });
  for (const name of names) {
    const packageName = `slopq-test-${name}`;
    dependencies[packageName] = '1.0.0';
    const dir = join(root, 'node_modules', packageName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: packageName, version: '1.0.0', type: 'module' }),
    );
    symlinkSync(
      fileURLToPath(new URL(`../../packages/extensions/${name}/extensions`, import.meta.url)),
      join(dir, 'extensions'),
      'dir',
    );
  }
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({ private: true, dependencies }, null, 2)}\n`,
  );
}

export function commandEntry(output: string) {
  return `export default api => api.registerCommand('${output}', (command, ctx) => {
    command.action(() => ctx.print('${output}'));
  });`;
}

export function manifestPath(h: ReturnType<typeof home>) {
  return join(h.env.XDG_CONFIG_HOME, 'slopq/packages/package.json');
}

export function manifest(h: ReturnType<typeof home>) {
  return JSON.parse(readFileSync(manifestPath(h), 'utf8')) as {
    private?: boolean;
    dependencies?: Record<string, string>;
  };
}

export function install(h: ReturnType<typeof home>, ...specs: string[]) {
  const result = h.cli(['install', ...specs]);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

export function uninstall(h: ReturnType<typeof home>, ...names: string[]) {
  const result = h.cli(['uninstall', ...names]);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

export function cliAt(h: ReturnType<typeof home>, cwd: string, args: string[]) {
  return spawnSync(process.execPath, [bin, ...args], {
    env: h.env,
    cwd,
    encoding: 'utf8',
    timeout: 20000,
  });
}

export function fakeNpm(h: ReturnType<typeof home>, body: string) {
  const dir = join(h.env.HOME, 'fake-npm');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'npm'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  h.env.PATH = `${dir}:${h.env.PATH}`;
}

export function blockedNpm(h: ReturnType<typeof home>, pidFile: string) {
  fakeNpm(
    h,
    `sleep 30 &
printf '%s %s\\n' "$!" "$$" > ${JSON.stringify(pidFile)}
wait`,
  );
}

export function npmPids(pidFile: string) {
  const [descendant, npm] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
  return { descendant, npm };
}

export function killLater(t: TestContext, pids?: { descendant: number; npm: number }) {
  t.after(() => {
    if (!pids) return;
    for (const pid of [pids.npm, pids.descendant]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  });
}
