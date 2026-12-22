import {
  type Api,
  type AssistantMessageEvent,
  getSupportedThinkingLevels,
  isContextOverflow,
  lazyStream,
  type Model,
  type StreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import { type ExtensionAPI, hasContent, readSettings } from 'slopq';

// Keeps the members a run started with when settings change.
type ComboModel = Model<Api> & { refs: string[] };

const COOLDOWN_MS = 60_000;
const cooldowns = new Map<string, number>();
const memberKey = (model: Model<Api>) => `${model.provider}/${model.id}`;

function readCombos() {
  const configured = readSettings().combos;
  if (configured !== undefined && !isRecord(configured))
    throw new Error('Invalid settings.json combos: expected an object');
  const combos = new Map<string, string[]>();
  for (const [name, refs] of Object.entries(configured ?? {})) {
    if (!name) throw new Error('Invalid settings.json combos: combo name must not be empty');
    const valid = (ref: unknown) => typeof ref === 'string' && /^(?!combo\/)[^/]+\/./.test(ref);
    if (!Array.isArray(refs) || !refs.length || !refs.every(valid))
      throw new Error(`Combo ${name} must be a list of provider/model IDs, without other combos`);
    combos.set(name, [...new Set<string>(refs)]);
  }
  return combos;
}

export default function register(api: ExtensionAPI) {
  // Looked up on every use: other extensions and saved catalogs load after this one.
  function available(refs: string[]) {
    return refs.flatMap((ref) => {
      const slash = ref.indexOf('/');
      return api.registry.getModel(ref.slice(0, slash), ref.slice(slash + 1)) ?? [];
    });
  }

  // Without available members this describes an unlimited model, so the request reaches the error in dispatch.
  function comboModel([name, refs]: [string, string[]]): ComboModel {
    const members = available(refs);
    const levels = MODEL_THINKING_LEVELS.filter((level) =>
      members.every((member) => getSupportedThinkingLevels(member).includes(level)),
    );
    return {
      id: name,
      name,
      refs,
      api: 'combo',
      provider: 'combo',
      baseUrl: 'combo',
      input: (['text', 'image'] as const).filter((input) =>
        members.every((member) => member.input.includes(input)),
      ),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: levels.some((level) => level !== 'off'),
      thinkingLevelMap: Object.fromEntries(
        MODEL_THINKING_LEVELS.map((level) => [level, levels.includes(level) ? level : null]),
      ),
      contextWindow: Math.min(...members.map((member) => member.contextWindow)),
      maxTokens: Math.min(...members.map((member) => member.maxTokens)),
    };
  }

  async function* dispatch(
    method: 'stream' | 'streamSimple',
    model: Model<Api>,
    context: TranscriptContext,
    options: StreamOptions = {},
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
    } = options as StreamOptions & { model?: Model<Api> };
    const now = Date.now();
    const ready = members.filter((member) => (cooldowns.get(memberKey(member)) ?? 0) <= now);
    const failures: string[] = [];
    let last: Extract<AssistantMessageEvent, { type: 'error' }> | undefined;
    for (const member of [...ready, ...members.filter((member) => !ready.includes(member))]) {
      if (last && options.signal?.aborted) break;
      const key = memberKey(member);
      const requestModel = {
        ...member,
        contextWindow: Math.min(member.contextWindow, model.contextWindow),
        maxTokens: Math.min(member.maxTokens, model.maxTokens),
      };
      const attempt = new AbortController();
      const signal = options.signal
        ? AbortSignal.any([options.signal, attempt.signal])
        : attempt.signal;
      const pending: AssistantMessageEvent[] = [];
      let answering = false;
      let failed = false;
      // Pi reports every failure, including missing credentials, as an error event.
      for await (const event of api.registry[method](requestModel, context, {
        ...shared,
        model: requestModel,
        signal,
      } as object)) {
        if (event.type === 'error') {
          answering ||= event.error.content.some(hasContent);
          const final =
            event.reason === 'aborted' ||
            options.signal?.aborted ||
            isContextOverflow(event.error, requestModel.contextWindow);
          attempt.abort();
          if (!final) cooldowns.set(key, Date.now() + COOLDOWN_MS);
          if (!final && !answering) {
            failures.push(`${key}: ${event.error.errorMessage || event.reason}`);
            last = event;
            failed = true;
            break;
          }
        } else if (event.type === 'done') {
          cooldowns.delete(key);
        }
        if (!answering && 'partial' in event && !event.partial.content.some(hasContent)) {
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
      const errorMessage = `Combo ${name} failed: ${failures.join('; ')}`;
      yield { ...last, error: { ...last.error, errorMessage } };
    }
  }

  api.registerProvider({
    id: 'combo',
    name: 'Combos',
    auth: { apiKey: { name: 'Combo members', resolve: async () => ({ auth: {} }) } },
    getModels: () => [...readCombos()].map(comboModel),
    stream: (model, context, options) =>
      lazyStream(model, async () => dispatch('stream', model, context, options)),
    streamSimple: (model, context, options) =>
      lazyStream(model, async () => dispatch('streamSimple', model, context, options)),
  });
}
