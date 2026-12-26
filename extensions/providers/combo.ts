import {
  type Api,
  type AssistantMessageEvent,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  isContextOverflow,
  lazyStream,
  type Model,
  type ModelThinkingLevel,
  type StreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import {
  type ExtensionAPI,
  emptyEvent,
  hasOutput,
  isAborted,
  isRetryableError,
  parseModel,
  readSettings,
} from 'slopq';

const COOLDOWN_MS = 60_000;
const cooldowns = new Map<string, number>();

// Keeps the members a run started with when settings change.
type ComboModel = Model<Api> & { refs: string[] };
type ComboMember = { model: Model<Api>; thinking: ModelThinkingLevel | undefined };

function memberKey(model: Model<Api>) {
  return `${model.provider}/${model.id}`;
}

function readCombo() {
  const configured = readSettings().combo;
  if (configured !== undefined && !isRecord(configured))
    throw new Error('Invalid settings.json combo: expected an object');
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

  async function* dispatch(
    model: Model<Api>,
    context: TranscriptContext,
    options: StreamOptions & { reasoning?: ModelThinkingLevel } = {},
  ): AsyncGenerator<AssistantMessageEvent> {
    const { id: name, refs } = model as ComboModel;
    const members = available(refs);
    if (!members.length)
      throw new Error(`Combo ${name} has no available members: ${refs.join(', ')}`);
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
    const failures: { key: string; message: string; retryable: boolean }[] = [];
    let last: Extract<AssistantMessageEvent, { type: 'error' }> | undefined;
    for (const { model: member, thinking: pinned } of [
      ...ready,
      ...members.filter((member) => !ready.includes(member)),
    ]) {
      if (last && options.signal?.aborted) break;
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
      const pending: AssistantMessageEvent[] = [];
      let answering = false;
      let failed = false;
      // Pi reports every failure, including missing credentials, as an error event.
      for await (const event of api.registry.streamSimple(requestModel, context, {
        ...shared,
        model: requestModel,
        signal,
        reasoning: level === 'off' ? undefined : level,
      } as object)) {
        if (event.type === 'error') {
          answering ||= hasOutput(event.error);
          const final =
            isAborted(event.error, options.signal, event.reason) ||
            isContextOverflow(event.error, requestModel.contextWindow);
          attempt.abort();
          if (!final) cooldowns.set(key, Date.now() + COOLDOWN_MS);
          if (!final && !answering) {
            failures.push({
              key,
              message: event.error.errorMessage || event.reason,
              retryable: isRetryableError(event.error, requestModel.contextWindow, options.signal),
            });
            last = event;
            failed = true;
            break;
          }
        } else if (event.type === 'done') {
          cooldowns.delete(key);
        }
        if (!answering && emptyEvent(event)) {
          pending.push(event);
          continue;
        }
        answering = true;
        yield* pending.splice(0);
        yield event;
      }
      if (!failed) return;
    }
    if (last) {
      const retryable = failures.filter((failure) => failure.retryable);
      // Retryable failures must stay visible so a permanent member error cannot hide them from retry classification.
      const errorMessage = `Combo ${name} failed: ${(retryable.length ? retryable : failures)
        .map(({ key, message }) => `${key}: ${message}`)
        .join('; ')}`;
      yield { ...last, error: { ...last.error, errorMessage } };
    }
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
}
