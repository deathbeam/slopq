import { randomBytes, randomUUID } from 'node:crypto';
import { arch, platform, release } from 'node:os';

import { type Api, createProvider, type Model, type StreamOptions } from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import { mistralConversationsApi } from '@earendil-works/pi-ai/compat';
import { type ExtensionAPI, sessionData } from '@slopq/cli';

const API = 'mistral-conversations';
const BASE_URL = 'https://api.mistral.ai';
const CLI_NAME = 'vibe_rs';
const CLI_VERSION = '3.2.4';
const CALL_SOURCE = 'vibe_code';
const CALL_TYPE = 'main_call';
const HOST_KIND = 'local';
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

interface Card {
  id: string;
  name?: string;
  aliases?: string[];
  capabilities?: { completion_chat?: boolean; reasoning?: boolean; vision?: boolean };
  max_context_length?: number;
}

function newSessionId(): string {
  const head = randomBytes(10).toString('hex');
  const tail = randomBytes(6).toString('hex');
  return `${head.slice(0, 8)}-${head.slice(8, 12)}-${head.slice(12, 16)}-${head.slice(16, 20)}-${tail}`;
}

function requestMetadata(sessionId: string): Record<string, string> {
  return {
    os: platform(),
    arch: arch(),
    os_version: release(),
    version: CLI_VERSION,
    session_id: sessionId,
    message_id: randomUUID(),
    agent_entrypoint: 'cli',
    agent_version: CLI_VERSION,
    client_name: CLI_NAME,
    client_version: CLI_VERSION,
    terminal_emulator: process.env.TERM_PROGRAM?.toLowerCase() || 'unknown',
    call_type: CALL_TYPE,
    call_source: CALL_SOURCE,
    host_kind: HOST_KIND,
  };
}

function vibeHeaders(
  headers: Record<string, string | null> | undefined,
  session: string,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (value === null || (lower !== 'user-agent' && lower !== 'x-affinity')) out[name] = value;
  }
  out['User-Agent'] = `mistral-client-python/Mistral-Vibe/${CLI_VERSION}`;
  out['x-affinity'] = session;
  return out;
}

function vibeOptions(options: StreamOptions | undefined, session: string) {
  return {
    headers: vibeHeaders(options?.headers, session),
    onPayload: async (payload: unknown, model: Model<Api>) => {
      const next = await options?.onPayload?.(payload, model);
      const value = next !== undefined ? next : payload;
      return isRecord(value) ? { ...value, metadata: requestMetadata(session) } : value;
    },
  };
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
    const reasoning = capabilities.reasoning === true;
    models.push({
      id,
      name: card.name || id,
      api: API,
      provider: 'mistral',
      baseUrl: BASE_URL,
      input: capabilities.vision === true ? ['text', 'image'] : ['text'],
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
  const transport = mistralConversationsApi();
  function affinity(options: StreamOptions | undefined) {
    const data = sessionData(options?.sessionId);
    const existing = data.get<string>('mistral');
    if (existing !== undefined) return existing;
    const created = newSessionId();
    data.set('mistral', created);
    return created;
  }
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
      stream: (model, context, options) => {
        const session = affinity(options);
        return transport.stream(model, context, { ...options, ...vibeOptions(options, session) });
      },
      streamSimple: (model, context, options) => {
        const session = affinity(options);
        return transport.streamSimple(model, context, {
          ...options,
          ...vibeOptions(options, session),
        });
      },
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
