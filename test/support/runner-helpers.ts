import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';

import { listSessions } from '../../packages/cli/src/runner.ts';
import type { SessionStatus } from '../../packages/cli/src/session.ts';
import { bin, home, until } from './home.ts';

export const gate = `--import=${new URL('./gate-fixture.ts', import.meta.url)}`;

export function session(t: TestContext, agent = 'default') {
  const h = home(t);
  const { env, ok } = h;
  const id = ok(['new', '--agent', agent, '--model', 'faux/faux-1']).trim();
  env.NODE_OPTIONS = `--import=${new URL('./runner-fixture.ts', import.meta.url)}`;
  function file(name: string) {
    return join(env.HOME, name);
  }
  async function start(...args: string[]) {
    const options = ['wait', 'result'].includes(args[0]) ? { ...env, NODE_OPTIONS: gate } : env;
    const child = promisify(execFile)(process.execPath, [bin, ...args], {
      env: options,
      cwd: env.HOME,
      timeout: 60000,
    });
    child.child.stdin?.end();
    const result = await child;
    assert.equal(result.stderr, '');
    return result.stdout.trim();
  }
  return {
    ...h,
    id,
    file,
    start,
    path: (name: string) => h.path(id, name),
    status: () => h.json(id, 'status'),
    pending: (target = id) => h.pending(target),
    idle: () => h.idle(id),
    events: (target = id) => h.events(target),
    messages: (target = id) => h.messages(target),
    send: (...args: string[]) => ok(['send', id, ...args]).trim(),
    hold: (name: string) => writeFileSync(file(name), ''),
    release: (name: string) => rmSync(file(name)),
    wait: (name: string) => until(() => existsSync(file(name))),
  };
}

export async function stateOf(id: string) {
  return (await listSessions()).find((row) => row.id === id)?.state;
}

export function running(status: SessionStatus) {
  assert.equal(status.state, 'running');
  return status;
}

export function liveBlocks(s: ReturnType<typeof session>) {
  try {
    const value = JSON.parse(readFileSync(s.path('live.json'), 'utf8')) as {
      blocks?: { id?: unknown; text?: unknown }[];
    };
    return Array.isArray(value.blocks)
      ? value.blocks.flatMap((block) =>
          typeof block?.id === 'string' && typeof block?.text === 'string'
            ? [{ id: block.id, text: block.text }]
            : [],
        )
      : [];
  } catch {
    return [];
  }
}

export function liveText(s: ReturnType<typeof session>) {
  return liveBlocks(s)
    .map((block) => block.text)
    .join('');
}

export function rejects(
  s: ReturnType<typeof session>,
  pattern: RegExp,
  id = s.id,
  commands = ['wait', 'result'],
) {
  for (const command of commands) {
    const child = s.cli([command, id]);
    assert.equal(child.status, 1, command);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, pattern);
  }
}
