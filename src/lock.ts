import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { open } from 'node:fs/promises';

export interface FileLockOptions {
  signal?: AbortSignal;
}

export type Lock = (fd: number, flag: '-n' | '-u') => boolean;

async function acquire(fd: number, signal?: AbortSignal) {
  const child = spawn('flock', ['-x', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd],
    signal,
    killSignal: 'SIGKILL',
  });
  const [code, name] = await once(child, 'close');
  if (code !== 0) throw new Error(`flock failed: ${name ?? code}`);
}

function flock(flag: '-x' | '-n' | '-u', ...fds: number[]) {
  const child = spawnSync('flock', [flag, '3'], { stdio: ['ignore', 'ignore', 'pipe', ...fds] });
  if (child.error) throw new Error(`flock ${flag}: ${child.error.message}`, { cause: child.error });
  if (child.status === 1 && flag === '-n') return false;
  if (child.status !== 0)
    throw new Error(`flock: ${child.stderr.toString().trim() || child.signal || child.status}`);
  return true;
}

export async function withFileLock<T>(
  path: string,
  fn: () => T | Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const { signal } = options;
  signal?.throwIfAborted();
  const file = await open(path, 'a', 0o600);
  try {
    signal?.throwIfAborted();
    await acquire(file.fd, signal);
    signal?.throwIfAborted();
    return await fn();
  } finally {
    await file.close();
  }
}

type DirLockOptions = { nonblocking?: boolean };

// Keep this synchronous: a probe must never look like a runner to a sender.
export function withDirLock<T>(dir: string, check: (lock: Lock) => T): T;
export function withDirLock<T>(
  dir: string,
  check: (lock: Lock) => T,
  options: DirLockOptions,
): T | undefined;
export function withDirLock<T>(
  dir: string,
  check: (lock: Lock) => T,
  options: DirLockOptions = {},
): T | undefined {
  const gate = openSync(dir, 'r');
  try {
    if (!flock(options.nonblocking ? '-n' : '-x', gate)) return undefined;
    // A helper surviving its parent must keep the gate for as long as it holds the probe.
    return check((fd, flag) => flock(flag, fd, gate));
  } finally {
    closeSync(gate);
  }
}
