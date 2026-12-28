import { join } from 'node:path';
import type { TestContext } from 'node:test';

import type { Api, Model } from '@earendil-works/pi-ai';

import { createRuntime } from '../../packages/slopq/src/extensions.ts';
import { type ListModelsOptions, listModels } from '../../packages/slopq/src/models.ts';

export type FetchHandler = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Response | Promise<Response>;

export async function listFreshModels(provider?: string, options: ListModelsOptions = {}) {
  return listModels((await createRuntime()).registry, provider, options);
}

export function mockFetch(t: TestContext, handler: FetchHandler) {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls++;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    if (init?.method && init.method !== 'GET') throw new Error(`Unexpected method: ${init.method}`);
    return handler(url, { headers, signal: init?.signal ?? undefined });
  });
  return {
    get calls() {
      return calls;
    },
  };
}

export function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function cacheFile(env: NodeJS.ProcessEnv, provider: string) {
  return join(
    env.XDG_CACHE_HOME as string,
    'slopq',
    'models',
    `${encodeURIComponent(provider)}.json`,
  );
}

export function cacheDirectory(env: NodeJS.ProcessEnv) {
  return join(env.XDG_CACHE_HOME as string, 'slopq', 'models');
}

export function cachedModel(
  provider: 'mistral' | 'inferhub',
  id: string,
  api: Api,
  baseUrl: string,
): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 1024,
  };
}

export function mistralCard(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    max_context_length: 128000,
    capabilities: { completion_chat: true },
    ...extra,
  };
}

export function inferCard(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    owned_by: 'vendor',
    modality: 'text',
    output_modality: 'text',
    input_token_limit: 128000,
    ...extra,
  };
}
