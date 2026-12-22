import { type Api, createProvider, type Model } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from 'slopq';

const API = 'mistral-conversations';
const BASE_URL = 'https://api.mistral.ai';
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

interface Card {
  id: string;
  name?: string;
  aliases?: string[];
  capabilities?: { completion_chat?: boolean; reasoning?: boolean; vision?: boolean };
  max_context_length?: number;
}

async function fetchCards(key: string, signal: AbortSignal): Promise<Card[]> {
  const response = await fetch(`${BASE_URL}/v1/models`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw new Error(`Mistral model list failed: HTTP ${response.status}`);
  const payload = (await response.json().catch(() => {
    throw new Error('Mistral model list returned invalid JSON');
  })) as { data: Card[] };
  if (!Array.isArray(payload?.data)) throw new Error('Mistral model list has no data array');
  return payload.data;
}

function newModels(cards: readonly Card[], known: ReadonlySet<string>): Model<Api>[] {
  const taken = new Set(known);
  const models: Model<Api>[] = [];
  for (const card of cards) {
    const { id, capabilities, max_context_length: contextWindow } = card;
    if (!id || !capabilities?.completion_chat) continue;
    const aliases = card.aliases ?? [];
    if (taken.has(id)) {
      for (const alias of aliases) taken.add(alias);
      continue;
    }
    if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) continue;
    for (const alias of [id, ...aliases]) taken.add(alias);
    const reasoning = capabilities.reasoning ?? false;
    models.push({
      id,
      name: card.name || id,
      api: API,
      provider: 'mistral',
      baseUrl: BASE_URL,
      input: capabilities.vision ? ['text', 'image'] : ['text'],
      cost: { ...zeroCost },
      reasoning,
      ...(reasoning
        ? { thinkingLevelMap: { off: 'none', low: 'low', high: 'high', max: 'max' } }
        : {}),
      contextWindow,
      maxTokens: Math.min(contextWindow, 131072),
    });
  }
  return models;
}

export default function register(api: ExtensionAPI) {
  const builtin = api.registry.getProvider('mistral');
  if (!builtin) return;
  const models = builtin.getModels();
  const known = new Set(models.map((model) => model.id));
  const provider = createProvider({
    id: builtin.id,
    name: builtin.name,
    baseUrl: builtin.baseUrl,
    headers: builtin.headers,
    auth: builtin.auth,
    models,
    filterModels: builtin.filterModels,
    filterAllModels: builtin.filterAllModels,
    api: {
      stream: (model, context, options) => builtin.stream(model, context, options),
      streamSimple: (model, context, options) => builtin.streamSimple(model, context, options),
    },
    fetchModels: async (context) => {
      const key = context.credential?.type === 'api_key' ? context.credential.key : undefined;
      if (!key) return [...(context.stored?.models ?? [])];
      return newModels(await fetchCards(key, context.signal), known);
    },
  });
  api.registerProvider({
    ...provider,
    refreshModels: async (context) =>
      provider.refreshModels?.({
        ...context,
        stored: context.stored && {
          ...context.stored,
          models: context.stored.models.filter((model) => !known.has(model.id)),
        },
      }),
  });
}
