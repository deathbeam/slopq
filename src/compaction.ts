import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  contentText,
  isContextOverflow,
  lazyStream,
  type Message,
  type Model,
  type Models,
  type ModelThinkingLevel,
  normalizeContext,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import {
  estimateContextTokens,
  estimateMessageTokens,
  estimateTextTokens,
} from '@earendil-works/pi-ai/utils/estimate';
import { retryAssistantCall } from '@earendil-works/pi-ai/utils/retry';
import { isMissing, readSettings } from './config.ts';
import { parseModel, writeJsonAtomic } from './session.ts';
import { hasContent, oneLine, sanitizeText } from './text.ts';

const VERSION = 1;
const SUMMARY_PREFIX = 'Summary of earlier conversation messages:\n';
const DEFAULT_THRESHOLD_PERCENT = 90;
// Pi's own defaults for agent retries.
const SUMMARY_RETRY = { enabled: true, maxRetries: 3, baseDelayMs: 2000 };

type Cache = {
  version: number;
  indices: number[];
  hash: string;
  summary: string;
  // When the summary was written. Older files lack it.
  time?: number;
};
type Prepared = { context: TranscriptContext; key: string };

const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;
const tokens = (messages: readonly Message[]) =>
  messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
// Usage saved after a compaction describes the shorter request, so the raw text must fit too.
const requestTokens = (context: TranscriptContext) =>
  Math.max(tokens(context.messages), estimateContextTokens(context).tokens);

function coveredHash(messages: readonly Message[], indices: number[]) {
  return createHash('sha256')
    .update(JSON.stringify(indices.map((index) => [index, messages[index]])))
    .digest('hex');
}

function readCache(dir: string) {
  try {
    const cache: Cache = JSON.parse(readFileSync(join(dir, 'compaction.json'), 'utf8'));
    if (
      cache?.version === VERSION &&
      Array.isArray(cache.indices) &&
      cache.indices.length &&
      cache.indices.every(Number.isInteger) &&
      typeof cache.hash === 'string' &&
      typeof cache.summary === 'string' &&
      ['undefined', 'number'].includes(typeof cache.time)
    )
      return cache;
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
  }
}

function makeGroups(messages: readonly Message[], goal: number) {
  const groups: number[][] = [];
  const mandatory = new Set<number>();
  let group: number[] | undefined;
  let active: number[] | undefined;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'system' || index === goal) {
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
  for (const index of active ?? []) mandatory.add(index);
  return { groups: groups.filter((group) => group !== active), mandatory };
}

function chooseCovered(
  messages: readonly Message[],
  groups: number[][],
  mandatory: Set<number>,
  previous: Cache | undefined,
  budget: number,
  force: boolean,
  model: Model<Api>,
) {
  const fixed = tokens([...mandatory].map((index) => messages[index]));
  if (fixed > budget) {
    throw new Error(
      `Latest input cannot fit the ${modelKey(model)} context budget with the system prompt and active input (${fixed} > ${budget} tokens)`,
    );
  }

  let remaining = force ? 0 : Math.min(20000, Math.floor((budget - fixed) / 2));
  const covered = new Set(previous?.indices);
  for (const group of groups.toReversed()) {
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
  model: Model<Api>,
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
    key: JSON.stringify([modelKey(model), indices, summary]),
  };
}

function hasOutput(message: AssistantMessage) {
  return message.usage.output > 0 || message.content.some(hasContent);
}

function emptyEvent(event: AssistantMessageEvent) {
  return (
    'partial' in event &&
    !hasOutput(event.partial) &&
    !event.type.startsWith('toolcall') &&
    !('delta' in event && event.delta) &&
    !('content' in event && event.content)
  );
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
      thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
    };
  if (!isRecord(compaction)) throw new Error('Invalid settings: compaction must be an object');
  const thresholdPercent =
    compaction.thresholdPercent === undefined
      ? DEFAULT_THRESHOLD_PERCENT
      : compaction.thresholdPercent;
  if (
    typeof thresholdPercent !== 'number' ||
    !Number.isFinite(thresholdPercent) ||
    thresholdPercent <= 0 ||
    thresholdPercent > 100
  )
    throw new Error(
      'Invalid settings: compaction.thresholdPercent must be a number greater than 0 and at most 100',
    );
  const reference = compaction.model;
  if (reference === undefined) return { model: fallback, thinking: undefined, thresholdPercent };
  if (typeof reference !== 'string')
    throw new Error('Invalid settings: compaction.model must be a string');
  const { model, thinking } = parseModel(reference);
  const slash = model.indexOf('/');
  const selected = models.getModel(model.slice(0, slash), model.slice(slash + 1));
  if (!selected) throw new Error(`Unknown compaction model: ${reference}`);
  return { model: selected, thinking, thresholdPercent };
}

export function createCompaction(models: Models, sessionId: string, dir?: string) {
  let cache = dir ? readCache(dir) : undefined;
  let retryUsed = false;

  async function summarize(
    messages: readonly Message[],
    indices: number[],
    previous: Cache | undefined,
    signal: AbortSignal | undefined,
    selected: Model<Api>,
    thinking: ModelThinkingLevel | undefined,
    maxTokens: number,
  ) {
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
      messages: [
        { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() },
      ],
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
      message = await retryAssistantCall(
        () =>
          models.completeSimple(selected, summaryContext, {
            reasoning: thinking === 'off' ? undefined : thinking,
            signal,
            toolChoice: 'none',
            maxRetries: 0,
            maxTokens: output,
            sessionId,
            disableContinuation: true,
            cacheRetention: 'none',
          }),
        SUMMARY_RETRY,
        signal,
      );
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

  async function prepare(
    context: TranscriptContext,
    model: Model<Api>,
    selected: Model<Api>,
    thinking: ModelThinkingLevel | undefined,
    thresholdPercent: number,
    signal: AbortSignal | undefined,
    force: boolean,
  ): Promise<Prepared> {
    const { messages } = context;
    const window = model.contextWindow;
    const reserve = Math.min(16384, Math.floor(window / 4));
    const budget = Math.min(Math.floor(window * (thresholdPercent / 100)), window - reserve);
    const lastUser = messages.findLastIndex((message) => message.role === 'user');
    const goal =
      lastUser >= 0 ? lastUser : messages.findLastIndex((message) => message.role !== 'system');
    const { groups, mandatory } = makeGroups(messages, goal);
    const previous =
      cache &&
      cache.hash === coveredHash(messages, cache.indices) &&
      !cache.indices.some((index) => mandatory.has(index))
        ? cache
        : undefined;
    const current = previous
      ? compactedRequest(messages, previous.indices, previous.summary, goal, model, previous.time)
      : { context, key: 'raw' };
    const currentTokens = requestTokens(current.context);
    if (!force && currentTokens <= budget) return current;
    const indices = chooseCovered(messages, groups, mandatory, previous, budget, force, model);
    // Summarizing the same messages again would not lower the usage, so only text that does not fit needs it.
    if (
      indices.length === (previous?.indices.length ?? 0) &&
      tokens(current.context.messages) <= budget
    )
      return current;
    const summaryAllowance =
      budget - requestTokens(compactedRequest(messages, indices, '', goal, model).context);
    if (summaryAllowance <= 0) {
      throw new Error(
        `Latest input cannot fit the ${modelKey(model)} context budget with a summary`,
      );
    }

    let summary: string;
    let compacted: Prepared;
    try {
      summary = await summarize(
        messages,
        indices,
        previous,
        signal,
        selected,
        thinking,
        summaryAllowance,
      );
      compacted = compactedRequest(messages, indices, summary, goal, model);
      if (requestTokens(compacted.context) > budget) {
        throw new Error(
          `Compacted request for ${modelKey(model)} still exceeds its ${budget}-token budget; the summary or latest input is too large`,
        );
      }
    } catch (error) {
      if (force || signal?.aborted || currentTokens > window - reserve / 2) throw error;
      const message = oneLine(error instanceof Error ? error.message : String(error));
      console.error(
        'slopq: compaction: sending the request without a new summary:',
        process.stderr.isTTY ? sanitizeText(message) : message,
      );
      return current;
    }
    cache = {
      version: VERSION,
      indices,
      hash: coveredHash(messages, indices),
      summary,
      time: Date.now(),
    };
    if (dir) writeJsonAtomic(dir, 'compaction.json', cache);
    return compacted;
  }

  async function* generate(
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
  ): AsyncGenerator<AssistantMessageEvent> {
    const signal = options?.signal;
    const { model: selected, thinking, thresholdPercent } = compactionSettings(models, model);
    let prepared = await prepare(
      context,
      model,
      selected,
      thinking,
      thresholdPercent,
      signal,
      false,
    );
    for (;;) {
      const pending: AssistantMessageEvent[] = [];
      let output = false;
      let retry = false;
      const stream = models.streamSimple(model, prepared.context, options);
      for await (const event of stream) {
        const terminal = event.type === 'done' || event.type === 'error';
        const retryableTerminal =
          event.type === 'error' || (event.type === 'done' && event.reason === 'length');
        const message =
          event.type === 'done' ? event.message : event.type === 'error' ? event.error : undefined;
        if (
          retryableTerminal &&
          message &&
          !output &&
          !hasOutput(message) &&
          !retryUsed &&
          !signal?.aborted &&
          isContextOverflow(message, model.contextWindow)
        ) {
          const forced = await prepare(
            context,
            model,
            selected,
            thinking,
            thresholdPercent,
            signal,
            true,
          );
          if (forced.context !== context && forced.key !== prepared.key) {
            retryUsed = true;
            prepared = forced;
            retry = true;
            break;
          }
        }

        if (!output && emptyEvent(event)) {
          pending.push(event);
          continue;
        }
        if (!output) {
          output = true;
          yield* pending.splice(0);
        }
        yield event;
        if (terminal) return;
      }
      if (retry) continue;
      yield* pending;
      return;
    }
  }

  return {
    startRun() {
      retryUsed = false;
    },
    streamFn(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
      return lazyStream(
        model,
        async () => generate(model, context, options),
        undefined,
        options?.signal,
      );
    },
  };
}
