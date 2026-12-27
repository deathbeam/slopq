import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  type AnyModel,
  type AuthOperationOptions,
  createModels,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Models,
  type ModelsStore,
  type ModelsStoreEntry,
} from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';

import { cacheDir, isMissing, stateDir } from './config.ts';
import { withFileLock } from './lock.ts';

export const builtins = { providers: builtinProviders };

export type ListModelsOptions = { refresh?: boolean; signal?: AbortSignal };

export interface ProviderStatus {
  provider: string;
  type?: 'api_key' | 'oauth';
  source?: string;
}

function modelsDir() {
  return join(cacheDir(), 'models');
}

function cachePath(providerId: string) {
  return join(modelsDir(), `${encodeURIComponent(providerId)}.json`);
}

export class FileModelsStore implements ModelsStore {
  async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
    try {
      return JSON.parse(await readFile(cachePath(providerId), 'utf8'));
    } catch {
      return undefined;
    }
  }

  async write(providerId: string, entry: ModelsStoreEntry) {
    const path = cachePath(providerId);
    const tmp = `${path}.${randomUUID()}.tmp`;
    await mkdir(modelsDir(), { recursive: true, mode: 0o700 });
    try {
      await writeFile(tmp, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
      await rename(tmp, path);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  async delete(providerId: string) {
    await rm(cachePath(providerId), { force: true });
  }
}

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
    throw new Error('Invalid credential store: expected an object');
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

export async function loadCachedModels(models: Models, signal?: AbortSignal) {
  await models.refresh({ allowNetwork: false, signal }).catch(() => {});
  signal?.throwIfAborted();
}

export function createRegistry() {
  const models = createModels({
    credentials: new FileCredentialStore(),
    modelsStore: new FileModelsStore(),
  });
  // Pi aborts a provider's refresh when another starts, so take turns.
  const refresh = models.refresh.bind(models);
  let last: Promise<unknown> = Promise.resolve();
  models.refresh = (options) => {
    const next = last.then(() => refresh(options));
    last = next.catch(() => {});
    return next;
  };
  // Hooks can read a provider directly, and refresh can replace its catalog methods.
  const setProvider = models.setProvider.bind(models);
  models.setProvider = (provider) => {
    const { id } = provider;
    function checked<A extends unknown[], M extends AnyModel>(
      name: 'getModels' | 'getAllModels' | 'filterModels' | 'filterAllModels',
    ) {
      return (...args: A) => {
        const read = provider[name] as (...args: A) => readonly M[];
        const catalog = read.apply(provider, args);
        for (const model of catalog) {
          if (model.provider !== id)
            throw new Error(`Provider mismatch for ${id}/${model.id}: ${model.provider}`);
        }
        return catalog;
      };
    }
    setProvider({
      id,
      name: provider.name,
      auth: provider.auth,
      get baseUrl() {
        return provider.baseUrl;
      },
      get headers() {
        return provider.headers;
      },
      get refreshModelsAuth() {
        return provider.refreshModelsAuth;
      },
      get chatApis() {
        return provider.chatApis;
      },
      get imageApis() {
        return provider.imageApis;
      },
      get classifierApis() {
        return provider.classifierApis;
      },
      getDefaultModelId: provider.getDefaultModelId?.bind(provider),
      getModels: checked('getModels'),
      getAllModels: provider.getAllModels && checked('getAllModels'),
      filterModels: provider.filterModels && checked('filterModels'),
      filterAllModels: provider.filterAllModels && checked('filterAllModels'),
      stream: provider.stream.bind(provider),
      streamSimple: provider.streamSimple.bind(provider),
      refreshModels: provider.refreshModels?.bind(provider),
      fetchDeferred: provider.fetchDeferred?.bind(provider),
      cancelDeferred: provider.cancelDeferred?.bind(provider),
      generateImages: provider.generateImages?.bind(provider),
      classify: provider.classify?.bind(provider),
    });
  };
  // Pi turns catalog errors into empty lists, so a failed hook lookup would keep the original model.
  function providers(id?: string) {
    if (id === undefined) return models.getProviders();
    const provider = models.getProvider(id);
    return provider ? [provider] : [];
  }
  models.getModels = (id) => providers(id).flatMap((p) => p.getModels());
  models.getAllModels = (id) => providers(id).flatMap((p) => p.getAllModels?.() ?? p.getModels());
  // Request hooks can edit the selected model without changing the next run.
  const getModel = models.getModel.bind(models);
  models.getModel = (provider, id) => structuredClone(getModel(provider, id));
  for (const provider of builtins.providers()) models.setProvider(provider);
  return models;
}

export async function listProviders(
  registry: Models,
  { signal }: { signal?: AbortSignal } = {},
): Promise<ProviderStatus[]> {
  const ids = registry
    .getProviders()
    .map((provider) => provider.id)
    .sort();
  const result: ProviderStatus[] = [];
  for (const provider of ids) {
    const auth = await registry.checkAuth(provider, { signal });
    result.push(auth ? { provider, type: auth.type, source: auth.source } : { provider });
  }
  return result;
}

export async function listModels(
  registry: Models,
  provider?: string,
  { refresh, signal }: ListModelsOptions = {},
): Promise<string[]> {
  signal?.throwIfAborted();
  if (provider !== undefined && !registry.getProvider(provider))
    throw new Error(`Unknown provider: ${provider}`);
  if (refresh === true) {
    if (provider !== undefined && !(await registry.checkAuth(provider, { signal })))
      throw new Error(`No credentials configured for ${provider}; cannot refresh models`);
    // Pi skips the network for providers without credentials.
    const { errors } = await registry.refresh({
      allowNetwork: true,
      force: true,
      providers: provider === undefined ? undefined : [provider],
      signal,
    });
    signal?.throwIfAborted();
    for (const error of errors.values()) throw error;
  } else {
    await loadCachedModels(registry, signal);
  }
  return registry
    .getModels(provider)
    .map((model) => `${model.provider}/${model.id}`)
    .sort();
}
