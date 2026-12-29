import {
  type Api,
  type ApiKeyAuth,
  type AssistantMessageEvent,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  lazyStream,
  type Model,
  type ModelThinkingLevel,
  type Provider,
  type ProviderAuth,
  type ProviderResponse,
  type StreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import { attemptStream, type ExtensionAPI, parseModel, readSettings } from '@slopq/cli';

const COOLDOWN_MS = 60_000;
const cooldowns = new Map<string, number>();

// Keeps the members a run started with when settings change.
type ComboModel = Model<Api> & { refs: string[] };
type ComboMember = { model: Model<Api>; thinking: ModelThinkingLevel | undefined };

function memberKey(model: Model<Api>) {
  return `${model.provider}/${model.id}`;
}

function comboSection() {
  const configured = readSettings().combo;
  if (configured !== undefined && !isRecord(configured))
    throw new Error('Invalid settings.json combo: expected an object');
  return configured ?? {};
}

function readCombo() {
  const configured = comboSection().models;
  if (configured !== undefined && !isRecord(configured))
    throw new Error('Invalid settings.json combo.models: expected an object');
  const combo = new Map<string, string[]>();
  for (const [name, refs] of Object.entries(configured ?? {})) {
    if (!name) throw new Error('Invalid settings.json combo: combo name must not be empty');
    function valid(ref: unknown) {
      if (typeof ref !== 'string') return false;
      try {
        return !parseModel(ref).model.startsWith('combo/');
      } catch {
        return false;
      }
    }
    if (!Array.isArray(refs) || !refs.length || !refs.every(valid))
      throw new Error(
        `Combo ${name} must be a list of provider/model IDs, without nested combo models`,
      );
    combo.set(name, [...new Set<string>(refs)]);
  }
  return combo;
}

function readProviders(api: ExtensionAPI) {
  const configured = comboSection().providers;
  if (configured === undefined) return new Map<string, string>();
  if (!isRecord(configured))
    throw new Error('Invalid settings.json combo.providers: expected an object');
  const providers = new Map<string, string>();
  for (const [id, target] of Object.entries(configured)) {
    if (!/^[\w.-]+$/.test(id))
      throw new Error(
        `Invalid settings.json combo.providers: alias "${id}" must be a non-empty provider ID of word characters, dots or hyphens`,
      );
    if (api.registry.getProvider(id))
      throw new Error(
        `Invalid settings.json combo.providers: alias "${id}" is already a registered provider`,
      );
    if (typeof target !== 'string' || !target)
      throw new Error(
        `Invalid settings.json combo.providers: target for "${id}" must be a non-empty string`,
      );
    if (target === 'combo' || Object.hasOwn(configured, target))
      throw new Error(
        `Invalid settings.json combo.providers: target for "${id}" must not be an alias or combo`,
      );
    providers.set(id, target);
  }
  return providers;
}

function aliasProvider(api: ExtensionAPI, id: string, targetId: string): Provider {
  function target() {
    return api.registry.getProvider(targetId);
  }
  function asAlias(model: Model<Api>) {
    return { ...model, provider: id };
  }
  function stream(
    method: 'stream' | 'streamSimple',
    model: Model<Api>,
    context: TranscriptContext,
    options: StreamOptions | undefined,
  ) {
    return target()![method]({ ...model, provider: targetId }, context, options);
  }
  return {
    id,
    name: id,
    auth: {
      get apiKey(): ApiKeyAuth {
        const base = target()?.auth.apiKey;
        return {
          name: base?.name ?? id,
          ...(base?.login && { login: (interaction) => base.login!(interaction) }),
          resolve: async (input) => {
            if (!input.credential) return undefined;
            // An alias credential must not fall back to the target's ambient environment.
            return target()?.auth.apiKey?.resolve({
              ...input,
              ctx: {
                env: async () => undefined,
                fileExists: (path) => input.ctx.fileExists(path),
              },
            });
          },
        };
      },
      get oauth(): ProviderAuth['oauth'] {
        return target()?.auth.oauth;
      },
    },
    getModels: () => (target()?.getModels() ?? []).map(asAlias),
    filterModels: (models, credential) => {
      const provider = target();
      if (!provider) return [];
      const targetModels = models.map((model) => ({ ...model, provider: targetId }));
      return (provider.filterModels?.(targetModels, credential) ?? targetModels).map(asAlias);
    },
    stream: (model, context, options) => stream('stream', model, context, options),
    streamSimple: (model, context, options) => stream('streamSimple', model, context, options),
  };
}

export default function register(api: ExtensionAPI) {
  // Looked up on every use: other extensions and saved catalogs load after this one.
  function available(refs: string[]): ComboMember[] {
    return refs.flatMap((ref) => {
      const { model: reference, thinking } = parseModel(ref);
      const slash = reference.indexOf('/');
      const model = api.registry.getModel(reference.slice(0, slash), reference.slice(slash + 1));
      return model ? [{ model, thinking }] : [];
    });
  }

  // Without available members this describes an unlimited model, so the request reaches the error in dispatch.
  function comboModel([name, refs]: [string, string[]]): ComboModel {
    const members = available(refs);
    const levels = MODEL_THINKING_LEVELS.filter((level) =>
      members.every(
        ({ model, thinking }) =>
          thinking !== undefined || getSupportedThinkingLevels(model).includes(level),
      ),
    );
    return {
      id: name,
      name,
      refs,
      api: 'combo',
      provider: 'combo',
      baseUrl: 'combo',
      input: (['text', 'image'] as const).filter((input) =>
        members.every(({ model }) => model.input.includes(input)),
      ),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: levels.some((level) => level !== 'off'),
      thinkingLevelMap: Object.fromEntries(
        MODEL_THINKING_LEVELS.map((level) => [level, levels.includes(level) ? level : null]),
      ),
      contextWindow: Math.min(...members.map(({ model }) => model.contextWindow)),
      maxTokens: Math.min(...members.map(({ model }) => model.maxTokens)),
    };
  }

  api.on('messageEnd', ({ message }, ctx) => {
    if (
      message.role !== 'assistant' ||
      message.stopReason === 'error' ||
      message.stopReason === 'aborted' ||
      !ctx.session.model.startsWith('combo/')
    )
      return;
    const previous = ctx.messages
      .slice(0, -1)
      .findLast(
        (older) =>
          older.role === 'assistant' &&
          older.stopReason !== 'error' &&
          older.stopReason !== 'aborted',
      );
    const used = `${message.provider}/${message.model}`;
    const before =
      previous?.role === 'assistant' ? `${previous.provider}/${previous.model}` : undefined;
    if (before === used) return;
    ctx.notify({ title: 'Model', text: before ? `${before} → ${used}` : used, state: 'done' });
  });

  async function* dispatch(
    model: Model<Api>,
    context: TranscriptContext,
    options: StreamOptions & { reasoning?: ModelThinkingLevel } = {},
  ): AsyncGenerator<AssistantMessageEvent> {
    const { id: name, refs } = model as ComboModel;
    const members = available(refs);
    // Pi merges combo model and explicit headers before dispatch, so neither is safe to forward.
    // Each member resolves its own credentials, headers and environment.
    const {
      apiKey: _apiKey,
      headers: _headers,
      env: _env,
      model: _model,
      ...shared
    } = options as StreamOptions & { reasoning?: ModelThinkingLevel; model?: Model<Api> };
    const now = Date.now();
    const ready = members.filter(({ model }) => (cooldowns.get(memberKey(model)) ?? 0) <= now);
    const failures: {
      key: string;
      message: string;
      retryable: boolean;
      event: Extract<AssistantMessageEvent, { type: 'error' }>;
    }[] = [];
    for (const { model: member, thinking: pinned } of [
      ...ready,
      ...members.filter((member) => !ready.includes(member)),
    ]) {
      if (failures.length && options.signal?.aborted) break;
      const key = memberKey(member);
      const requestModel = {
        ...member,
        contextWindow: Math.min(member.contextWindow, model.contextWindow),
        maxTokens: Math.min(member.maxTokens, model.maxTokens),
      };
      const requested = pinned ?? options.reasoning ?? 'off';
      const level = requested === 'off' ? 'off' : clampThinkingLevel(requestModel, requested);
      const attempt = new AbortController();
      const signal = options.signal
        ? AbortSignal.any([options.signal, attempt.signal])
        : attempt.signal;
      let responseStatus: number | undefined;
      // Pi reports every failure, including missing credentials, as an error event.
      const dropped = yield* attemptStream(
        api.registry.streamSimple(requestModel, context, {
          ...shared,
          model: requestModel,
          signal,
          reasoning: level === 'off' ? undefined : level,
          onResponse: async (response: ProviderResponse, responseModel: Model<Api>) => {
            responseStatus = response.status;
            await shared.onResponse?.(response, responseModel);
          },
        } as object),
        requestModel.contextWindow,
        signal,
        (end) => {
          const { event } = end;
          if (event.type === 'done') {
            cooldowns.delete(key);
            return false;
          }
          attempt.abort();
          const final = end.failure === 'aborted' || end.failure === 'overflow';
          if (!final) cooldowns.set(key, Date.now() + COOLDOWN_MS);
          if (final || end.output) return false;
          failures.push({
            key,
            message: event.error.errorMessage || event.reason,
            retryable: end.failure === 'retryable',
            event,
          });
          return true;
        },
        () => responseStatus,
      );
      if (!dropped) return;
    }
    const retryable = failures.filter((failure) => failure.retryable);
    // Retryable failures must stay visible so a permanent member error cannot hide them from retry classification.
    const selected = retryable.length ? retryable : failures;
    const base = selected[selected.length - 1];
    const failure: 'retryable' | 'permanent' = retryable.length ? 'retryable' : 'permanent';
    const error = {
      ...(base?.event.error ?? {
        role: 'assistant' as const,
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'error' as const,
        timestamp: Date.now(),
      }),
      errorMessage: failures.length
        ? `Combo ${name} failed: ${selected
            .map(({ key, message }) => `${key}: ${message}`)
            .join('; ')}`
        : `Combo ${name} has no available members: ${refs.join(', ')}`,
      failure,
    };
    yield base ? { ...base.event, error } : { type: 'error', reason: 'error', error };
  }

  api.registerProvider({
    id: 'combo',
    name: 'Combo',
    auth: { apiKey: { name: 'Combo members', resolve: async () => ({ auth: {} }) } },
    getModels: () => [...readCombo()].map(comboModel),
    stream: (model, context, options) =>
      lazyStream(model, async () => dispatch(model, context, options)),
    streamSimple: (model, context, options) =>
      lazyStream(model, async () => dispatch(model, context, options)),
  });
  for (const [id, target] of readProviders(api))
    api.registerProvider(aliasProvider(api, id, target));
}
