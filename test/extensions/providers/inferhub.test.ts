import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';

import { createRuntime } from '../../../packages/slopq/src/extensions.ts';
import { loadCachedModels } from '../../../packages/slopq/src/models.ts';
import { localHome } from '../../support/home.ts';
import {
  cacheDirectory,
  inferCard,
  json,
  listFreshModels,
  mockFetch,
} from '../../support/model-helpers.ts';

test('InferHub maps verified metadata, aliases, limits and reasoning with stored keys', async (t) => {
  const h = localHome(t);
  h.env.INFERHUB_API_KEY = 'env-inferhub-secret';
  const { FileCredentialStore } = await import('../../../packages/slopq/src/models.ts');
  await new FileCredentialStore().modify('inferhub', async () => ({
    type: 'api_key',
    key: 'stored-inferhub-secret',
  }));
  const provider = (await createRuntime()).registry.getProvider('inferhub');
  assert.ok(provider);
  assert.equal(typeof provider.auth.apiKey?.login, 'function');
  assert.equal(typeof provider.auth.apiKey?.resolve, 'function');

  let offline = false;
  const fetchMock = mockFetch(t, (url, init) => {
    if (offline) throw new Error(`Unexpected offline fetch: ${url}`);
    assert.equal(url, 'https://api.inferhub.dev/v1/models');
    assert.equal(init.headers.authorization, 'Bearer stored-inferhub-secret');
    assert.equal(init.headers.accept, 'application/json');
    return json({
      data: [
        inferCard('openai/gpt-5.2', {
          owned_by: 'openai',
          modality: 'text,image',
          input_token_limit: 400000,
          max_output_tokens: 128000,
          reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
          upstream_label: 'GPT 5.2',
          pricing: { min_ask_in: 2, official_in: 5, min_ask_out: 8, official_out: 10 },
        }),
        inferCard('anthropic/claude-opus-5', {
          owned_by: 'anthropic',
          modality: 'text,image',
          input_token_limit: 1000000,
          max_output_tokens: 128000,
          reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
          upstream_label: 'Claude Opus 5',
          pricing: { official_in: 5, official_out: 25 },
        }),
        inferCard('alias/claude-opus-5', {
          owned_by: 'alias',
          upstream_label: 'Alias Label',
          pricing: { min_ask_in: 1, min_ask_out: 1 },
          input_token_limit: undefined,
        }),
        inferCard('meta/llama-4', { owned_by: 'meta', max_output_tokens: undefined }),
        inferCard('vendor/short-context', {
          input_token_limit: 8000,
          max_output_tokens: undefined,
        }),
        inferCard('vendor/no-context', { input_token_limit: 0, max_output_tokens: 1000 }),
        inferCard('vendor/official-price', {
          input_token_limit: 64000,
          max_output_tokens: 8000,
          pricing: { official_in: 1.5, official_out: 2.5 },
        }),
        inferCard('vendor/image-only', { output_modality: 'image' }),
        inferCard('vendor/embedding', { output_modality: 'embedding' }),
        inferCard('combo/test', { owned_by: 'combo' }),
        { owned_by: 'missing' },
      ],
    });
  });

  const ids = await listFreshModels('inferhub', { refresh: true });
  assert.equal(fetchMock.calls, 1);
  for (const id of [
    'inferhub/openai/gpt-5.2',
    'inferhub/anthropic/claude-opus-5',
    'inferhub/alias/claude-opus-5',
    'inferhub/meta/llama-4',
    'inferhub/vendor/short-context',
    'inferhub/vendor/official-price',
  ])
    assert.ok(ids.includes(id), id);
  for (const id of [
    'inferhub/vendor/no-context',
    'inferhub/vendor/image-only',
    'inferhub/vendor/embedding',
    'inferhub/combo/test',
  ])
    assert.ok(!ids.includes(id), id);

  const { registry } = await createRuntime();
  await loadCachedModels(registry);
  const gpt = registry.getModel('inferhub', 'openai/gpt-5.2');
  assert.ok(gpt);
  assert.equal(gpt.name, 'GPT 5.2');
  assert.equal(gpt.api, 'openai-responses');
  assert.equal(gpt.provider, 'inferhub');
  assert.equal(gpt.baseUrl, 'https://api.inferhub.dev/v1');
  assert.deepEqual(gpt.input, ['text', 'image']);
  assert.deepEqual(gpt.cost, { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(gpt.thinkingLevelMap, {
    off: 'none',
    minimal: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: null,
  });
  assert.deepEqual(getSupportedThinkingLevels(gpt), ['off', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(gpt.contextWindow, 400000);
  assert.equal(gpt.maxTokens, 128000);
  assert.equal((gpt.compat as Record<string, unknown> | undefined)?.supportsReasoningEffort, true);

  const claude = registry.getModel('inferhub', 'anthropic/claude-opus-5');
  assert.ok(claude);
  assert.equal(claude.api, 'anthropic-messages');
  assert.equal(claude.baseUrl, 'https://api.inferhub.dev');
  assert.deepEqual(claude.cost, { input: 5, output: 25, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(getSupportedThinkingLevels(claude), [
    'off',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]);
  const alias = registry.getModel('inferhub', 'alias/claude-opus-5');
  assert.ok(alias);
  assert.equal(alias.name, 'Claude Opus 5');
  assert.equal(alias.api, 'anthropic-messages');
  assert.equal(alias.baseUrl, 'https://api.inferhub.dev');
  assert.deepEqual(alias.input, ['text', 'image']);
  assert.deepEqual(alias.cost, claude.cost);
  assert.deepEqual(alias.thinkingLevelMap, claude.thinkingLevelMap);
  assert.equal(alias.contextWindow, 1000000);
  assert.equal(alias.maxTokens, 128000);

  const llama = registry.getModel('inferhub', 'meta/llama-4');
  assert.ok(llama);
  assert.equal(llama.api, 'openai-completions');
  assert.equal(llama.baseUrl, 'https://api.inferhub.dev/v1');
  assert.deepEqual(llama.input, ['text']);
  assert.deepEqual(llama.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(llama.thinkingLevelMap, {
    off: 'none',
    minimal: 'minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: null,
    max: null,
  });
  assert.deepEqual(getSupportedThinkingLevels(llama), ['off', 'minimal', 'low', 'medium', 'high']);
  assert.equal(llama.contextWindow, 128000);
  assert.equal(llama.maxTokens, 16384);
  const short = registry.getModel('inferhub', 'vendor/short-context');
  assert.ok(short);
  assert.equal(short.contextWindow, 8000);
  assert.equal(short.maxTokens, 8000);
  assert.deepEqual(short.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const official = registry.getModel('inferhub', 'vendor/official-price');
  assert.ok(official);
  assert.deepEqual(official.cost, { input: 1.5, output: 2.5, cacheRead: 0, cacheWrite: 0 });

  for (const name of readdirSync(cacheDirectory(h.env))) {
    assert.doesNotMatch(
      readFileSync(join(cacheDirectory(h.env), name), 'utf8'),
      /stored-inferhub-secret|env-inferhub-secret/,
    );
  }
  delete h.env.INFERHUB_API_KEY;
  offline = true;
  assert.ok((await listFreshModels('inferhub')).includes('inferhub/openai/gpt-5.2'));
  assert.equal(fetchMock.calls, 1);
});
