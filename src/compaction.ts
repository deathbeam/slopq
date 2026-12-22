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
import { isMissing, readSettings } from './config.ts';
import { parseModel, writeJsonAtomic } from './session.ts';
import { hasContent } from './text.ts';

const VERSION = 1;
const SUMMARY_PREFIX = 'Summary of earlier conversation messages:\n';

type Cache = { version: number; indices: number[]; hash: string; summary: string };
type Prepared = { context: TranscriptContext; key: string };

const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;
const tokens = (messages: readonly Message[]) =>
  messages.reduce((total, message) => total + estimateMessageTokens(message), 0);

function coveredHash(messages: readonly Message[], indices: number[]) {
  return createHash('sha256')
    .update(JSON.stringify(indices.map((index) => [index, messages[index]])))
    .digest('hex');
}

function readCache(dir: string) {
  try {
    const cache: Cache = JSON.parse(readFileSync(join(dir, 'compaction.json'), 'utf8'));
    if (cache?.version === VERSION) return cache;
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
    if (force) return [];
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

function summaryModel(models: Models, fallback: Model<Api>) {
  const { compaction } = readSettings();
  if (compaction === undefined) return { model: fallback, thinking: undefined };
  if (!isRecord(compaction)) throw new Error('Invalid settings: compaction must be an object');
  const reference = compaction.model;
  if (reference === undefined) return { model: fallback, thinking: undefined };
  if (typeof reference !== 'string')
    throw new Error('Invalid settings: compaction.model must be a string');
  const { model, thinking } = parseModel(reference);
  const slash = model.indexOf('/');
  const selected = models.getModel(model.slice(0, slash), model.slice(slash + 1));
  if (!selected) throw new Error(`Unknown compaction model: ${reference}`);
  return { model: selected, thinking };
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
      message = await models.completeSimple(selected, summaryContext, {
        reasoning: thinking === 'off' ? undefined : thinking,
        signal,
        toolChoice: 'none',
        maxRetries: 0,
        maxTokens: output,
        sessionId,
        disableContinuation: true,
        cacheRetention: 'none',
      });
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
    signal: AbortSignal | undefined,
    force: boolean,
  ): Promise<Prepared> {
    const { messages } = context;
    const window = model.contextWindow;
    const budget = window - Math.min(16384, Math.floor(window / 4));
    const lastUser = messages.findLastIndex((message) => message.role === 'user');
    const goal =
      lastUser >= 0 ? lastUser : messages.findLastIndex((message) => message.role !== 'system');
    if (!force && tokens(messages) <= budget) return { context, key: 'raw' };
    const { groups, mandatory } = makeGroups(messages, goal);
    const previous =
      cache &&
      cache.hash === coveredHash(messages, cache.indices) &&
      !cache.indices.some((index) => mandatory.has(index))
        ? cache
        : undefined;
    const indices = chooseCovered(messages, groups, mandatory, previous, budget, force, model);
    if (!indices.length) {
      if (!force) {
        throw new Error(`Cannot compact ${modelKey(model)}: no safe messages can be summarized`);
      }
      return { context, key: 'raw' };
    }
    const covered = new Set(indices);
    // Request-only usage must not describe a different, compacted prefix.
    const retained = messages
      .filter((_, index) => !covered.has(index))
      .map((message) => {
        if (message.role !== 'assistant') return message;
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
    const summaryAllowance = budget - tokens(retained) - estimateTextTokens(SUMMARY_PREFIX);
    if (summaryAllowance <= 0) {
      throw new Error(
        `Latest input cannot fit the ${modelKey(model)} context budget with a summary`,
      );
    }

    const reuse =
      previous &&
      previous.indices.length === indices.length &&
      estimateTextTokens(previous.summary) <= summaryAllowance;
    const summary = reuse
      ? previous.summary
      : await summarize(messages, indices, previous, signal, selected, thinking, summaryAllowance);

    const firstAfterGoal = indices.find((index) => index > goal);
    const insertion = firstAfterGoal ?? indices[0];
    const at = messages.slice(0, insertion).filter((_, index) => !covered.has(index)).length;
    const summaryMessage: Message = {
      role: 'user',
      content: [{ type: 'text', text: `${SUMMARY_PREFIX}${summary}` }],
      timestamp: messages[indices[0]]?.timestamp ?? 0,
    };
    const compacted = [...retained.slice(0, at), summaryMessage, ...retained.slice(at)];
    const compactedContext = normalizeContext({ messages: compacted });
    if (estimateContextTokens(compactedContext).tokens > budget) {
      throw new Error(
        `Compacted request for ${modelKey(model)} still exceeds its ${budget}-token budget; the summary or latest input is too large`,
      );
    }
    if (!reuse) {
      cache = { version: VERSION, indices, hash: coveredHash(messages, indices), summary };
      if (dir) writeJsonAtomic(dir, 'compaction.json', cache);
    }
    return {
      context: compactedContext,
      key: JSON.stringify([modelKey(model), indices, summary]),
    };
  }

  async function* generate(
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
  ): AsyncGenerator<AssistantMessageEvent> {
    const signal = options?.signal;
    const { model: selected, thinking } = summaryModel(models, model);
    let prepared = await prepare(context, model, selected, thinking, signal, false);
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
          const forced = await prepare(context, model, selected, thinking, signal, true);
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
