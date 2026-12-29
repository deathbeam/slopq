import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  isContextOverflow,
  lazyStream,
  type Model,
  type ProviderResponse,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { sleep } from '@earendil-works/pi-ai/utils/sleep';

import { readSettings } from './config.ts';
import { hasContent, oneLine, sanitizeText } from './text.ts';

const DEFAULTS: RetrySettings = { maxRetries: 3, baseDelayMs: 2000, maxDelayMs: 60000 };

// pi-ai raises these before any request; lazyStream keeps only error.message, so no status or code arrives.
const PERMANENT = [
  /unknown[\s_-]*provider/i,
  /provider\s*is\s*not\s*configured/i,
  /no\s+(?:api\s*key|credentials)\b/i,
];

export type RetrySettings = {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

type TerminalEvent = Extract<AssistantMessageEvent, { type: 'done' } | { type: 'error' }>;

/** Terminal event of one attempt, whether it produced output, and its failure kind. */
export type AttemptEnd = {
  event: TerminalEvent;
  output: boolean;
  failure?: 'aborted' | 'overflow' | 'retryable' | 'permanent';
};

type ClassifiedError = AssistantMessage & { failure?: AttemptEnd['failure'] };

function isAborted(message: AssistantMessage, signal?: AbortSignal, reason?: string) {
  return signal?.aborted === true || reason === 'aborted' || message.stopReason === 'aborted';
}

// Prefixing matches pi-ai's generic retryable text, so its check rejects only its quota list.
function isRetryableText(message: AssistantMessage) {
  return isRetryableAssistantError({
    ...message,
    errorMessage: `provider returned error: ${message.errorMessage ?? ''}`,
  });
}

function isRetryableError(message: AssistantMessage) {
  return (
    !PERMANENT.some((pattern) => pattern.test(message.errorMessage ?? '')) &&
    isRetryableText(message)
  );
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

function failureOf(
  event: TerminalEvent,
  message: AssistantMessage,
  contextWindow: number,
  signal?: AbortSignal,
  status?: number,
): AttemptEnd['failure'] {
  if (isAborted(message, signal, event.reason)) return 'aborted';
  const classified = event.type === 'error' ? (message as ClassifiedError).failure : undefined;
  if (classified) return classified;
  if (
    (event.type === 'error' || event.reason === 'length') &&
    isContextOverflow(message, contextWindow)
  )
    return 'overflow';
  if (event.type !== 'error') return undefined;
  if (status === 413) return 'overflow';
  if (status !== undefined) {
    if (status === 429 || (status >= 200 && status < 400))
      return isRetryableText(message) ? 'retryable' : 'permanent';
    if (status >= 400 && status < 600)
      return status === 408 || status === 409 || status >= 500 ? 'retryable' : 'permanent';
  }
  return isRetryableError(message) ? 'retryable' : 'permanent';
}

export function readRetrySettings(
  settings: Record<string, unknown> = readSettings(),
): RetrySettings {
  const { retry } = settings;
  if (retry === undefined) return { ...DEFAULTS };
  if (!isRecord(retry)) throw new Error('Invalid settings: retry must be an object');
  const result = { ...DEFAULTS };
  for (const key of ['maxRetries', 'baseDelayMs', 'maxDelayMs'] as const) {
    const value = retry[key];
    if (value === undefined) continue;
    const valid =
      typeof value === 'number' &&
      (key === 'maxRetries'
        ? Number.isSafeInteger(value) && value >= 0
        : Number.isInteger(value) && value >= 0 && value <= 2_147_483_647);
    if (!valid) {
      const expectation =
        key === 'maxRetries'
          ? 'a non-negative integer'
          : 'an integer between 0 and 2147483647 inclusive';
      throw new Error(`Invalid settings: retry.${key} must be ${expectation}`);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Yields one attempt's events, holding events without output until real output arrives. `contextWindow`
 * and `signal` classify the terminal `done` or `error` event, which is passed to `onEnd`. Returning true
 * from `onEnd` drops the attempt: the held events are discarded and the terminal event is not yielded.
 * `responseStatus` supplies the status of the attempt's last HTTP response, when there was one.
 * Returns true only when the attempt was dropped.
 */
export async function* attemptStream(
  stream: AsyncIterable<AssistantMessageEvent>,
  contextWindow: number,
  signal: AbortSignal | undefined,
  onEnd: (end: AttemptEnd) => boolean | Promise<boolean>,
  responseStatus?: () => number | undefined,
): AsyncGenerator<AssistantMessageEvent, boolean> {
  const pending: AssistantMessageEvent[] = [];
  let output = false;
  for await (const event of stream) {
    if (event.type === 'done' || event.type === 'error') {
      const message = event.type === 'done' ? event.message : event.error;
      const end: AttemptEnd = {
        event,
        output: output || hasOutput(message),
        failure: failureOf(event, message, contextWindow, signal, responseStatus?.()),
      };
      if (await onEnd(end)) return true;
      if (!output) {
        output = true;
        yield* pending.splice(0);
      }
      yield event;
      return false;
    }
    if (!output && emptyEvent(event)) {
      pending.push(event);
      continue;
    }
    output = true;
    yield* pending.splice(0);
    yield event;
  }
  yield* pending;
  return false;
}

/**
 * Streams a request with retries. Retries a retryable error up to `settings.maxRetries` times with
 * exponential backoff, stopping when an attempt produced output or was aborted. On a pre-output context
 * overflow it calls `onOverflow` with the error message; returning true drops the attempt and re-requests.
 * `request` receives options with `maxRetries: 0`. `settings` defaults to the `retry` settings. Each retry
 * of a retryable error prints one sanitized line to stderr.
 */
export function streamWithRetry(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
  request: (options: SimpleStreamOptions) => AssistantMessageEventStream,
  onOverflow?: (message: AssistantMessage) => Promise<boolean>,
  settings: RetrySettings = readRetrySettings(),
) {
  const signal = options?.signal;
  async function* generate(): AsyncGenerator<AssistantMessageEvent> {
    let attempt = 0;
    let delayMs = Math.min(settings.baseDelayMs, settings.maxDelayMs);
    for (;;) {
      signal?.throwIfAborted();
      let status: number | undefined;
      async function onResponse(response: ProviderResponse, responseModel: Model<Api>) {
        status = response.status;
        await options?.onResponse?.(response, responseModel);
      }
      const stream = lazyStream(
        model,
        async () => request({ ...options, maxRetries: 0, onResponse }),
        undefined,
        signal,
      );
      const dropped = yield* attemptStream(
        stream,
        model.contextWindow,
        signal,
        async (end) => {
          const { event } = end;
          const message = event.type === 'done' ? event.message : event.error;
          // The classification is only for this retry decision, not for saved messages.
          if (event.type === 'error') delete (message as ClassifiedError).failure;
          if (end.output || end.failure === 'aborted') return false;
          if (end.failure === 'overflow' && (await onOverflow?.(message))) return true;
          if (end.failure === 'retryable' && attempt < settings.maxRetries) {
            attempt++;
            const currentDelay = delayMs;
            delayMs = Math.min(delayMs * 2, settings.maxDelayMs);
            const detail = sanitizeText(oneLine(message.errorMessage || 'Unknown error'));
            console.error(
              `slopq: retry attempt ${attempt}/${settings.maxRetries} in ${currentDelay}ms:`,
              detail,
            );
            await sleep(currentDelay, signal ?? new AbortController().signal);
            return true;
          }
          return false;
        },
        () => status,
      );
      if (!dropped) return;
    }
  }
  return lazyStream(model, async () => generate(), undefined, signal);
}
