import {
  type Api,
  createProvider,
  envApiKeyAuth,
  type Model,
  type ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import {
  anthropicMessagesApi,
  openAICompletionsApi,
  openAIResponsesApi,
} from '@earendil-works/pi-ai/compat';
import { THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import type { ExtensionAPI } from '@slopq/cli';

const BASE_URL = 'https://api.inferhub.dev/v1';
const ANTHROPIC_BASE_URL = 'https://api.inferhub.dev';

const openAICompat = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: false,
  maxTokensField: 'max_tokens',
  supportsReasoningEffort: true,
} as const;

interface Entry {
  id: string;
  owned_by?: string;
  upstream_label?: string;
  modality?: string;
  output_modality?: string;
  input_token_limit?: number;
  max_output_tokens?: number;
  reasoning_levels?: string[];
  pricing?: {
    min_ask_in?: number;
    min_ask_out?: number;
    official_in?: number;
    official_out?: number;
  };
}

async function fetchEntries(key: string, signal: AbortSignal): Promise<Entry[]> {
  const response = await fetch(`${BASE_URL}/models`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw new Error(`InferHub model list failed: HTTP ${response.status}`);
  const payload = (await response.json().catch(() => {
    throw new Error('InferHub model list returned invalid JSON');
  })) as { data: Entry[] };
  if (!Array.isArray(payload?.data)) throw new Error('InferHub model list has no data array');
  return payload.data;
}

function normalizeModelId(id: string) {
  return (id.split('/').pop() ?? id).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function smallest(entries: readonly Entry[], pick: (entry: Entry) => number | undefined, min = 0) {
  const numbers = entries
    .map(pick)
    .filter((n): n is number => n !== undefined && Number.isFinite(n) && n >= min);
  return numbers.length ? Math.min(...numbers) : undefined;
}

function thinkingMap(entries: readonly Entry[]): ThinkingLevelMap {
  const advertised = entries
    .map((entry) => entry.reasoning_levels ?? [])
    .reduce((common, levels) => common.filter((level) => levels.includes(level)));
  const map: ThinkingLevelMap = { off: 'none' };
  for (const level of THINKING_LEVELS) {
    const supported =
      advertised.length > 0 ? advertised.includes(level) : level !== 'xhigh' && level !== 'max';
    map[level] = supported ? level : null;
  }
  return map;
}

function mapModels(entries: readonly Entry[]): Model<Api>[] {
  const byName = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (!entry.id || entry.owned_by === 'alias') continue;
    const key = normalizeModelId(entry.id);
    const group = byName.get(key) ?? [];
    group.push(entry);
    byName.set(key, group);
  }
  const models: Model<Api>[] = [];
  const taken = new Set<string>();
  for (const entry of entries) {
    const { id, output_modality } = entry;
    if (!id || taken.has(id) || id.startsWith('combo/')) continue;
    if (output_modality && output_modality !== 'text') continue;
    const group = entry.owned_by === 'alias' ? byName.get(normalizeModelId(id)) : undefined;
    const sources = group ?? [entry];
    const contextWindow = smallest(sources, (source) => source.input_token_limit, 1);
    if (contextWindow === undefined) continue;
    const maxTokens =
      smallest(sources, (source) => source.max_output_tokens, 1) ?? Math.min(contextWindow, 16384);
    const label = sources.find((source) => source.upstream_label)?.upstream_label;
    const bare = (id.split('/').at(-1) ?? '').toLowerCase();
    const api: Api = bare.startsWith('claude')
      ? 'anthropic-messages'
      : /^gpt-\d/.test(bare)
        ? 'openai-responses'
        : 'openai-completions';
    const baseUrl = api === 'anthropic-messages' ? ANTHROPIC_BASE_URL : BASE_URL;
    taken.add(id);
    models.push({
      id,
      name: label ?? id,
      api,
      provider: 'inferhub',
      baseUrl,
      input: sources.every((source) => source.modality?.includes('image'))
        ? ['text', 'image']
        : ['text'],
      cost: {
        // 0 means unknown, not free.
        input: smallest(sources, ({ pricing }) => pricing?.min_ask_in ?? pricing?.official_in) ?? 0,
        output:
          smallest(sources, ({ pricing }) => pricing?.min_ask_out ?? pricing?.official_out) ?? 0,
        cacheRead: 0,
        cacheWrite: 0,
      },
      reasoning: true,
      thinkingLevelMap: thinkingMap(sources),
      contextWindow,
      maxTokens,
      compat: { ...openAICompat } as Model<Api>['compat'],
    });
  }
  return models;
}

export default function register(api: ExtensionAPI) {
  api.registerProvider(
    createProvider({
      id: 'inferhub',
      name: 'InferHub',
      baseUrl: BASE_URL,
      auth: { apiKey: envApiKeyAuth('InferHub API key', ['INFERHUB_API_KEY']) },
      models: [],
      api: {
        'anthropic-messages': anthropicMessagesApi(),
        'openai-completions': openAICompletionsApi(),
        'openai-responses': openAIResponsesApi(),
      },
      fetchModels: async (context) => {
        const key = context.credential?.type === 'api_key' ? context.credential.key : undefined;
        if (!key) return [...(context.stored?.models ?? [])];
        return mapModels(await fetchEntries(key, context.signal));
      },
    }),
  );
}
