import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEvent, SessionMessage, SessionMeta, SessionStatus } from '../src/session.ts';

interface SessionFiles {
  meta: SessionMeta;
  status: SessionStatus;
}

interface Logs {
  events: SessionEvent;
  messages: SessionMessage;
}

export const bin = fileURLToPath(new URL('../bin/slopq.ts', import.meta.url));

export function withEnv(t: TestContext, env: NodeJS.ProcessEnv) {
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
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
  writeFileSync(join(root, 'AGENTS.md'), content);
}

export function scriptSync(command: string, env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync('script', ['-qec', command, '/dev/null'], {
    env,
    ...(cwd === undefined ? {} : { cwd }),
    encoding: 'utf8',
    timeout: 10000,
  });
}

export async function until(check: () => boolean | number, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail(`Timed out: ${check}`);
    await sleep(15);
  }
}

export function home(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'slopq-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv & { HOME: string; XDG_CONFIG_HOME: string; XDG_STATE_HOME: string } =
    {
      PATH: process.env.PATH,
      HOME: root,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_STATE_HOME: join(root, 'state'),
    };
  const agentDir = join(root, '.agents', 'agents');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(env.XDG_CONFIG_HOME, 'slopq'), { recursive: true });

  function cli(args: readonly string[], input = '') {
    const child = spawnSync(process.execPath, [bin, ...args], {
      env,
      cwd: root,
      input,
      encoding: 'utf8',
      timeout: 10000,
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

  function fake(responses?: readonly AssistantMessage[]) {
    env.NODE_OPTIONS = `--import=${new URL('./faux.ts', import.meta.url)}`;
    if (responses) env.FAUX_RESPONSES = JSON.stringify(responses);
    else delete env.FAUX_RESPONSES;
  }

  const path = (id: string, name = '') => join(env.XDG_STATE_HOME, 'slopq/sessions', id, name);
  const json = <K extends keyof SessionFiles>(id: string, name: K): SessionFiles[K] =>
    JSON.parse(readFileSync(path(id, `${name}.json`), 'utf8'));
  const log = <K extends keyof Logs>(id: string, name: K): Logs[K][] =>
    readFileSync(path(id, `${name}.jsonl`), 'utf8')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  const pending = (id: string) => readdirSync(path(id, 'inbox')).sort();
  const unlocked = (id: string) =>
    spawnSync('flock', ['-n', path(id), 'flock', '-n', path(id, 'lock'), 'true'], {
      timeout: 2000,
    }).status === 0;
  const idle = (id: string) =>
    until(() => !pending(id).length && json(id, 'status').state === 'idle' && unlocked(id));

  return {
    env,
    agentDir,
    cli,
    ok,
    fake,
    path,
    json,
    pending,
    unlocked,
    idle,
    events: (id: string) => log(id, 'events'),
    messages: (id: string) => log(id, 'messages'),
  };
}
