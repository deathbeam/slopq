import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open } from 'node:fs/promises';

export interface FileLockOptions {
  signal?: AbortSignal;
}

export type DirLockOptions = { nonblocking?: boolean; signal?: AbortSignal };

export type Lock = (fd: number, flag: '-n' | '-u') => Promise<boolean>;

async function acquire(fd: number, signal?: AbortSignal) {
  const child = spawn('flock', ['-x', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd],
    signal,
    killSignal: 'SIGKILL',
  });
  const [code, name] = await once(child, 'close');
  if (code !== 0) throw new Error(`flock failed: ${name ?? code}`);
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

async function flock(flag: '-x' | '-n' | '-u', signal: AbortSignal | undefined, ...fds: number[]) {
  signal?.throwIfAborted();
  const child = spawn('flock', [flag, '3'], {
    stdio: ['ignore', 'ignore', 'pipe', ...fds],
    signal,
    killSignal: 'SIGKILL',
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk;
  });
  let cause: Error | undefined;
  child.on('error', (error) => {
    cause = error;
  });
  // Abort emits error before the helper has dropped its inherited descriptors.
  await new Promise<void>((resolve) => child.once('close', () => resolve()));
  signal?.throwIfAborted();
  if (cause) throw new Error(`flock ${flag}: ${cause.message}`, { cause });
  if (child.exitCode === 1 && flag === '-n') return false;
  if (child.exitCode !== 0)
    throw new Error(`flock: ${stderr.trim() || child.signalCode || child.exitCode}`);
  return true;
}

export function withDirLock<T>(
  dir: string,
  check: (lock: Lock) => Promise<T>,
  options?: { nonblocking?: false; signal?: AbortSignal },
): Promise<T>;
export function withDirLock<T>(
  dir: string,
  check: (lock: Lock) => Promise<T>,
  options: DirLockOptions,
): Promise<T | undefined>;
export async function withDirLock<T>(
  dir: string,
  check: (lock: Lock) => Promise<T>,
  { nonblocking, signal }: DirLockOptions = {},
): Promise<T | undefined> {
  const gate = await open(dir, 'r');
  try {
    if (!(await flock(nonblocking ? '-n' : '-x', signal, gate.fd))) return undefined;
    // A helper surviving its parent must keep the gate for as long as it holds the probe.
    return await check((fd, flag) => flock(flag, signal, fd, gate.fd));
  } finally {
    await gate.close();
  }
}
