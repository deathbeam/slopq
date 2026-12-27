import { createHash } from 'node:crypto';

import {
  type Api,
  type AssistantMessage,
  contentText,
  type Message,
  type Model,
  type Models,
  type ModelThinkingLevel,
  normalizeContext,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import {
  estimateContextTokens,
  estimateMessageTokens,
  estimateTextTokens,
} from '@earendil-works/pi-ai/utils/estimate';
import {
  type ExtensionAPI,
  type ExtensionContext,
  formatTokens,
  type NextRequest,
  oneLine,
  parseModel,
  readSettings,
  sanitizeText,
  streamWithRetry,
  withCompletion,
  withSignal,
} from 'slopq';

const VERSION = 1;
const KEY = 'compaction';
const SUMMARY_PREFIX = 'Summary of earlier conversation messages:\n';
const DEFAULT_THRESHOLD = 0.9;

type Cache = {
  version: number;
  indices: number[];
  hash: string;
  summary: string;
  time: number;
};

type Prepared = {
  context: TranscriptContext;
  saved?: { before: number; after: number };
};

type PrepareOptions = {
  context: TranscriptContext;
  model: Model<Api>;
  sessionId?: string;
  signal?: AbortSignal;
  force: boolean;
};

type SummaryOptions = {
  ctx: ExtensionContext;
  sessionId: string | undefined;
  messages: readonly Message[];
  indices: number[];
  previous: Cache | undefined;
  signal: AbortSignal | undefined;
  model: Model<Api>;
  thinking: ModelThinkingLevel | undefined;
  maxTokens: number;
};

function modelKey(model: Model<Api>) {
  return `${model.provider}/${model.id}`;
}

function tokens(messages: readonly Message[]) {
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

// Usage saved after a compaction describes the shorter request, so the raw text must fit too.
function requestTokens(context: TranscriptContext) {
  return Math.max(tokens(context.messages), estimateContextTokens(context).tokens);
}

function coveredHash(messages: readonly Message[], indices: number[]) {
  return createHash('sha256')
    .update(JSON.stringify(indices.map((index) => [index, messages[index]])))
    .digest('hex');
}

function readCache(ctx: ExtensionContext) {
  const cache = ctx.data.get<Cache>(KEY);
  if (
    cache?.version === VERSION &&
    Array.isArray(cache.indices) &&
    cache.indices.length &&
    cache.indices.every(Number.isInteger) &&
    typeof cache.hash === 'string' &&
    typeof cache.summary === 'string' &&
    typeof cache.time === 'number'
  )
    return cache;
}

function coverage(messages: readonly Message[]) {
  const last = messages.findLastIndex((message) => message.role !== 'system');
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  const goal = lastUser >= 0 ? lastUser : last;
  const final = last >= 0 ? messages[last] : undefined;
  const answer =
    final?.role === 'assistant' && (final.stopReason === 'stop' || final.stopReason === 'length');
  const groups: number[][] = [];
  const mandatory = new Set<number>();
  let group: number[] | undefined;
  let active: number[] | undefined;
  for (const [index, message] of messages.entries()) {
    if (
      message.role === 'system' ||
      index === goal ||
      (message.role === 'assistant' && index === last)
    ) {
      mandatory.add(index);
      if (index === goal) group = undefined;
      continue;
    }
    // Keep earlier turns together. Within the latest turn Pi emits each tool batch after its call.
    if (!group || message.role === 'user' || (index > goal && message.role === 'assistant')) {
      group = [];
      groups.push(group);
    }
    group.push(index);
    if (index > goal && message.role === 'toolResult') active = group;
  }
  if (answer) return { goal, groups, mandatory };
  for (const index of active ?? []) mandatory.add(index);
  return { goal, groups: groups.filter((group) => group !== active), mandatory };
}

function chooseCovered(
  messages: readonly Message[],
  groups: number[][],
  goal: number,
  previous: Cache | undefined,
  allowance: number,
  force: boolean,
) {
  let remaining = force ? 0 : Math.min(20000, allowance);
  const covered = new Set(previous?.indices);
  const batch = new Set<number>();
  let batchTokens = 0;
  // The user batch gets first claim without making saved summaries invalid.
  for (let index = goal - 1; index >= 0 && messages[index].role === 'user'; index--) {
    if (covered.has(index)) continue;
    const cost = tokens([messages[index]]);
    if (batchTokens + cost > allowance) break;
    batch.add(index);
    batchTokens += cost;
  }
  remaining -= batchTokens;
  for (const group of groups.toReversed()) {
    if (group.some((index) => batch.has(index))) continue;
    if (remaining >= 0) remaining -= tokens(group.map((index) => messages[index]));
    if (remaining < 0) {
      for (const index of group) covered.add(index);
    }
  }
  return [...covered].sort((a, b) => a - b);
}

function compactedRequest(
  messages: readonly Message[],
  indices: number[],
  summary: string,
  goal: number,
  time = Infinity,
): Prepared {
  const covered = new Set(indices);
  // Answers from before this summary report the usage of a different request.
  const retained = messages
    .filter((_, index) => !covered.has(index))
    .map((message) => {
      if (message.role !== 'assistant' || message.timestamp >= time) return message;
      return {
        ...message,
        usage: {
          ...message.usage,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
        },
      };
    });
  const firstAfterGoal = indices.find((index) => index > goal);
  const insertion = firstAfterGoal ?? indices[0];
  const at = messages.slice(0, insertion).filter((_, index) => !covered.has(index)).length;
  const summaryMessage: Message = {
    role: 'user',
    content: [{ type: 'text', text: `${SUMMARY_PREFIX}${summary}` }],
    timestamp: messages[indices[0]]?.timestamp ?? 0,
  };
  return {
    context: normalizeContext({
      messages: [...retained.slice(0, at), summaryMessage, ...retained.slice(at)],
    }),
  };
}

function summaryContent(message: Message) {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .flatMap((block) => {
      if (block.type === 'text') return [block.text];
      if (block.type === 'toolCall') {
        return [`Tool call ${block.id} ${block.name}: ${JSON.stringify(block.arguments)}`];
      }
      return [];
    })
    .join('\n');
}

function summaryMessages(messages: readonly Message[], indices: number[]) {
  return indices
    .flatMap((index) => {
      const message = messages[index];
      if (
        message.role === 'assistant' &&
        (message.stopReason === 'aborted' || message.stopReason === 'error')
      )
        return [];
      const content = summaryContent(message);
      return message.role === 'toolResult'
        ? `Tool result ${message.toolName} (${message.toolCallId}):\n${content}`
        : `${message.role}:\n${content}`;
    })
    .join('\n\n');
}

function compactionSettings(models: Models, fallback: Model<Api>) {
  const { compaction } = readSettings();
  if (compaction === undefined)
    return {
      model: fallback,
      thinking: undefined,
      threshold: DEFAULT_THRESHOLD,
    };
  if (!isRecord(compaction)) throw new Error('Invalid settings: compaction must be an object');
  const threshold = compaction.threshold === undefined ? DEFAULT_THRESHOLD : compaction.threshold;
  if (
    typeof threshold !== 'number' ||
    !Number.isFinite(threshold) ||
    threshold <= 0 ||
    (threshold > 1 && !Number.isInteger(threshold))
  )
    throw new Error(
      "Invalid settings: compaction.threshold must be a number greater than 0 and at most 1 for a fraction of the main model's context window, or an integer greater than 1 for an absolute token count",
    );
  const reference = compaction.model;
  if (reference === undefined) return { model: fallback, thinking: undefined, threshold };
  if (typeof reference !== 'string')
    throw new Error('Invalid settings: compaction.model must be a string');
  const { model, thinking } = parseModel(reference);
  const slash = model.indexOf('/');
  const selected = models.getModel(model.slice(0, slash), model.slice(slash + 1));
  if (!selected) throw new Error(`Unknown compaction model: ${reference}`);
  return { model: selected, thinking, threshold };
}

async function summarize({
  ctx,
  sessionId,
  messages,
  indices,
  previous,
  signal,
  model: selected,
  thinking,
  maxTokens,
}: SummaryOptions) {
  let prompt: string | undefined;
  if (previous && previous.indices.length < indices.length) {
    const covered = new Set(previous.indices);
    const added = indices.filter((index) => !covered.has(index));
    const update =
      'Update the existing summary with these new conversation messages. Return only the revised summary.' +
      `\n\nExisting summary:\n${previous.summary}\n\nMessages:\n${summaryMessages(messages, added)}`;
    if (estimateTextTokens(update) < selected.contextWindow) prompt = update;
  }
  prompt ??=
    'Summarize these conversation messages for continuity. Return only the summary.' +
    `\n\nMessages:\n${summaryMessages(messages, indices)}`;
  const summaryContext = normalizeContext({
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() }],
  });
  const input = estimateContextTokens(summaryContext).tokens;
  const output = Math.floor(Math.min(maxTokens, selected.maxTokens));
  if (input >= selected.contextWindow || output < 1) {
    throw new Error(
      `Compaction summary input for ${modelKey(selected)} cannot fit with output: ${input} input tokens, ${selected.contextWindow} window, ${Math.floor(maxTokens)} main allowance`,
    );
  }
  signal?.throwIfAborted();
  let message: AssistantMessage;
  try {
    message = await streamWithRetry(
      selected,
      {
        reasoning: thinking === 'off' ? undefined : thinking,
        signal,
        toolChoice: 'none',
        maxTokens: output,
        sessionId,
        disableContinuation: true,
        cacheRetention: 'none',
      },
      (options) => ctx.registry.streamSimple(selected, summaryContext, options),
    ).result();
  } catch (error) {
    throw new Error(
      `Compaction summary failed: ${error instanceof Error ? error.message : error}`,
      {
        cause: error,
      },
    );
  }
  signal?.throwIfAborted();
  if (message.stopReason !== 'stop') {
    const detail = message.errorMessage ? `: ${message.errorMessage}` : '';
    throw new Error(`Compaction summary failed: stopReason ${message.stopReason}${detail}`);
  }
  const summary = contentText(message.content).trim();
  if (!summary) throw new Error('Compaction summary failed: the model returned an empty summary');
  return summary;
}

// shortcut: when single turns nearly fill the window, every request can need a new summary; upgrade if repeated summaries dominate cost.
async function prepare(
  ctx: ExtensionContext,
  { context, model, sessionId: requestedSessionId, signal, force }: PrepareOptions,
): Promise<Prepared> {
  const { model: selected, thinking, threshold } = compactionSettings(ctx.registry, model);
  const sessionId = ctx.session.id ?? requestedSessionId;
  const { messages } = context;
  const window = model.contextWindow;
  const reserve = Math.min(16384, Math.floor(window / 4));
  const thresholdTokens = threshold <= 1 ? Math.floor(window * threshold) : threshold;
  const budget = Math.min(thresholdTokens, window - reserve);
  const { goal, groups, mandatory } = coverage(messages);
  const cache = readCache(ctx);
  const previous =
    cache &&
    cache.hash === coveredHash(messages, cache.indices) &&
    !cache.indices.some((index) => mandatory.has(index))
      ? cache
      : undefined;
  const current = previous
    ? compactedRequest(messages, previous.indices, previous.summary, goal, previous.time)
    : { context };
  const currentTokens = requestTokens(current.context);
  if (!force && currentTokens <= budget) return current;
  const fixed = tokens([...mandatory].map((index) => messages[index]));
  if (fixed > budget) {
    throw new Error(
      `Latest input cannot fit the ${modelKey(model)} context budget with the system prompt and active input (${fixed} > ${budget} tokens)`,
    );
  }
  const allowance = Math.floor((budget - fixed) / 2);
  const indices = chooseCovered(messages, groups, goal, previous, allowance, force);
  // Summarizing the same messages again would not lower the usage, so only text that does not fit needs it.
  if (
    indices.length === (previous?.indices.length ?? 0) &&
    tokens(current.context.messages) <= budget
  )
    return current;
  const summaryAllowance =
    budget - requestTokens(compactedRequest(messages, indices, '', goal).context);
  if (summaryAllowance <= 0) {
    throw new Error(`Latest input cannot fit the ${modelKey(model)} context budget with a summary`);
  }

  ctx.notify({
    title: 'Compaction',
    text: `~${formatTokens(currentTokens)} tokens`,
    state: 'running',
  });
  let summary: string;
  let compacted: Prepared;
  let compactedTokens: number;
  try {
    summary = await summarize({
      ctx,
      sessionId,
      messages,
      indices,
      previous,
      signal,
      model: selected,
      thinking,
      maxTokens: summaryAllowance,
    });
    compacted = compactedRequest(messages, indices, summary, goal);
    compactedTokens = requestTokens(compacted.context);
    if (compactedTokens > budget) {
      throw new Error(
        `Compacted request for ${modelKey(model)} still exceeds its ${budget}-token budget; the summary or latest input is too large`,
      );
    }
  } catch (error) {
    if (force || signal?.aborted || currentTokens > window - reserve / 2) throw error;
    const message = oneLine(error instanceof Error ? error.message : String(error));
    ctx.notify({
      title: 'Compaction',
      text: `sending the request without a new summary: ${message}`,
      state: 'failed',
    });
    console.error(
      'slopq: compaction: sending the request without a new summary:',
      process.stderr.isTTY ? sanitizeText(message) : message,
    );
    return current;
  }
  ctx.data.set(KEY, {
    version: VERSION,
    indices,
    hash: coveredHash(messages, indices),
    summary,
    time: Date.now(),
  } satisfies Cache);
  ctx.notify({
    title: 'Compaction',
    text: `~${formatTokens(currentTokens)} to ~${formatTokens(compactedTokens)} tokens`,
    state: 'done',
  });
  return { ...compacted, saved: { before: currentTokens, after: compactedTokens } };
}

export async function compact(
  ctx: ExtensionContext,
  nextRequest: NextRequest,
  signal: AbortSignal | undefined,
) {
  const request = await nextRequest();
  signal?.throwIfAborted();
  if (!coverage(request.context.messages).groups.length) return;
  const prepared = await prepare(ctx, {
    context: request.context,
    model: request.model,
    signal,
    force: true,
  });
  return prepared.saved;
}

export default function register(api: ExtensionAPI) {
  api.on('beforeModelCall', async (input, ctx) => {
    const prepared = await prepare(ctx, {
      context: input.context,
      model: input.model,
      sessionId: input.options?.sessionId,
      signal: input.options?.signal,
      force: input.overflow,
    });
    return prepared.context;
  });
  api.registerCommand('compact', (command, context) => {
    const current = context.session?.id;
    function run(sessionId: string) {
      async function compactSession(signal: AbortSignal | undefined) {
        const compacted = await context.slopq.withSession(
          sessionId,
          (ctx, nextRequest) => compact(ctx, nextRequest, signal),
          { signal },
        );
        context.print(
          compacted
            ? `Compacted ${sessionId}: ~${formatTokens(compacted.before)} to ~${formatTokens(compacted.after)} tokens`
            : `Nothing to compact in ${sessionId}`,
        );
      }
      if (context.signal) return compactSession(context.signal);
      // Graceful cancellation hands off messages queued during the summary instead of stranding them.
      return withSignal(compactSession);
    }
    const argument = command.createArgument(current === undefined ? '<id>' : '[id]', 'session ID');
    if (current !== undefined) argument.default(current, 'attached session');
    command
      .description('Compact session history')
      .addArgument(withCompletion(argument, 'related-session'))
      .action((id: string) => run(id));
  });
}
