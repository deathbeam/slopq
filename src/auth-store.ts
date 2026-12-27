import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from '@earendil-works/pi-ai';

import { isMissing, stateDir } from './config.ts';
import { withFileLock } from './lock.ts';

function authPath() {
  return join(stateDir(), 'auth.json');
}

async function readStore(options?: AuthOperationOptions) {
  const path = authPath();
  let text: string;
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error('Invalid credential store: not a regular file');
    if (info.mode & 0o077) throw new Error('Invalid credential store: permissions must be 0600');
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (!isMissing(error)) throw error;
    text = '{}';
  }
  options?.signal?.throwIfAborted();
  let data: Record<string, Credential>;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Invalid credential store: malformed JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error('Invalid credential store');
  return new Map(Object.entries(data));
}

async function writeStore(store: Map<string, Credential>) {
  const path = authPath();
  const tmp = join(stateDir(), `.auth.json.${randomUUID()}.tmp`);
  const data = `${JSON.stringify(Object.fromEntries(store), null, 2)}\n`;
  await writeFile(tmp, data, { flag: 'wx', mode: 0o600, flush: true });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

export class FileCredentialStore implements CredentialStore {
  async read(providerId: string, options?: AuthOperationOptions) {
    return (await readStore(options)).get(providerId);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    const store = await readStore(options);
    return Array.from(store, ([providerId, { type }]) => ({ providerId, type }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ) {
    await mkdir(stateDir(), { recursive: true, mode: 0o700 });
    return withFileLock(
      `${authPath()}.lock`,
      async () => {
        const store = await readStore(options);
        const current = store.get(providerId);
        const next = await fn(current);
        if (next === undefined) return current;
        if (
          next.type === 'api_key' &&
          next.key !== undefined &&
          (typeof next.key !== 'string' || next.key.trim() === '')
        )
          throw new Error('API key must not be empty or whitespace-only');
        if (
          next.type === 'oauth' &&
          (typeof next.access !== 'string' ||
            typeof next.refresh !== 'string' ||
            !Number.isFinite(next.expires))
        )
          throw new Error('Invalid OAuth credential');
        store.set(providerId, next);
        await writeStore(store);
        return next;
      },
      options,
    );
  }

  async delete(providerId: string, options?: AuthOperationOptions) {
    await mkdir(stateDir(), { recursive: true, mode: 0o700 });
    await withFileLock(
      `${authPath()}.lock`,
      async () => {
        const store = await readStore(options);
        if (store.delete(providerId)) await writeStore(store);
      },
      options,
    );
  }
}
