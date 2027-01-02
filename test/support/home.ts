import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import type { AssistantMessage } from '@earendil-works/pi-ai';

import { readMarkdown } from '../../packages/cli/src/agents.ts';
import { loadRuntime } from '../../packages/cli/src/extensions.ts';
import { createEventWriter } from '../../packages/cli/src/log.ts';
import {
  type SessionEvent,
  type SessionMessage,
  type SessionMeta,
  type SessionStatus,
  writeJsonAtomic,
} from '../../packages/cli/src/session.ts';

interface SessionFiles {
  meta: SessionMeta;
  status: SessionStatus;
}

interface Logs {
  events: SessionEvent;
  messages: SessionMessage;
}

export const noFetch = `globalThis.fetch = async (url) => { throw new Error('unexpected fetch ' + String(url)); };`;
export const bin = fileURLToPath(new URL('../../packages/cli/bin/slopq.ts', import.meta.url));
const workspacePackages = fileURLToPath(new URL('../../packages/extensions/', import.meta.url));
const guidance = 'Project-specific instructions and guidelines:';
export const agentsGuidance = 'Agents the worker tool can start:';
export const skillsGuidance = 'Skills to read when a task matches their description:';

const exec = promisify(execFile);

function skillsSection(skills: { id: string; description: string; path: string }[]) {
  return [
    skillsGuidance,
    '',
    '<available_skills>',
    ...skills.flatMap(({ id, description, path }) => [
      '<skill>',
      `<name>${id}</name>`,
      `<description>${description}</description>`,
      `<location>${path}</location>`,
      '</skill>',
    ]),
    '</available_skills>',
  ].join('\n');
}

function instructionsSection(blocks: [path: string, content: string][]) {
  return [
    guidance,
    blocks
      .map(([path, content]) => `<instructions source="${path}">\n${content}\n</instructions>`)
      .join('\n\n'),
  ].join('\n\n');
}

function holdPathLock(t: TestContext, path: string, flags: 'a' | 'r') {
  const fd = openSync(path, flags, 0o600);
  function flock(flag: '-x' | '-u') {
    const child = spawnSync('flock', [flag, '3'], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe', fd],
    });
    assert.equal(child.status, 0, child.stderr);
  }
  flock('-x');
  let held = true;
  function release() {
    if (!held) return;
    held = false;
    try {
      flock('-u');
    } finally {
      closeSync(fd);
    }
  }
  t.after(release);
  return release;
}

export async function runChild(env: NodeJS.ProcessEnv, script: string, cwd = env.HOME) {
  const child = exec(process.execPath, ['--input-type=module', '-e', script], {
    env,
    cwd,
    timeout: 20000,
    killSignal: 'SIGKILL',
  });
  child.child.stdin?.end();
  return (await child).stdout;
}

export function backgroundCli(t: TestContext, env: NodeJS.ProcessEnv, args: readonly string[]) {
  const child = spawn(process.execPath, [bin, ...args], {
    env,
    cwd: env.HOME,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, 'close', { signal: AbortSignal.timeout(15000) });
  return {
    child,
    closed,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

export function barrierScript(index: number, count: number, dir: string) {
  return `
    mkdirSync(${JSON.stringify(dir)}, { recursive: true });
    writeFileSync(${JSON.stringify(dir)} + '/' + ${index}, '');
    const barrierDeadline = Date.now() + 30000;
    while (!Array.from({ length: ${count} }, (_, i) => existsSync(${JSON.stringify(dir)} + '/' + i)).every(Boolean)) {
      if (Date.now() >= barrierDeadline) throw new Error('barrier timeout waiting for ${count} workers');
      await sleep(10);
    }
  `;
}

export function wrapFlock(h: ReturnType<typeof home>, name: string, probe: string) {
  const dir = join(h.env.HOME, `${name}-bin`);
  mkdirSync(dir);
  const real = execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'flock'), `#!/bin/sh\n${probe}\nexec ${JSON.stringify(real)} "$@"\n`, {
    mode: 0o755,
  });
  h.env.PATH = `${dir}:${h.env.PATH}`;
}

export function holdRunnerLock(t: TestContext, path: string) {
  return holdPathLock(t, path, 'a');
}

export function holdDirLock(t: TestContext, dir: string) {
  return holdPathLock(t, dir, 'r');
}

export function withEnv(t: TestContext, env: NodeJS.ProcessEnv) {
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
}

export function gitProject(root: string) {
  const project = join(root, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested);
  return { project, nested };
}

export function writeSkill(root: string, id: string, source: string) {
  const dir = join(root, '.agents', 'skills', id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  writeFileSync(path, source);
  return path;
}

export function skillAt(root: string, folder: string, id: string, description = id) {
  const dir = join(root, '.agents', 'skills', folder);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  writeFileSync(path, `---\nname: ${id}\ndescription: ${description}\n---\nSECRET`);
  return path;
}

export function writeAgent(root: string, id: string, source: string) {
  const dir = join(root, '.agents', 'agents');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.md`);
  writeFileSync(path, source);
  return path;
}

export function writeAgents(root: string, content: string) {
  mkdirSync(root, { recursive: true });
  const file = join(root, 'AGENTS.md');
  writeFileSync(file, content);
  return file;
}

export function reverseReadDir(t: TestContext) {
  const readDir = fs.readdirSync;
  function name(entry: unknown) {
    return typeof entry === 'string' ? entry : (entry as fs.Dirent).name;
  }
  t.mock.method(fs, 'readdirSync', ((...args: unknown[]) => {
    const entries = Reflect.apply(readDir, fs, args) as unknown[];
    return entries.sort((a, b) => (name(a) < name(b) ? 1 : name(a) > name(b) ? -1 : 0));
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

export function firstText(message: SessionMessage | undefined) {
  assert.ok(message);
  const [block] = message.content;
  assert.ok(block && typeof block !== 'string' && block.type === 'text');
  return block.text;
}

export function shippedSkill(env: { XDG_CONFIG_HOME: string }) {
  const path = join(
    env.XDG_CONFIG_HOME,
    'slopq/packages/node_modules/@slopq/skills/skills/slopq/SKILL.md',
  );
  const { frontmatter } = readMarkdown(path);
  return { id: 'slopq', description: String(frontmatter?.description).trim(), path };
}

export function scriptSync(command: string, env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync('script', ['-qec', command, '/dev/null'], {
    env,
    ...(cwd === undefined ? {} : { cwd }),
    encoding: 'utf8',
    timeout: 30000,
  });
}

export async function until(check: () => boolean | number) {
  const deadline = Date.now() + 30000;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail(`Timed out: ${check}`);
    await sleep(15);
  }
}

export function happens(check: () => boolean | number) {
  return until(check).then(
    () => true,
    () => false,
  );
}

export async function raceTimeout<T, U>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => U,
): Promise<T | U> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      sleep(ms, undefined, { signal: controller.signal }).then(onTimeout),
    ]);
  } finally {
    controller.abort();
  }
}

export function freshRuntime() {
  return loadRuntime();
}

export function home(t: TestContext, options: { packages?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'slopq-'));
  // A detached runner can still be writing in a session directory; let Node retry ENOTEMPTY.
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const env: NodeJS.ProcessEnv & {
    HOME: string;
    XDG_CONFIG_HOME: string;
    XDG_STATE_HOME: string;
    XDG_CACHE_HOME: string;
  } = {
    PATH: process.env.PATH,
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CACHE_HOME: join(root, 'cache'),
  };
  const agentDir = join(root, '.agents', 'agents');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(env.XDG_CONFIG_HOME, 'slopq'), { recursive: true });
  if (options.packages !== false) {
    const packageRoot = join(env.XDG_CONFIG_HOME, 'slopq', 'packages');
    const modules = join(packageRoot, 'node_modules');
    const dependencies: Record<string, string> = {};
    mkdirSync(packageRoot, { recursive: true });
    for (const entry of readdirSync(workspacePackages, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = JSON.parse(
        readFileSync(join(workspacePackages, entry.name, 'package.json'), 'utf8'),
      ) as { name: string; version: string };
      dependencies[manifest.name] = manifest.version;
      const link = join(modules, ...manifest.name.split('/'));
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(join(workspacePackages, entry.name), link, 'dir');
    }
    writeFileSync(
      join(packageRoot, 'package.json'),
      `${JSON.stringify({ private: true, dependencies }, null, 2)}\n`,
    );
  }

  function settings(value: unknown) {
    writeFileSync(join(env.XDG_CONFIG_HOME, 'slopq/settings.json'), JSON.stringify(value));
  }

  function extension(name: string, source: string) {
    const dot = name.lastIndexOf('.');
    const extension = dot < 0 ? name : name.slice(0, dot);
    const packageName = `slopq-test-${extension}`;
    const packageDir = join(root, 'test-packages', packageName);
    const extensionsDir = join(packageDir, 'extensions');
    rmSync(extensionsDir, { recursive: true, force: true });
    mkdirSync(extensionsDir, { recursive: true });
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({ name: packageName, version: '1.0.0', type: 'module' }),
    );
    const file = join(extensionsDir, name);
    writeFileSync(file, source);
    const packageRoot = join(env.XDG_CONFIG_HOME, 'slopq', 'packages');
    const manifestPath = join(packageRoot, 'package.json');
    const manifest = existsSync(manifestPath)
      ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          private?: boolean;
          dependencies?: Record<string, string>;
        })
      : { private: true };
    manifest.dependencies = { ...manifest.dependencies, [packageName]: '1.0.0' };
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const link = join(packageRoot, 'node_modules', packageName);
    if (!existsSync(link)) {
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(packageDir, link, 'dir');
    }
    return join(link, 'extensions', name);
  }

  function cli(args: readonly string[], input = '') {
    const child = spawnSync(process.execPath, [bin, ...args], {
      env,
      cwd: root,
      input,
      encoding: 'utf8',
      timeout: 30000,
    });
    if (child.error) throw child.error;
    return child;
  }

  function ok(args: readonly string[], input?: string) {
    const child = cli(args, input);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    return child.stdout;
  }

  function fail(args: readonly string[], input?: string) {
    const child = cli(args, input);
    assert.equal(child.status, 1, args.join(' '));
    assert.equal(child.stdout, '', args.join(' '));
    return child.stderr;
  }

  function preload(source: string) {
    const file = join(root, 'preload.mjs');
    writeFileSync(file, source);
    env.NODE_OPTIONS = `--import=${pathToFileURL(file).href} ${env.NODE_OPTIONS ?? ''}`.trim();
  }

  function fake(responses?: readonly AssistantMessage[]) {
    env.NODE_OPTIONS = `--import=${new URL('./faux.ts', import.meta.url)}`;
    if (responses) env.FAUX_RESPONSES = JSON.stringify(responses);
    else delete env.FAUX_RESPONSES;
  }

  function path(id: string, name = '') {
    return join(env.XDG_STATE_HOME, 'slopq/sessions', id, name);
  }
  function json<K extends keyof SessionFiles>(id: string, name: K): SessionFiles[K] {
    return JSON.parse(readFileSync(path(id, `${name}.json`), 'utf8'));
  }
  function log<K extends keyof Logs>(id: string, name: K): Logs[K][] {
    return readFileSync(path(id, `${name}.jsonl`), 'utf8')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  }
  function pending(id: string) {
    return readdirSync(path(id, 'inbox')).sort();
  }
  async function markUsed(id: string) {
    (await createEventWriter(path(id)))({ type: 'text_start', id: 'used:0' });
  }
  function setParent(id: string, parentId: string) {
    writeJsonAtomic(path(id), 'meta.json', { ...json(id, 'meta'), parentId });
    const workers = path(parentId, 'workers');
    mkdirSync(workers, { recursive: true, mode: 0o700 });
    symlinkSync(`../../${id}`, join(workers, id));
  }
  function unlocked(id: string) {
    return (
      spawnSync('flock', ['-n', path(id), 'flock', '-n', path(id, 'lock'), 'true'], {
        timeout: 30000,
      }).status === 0
    );
  }
  function idle(id: string) {
    return until(() => !pending(id).length && json(id, 'status').state === 'idle' && unlocked(id));
  }

  return {
    env,
    agentDir,
    extension,
    settings,
    cli,
    fail,
    ok,
    fake,
    preload,
    path,
    json,
    pending,
    markUsed,
    setParent,
    unlocked,
    idle,
    events: (id: string) => log(id, 'events'),
    messages: (id: string) => log(id, 'messages'),
  };
}

export function createdSession(h: ReturnType<typeof home>, known: Set<string>) {
  const created = readdirSync(h.path('')).find((id) => !id.startsWith('.') && !known.has(id));
  if (!created) return '';
  known.add(created);
  return created;
}

export function localHome(t: TestContext, options: { packages?: boolean } = {}) {
  const h = home(t, options);
  withEnv(t, h.env);
  return h;
}

export function withEnvironment(prompt: string, cwd: string) {
  const now = new Date();
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const environment = `<environment>\ncwd: ${cwd}\nos: ${process.platform} (${process.arch})\ndate: ${year}-${month}-${day}\n</environment>`;
  return [prompt, environment].filter(Boolean).join('\n\n');
}

export function expectedPrompt(
  prompt: string,
  cwd: string,
  sections: {
    instructions?: [path: string, content: string][];
    skills?: { id: string; description: string; path: string }[];
  },
) {
  return [
    withEnvironment(prompt, cwd),
    sections.instructions?.length ? instructionsSection(sections.instructions) : '',
    sections.skills?.length ? skillsSection(sections.skills) : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
