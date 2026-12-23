import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  isContextOverflow,
  lazyStream,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { readSettings } from './config.ts';
import { hasContent, oneLine, sanitizeText } from './text.ts';

export type RetrySettings = {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

const DEFAULTS: RetrySettings = { maxRetries: 3, baseDelayMs: 2000, maxDelayMs: 60000 };
const ABORTED = /\bThis operation was aborted\b/i;
const PERMANENT = [
  /(?:invalid|incorrect)[\s_-]*api[\s_-]*key/i,
  /invalid[\s_-]*authentication/i,
  /\bunauthori[sz]ed\b/i,
  /api[\s_-]*key[\s_-]*(?:not[\s_-]*found|missing|revoked)/i,
  /api[\s_-]*key[\s_-]*must[\s_-]*not[\s_-]*be[\s_-]*empty/i,
  /model[\s_-]*not[\s_-]*found/i,
  /unknown[\s_-]*model/i,
  /no[\s_-]*such[\s_-]*model/i,
  /model[\s_-]*does[\s_-]*not[\s_-]*exist/i,
  /unsupported[\s_-]*model/i,
  /unknown[\s_-]*provider/i,
  /provider\s*is\s*not\s*configured/i,
  /no\s+(?:api\s*key|credentials)\b/i,
  /missing\s*credentials/i,
  /no\s*available\s*members/i,
  /invalid\s*credential\s*store/i,
  /invalid\s*oauth\s*credential/i,
  /cannot continue from message role/i,
  /claude_code_version_too_old/i,
];
const comboRetries = new WeakSet<AssistantMessage>();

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

export function markComboRetryable(message: AssistantMessage) {
  comboRetries.add(message);
}

export function isAborted(message: AssistantMessage, signal?: AbortSignal, reason?: string) {
  return (
    signal?.aborted === true ||
    reason === 'aborted' ||
    message.stopReason === 'aborted' ||
    ABORTED.test(message.errorMessage ?? '')
  );
}

export function isRetryableError(
  message: AssistantMessage,
  contextWindow: number,
  signal?: AbortSignal,
) {
  if (isAborted(message, signal) || message.stopReason !== 'error') return false;
  const errorMessage = message.errorMessage ?? '';
  if (isContextOverflow(message, contextWindow)) return false;
  if (comboRetries.has(message)) return true;
  if (PERMANENT.some((pattern) => pattern.test(errorMessage))) return false;
  return isRetryableAssistantError({
    ...message,
    errorMessage: `provider returned error: ${errorMessage}`,
  });
}

export function hasOutput(message: AssistantMessage) {
  return message.usage.output > 0 || message.content.some(hasContent);
}

export function emptyEvent(event: AssistantMessageEvent) {
  return (
    'partial' in event &&
    !hasOutput(event.partial) &&
    !event.type.startsWith('toolcall') &&
    !('delta' in event && event.delta) &&
    !('content' in event && event.content)
  );
}

function wait(ms: number, signal: AbortSignal | undefined) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function streamWithRetry(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
  settings: RetrySettings,
  request: (options: SimpleStreamOptions) => AssistantMessageEventStream,
  onOverflow?: (message: AssistantMessage) => Promise<boolean>,
) {
  const signal = options?.signal;
  async function* generate(): AsyncGenerator<AssistantMessageEvent> {
    let attempt = 0;
    let delayMs = Math.min(settings.baseDelayMs, settings.maxDelayMs);
    for (;;) {
      signal?.throwIfAborted();
      const pending: AssistantMessageEvent[] = [];
      let output = false;
      let retry = false;
      const stream = lazyStream(
        model,
        async () => request({ ...options, maxRetries: 0 }),
        undefined,
        signal,
      );
      for await (const event of stream) {
        const terminal = event.type === 'done' || event.type === 'error';
        const message =
          event.type === 'done' ? event.message : event.type === 'error' ? event.error : undefined;
        if (
          terminal &&
          message &&
          !output &&
          !hasOutput(message) &&
          !isAborted(message, signal, event.reason)
        ) {
          const overflow =
            (event.type === 'error' || event.reason === 'length') &&
            isContextOverflow(message, model.contextWindow);
          if (overflow && (await onOverflow?.(message))) {
            retry = true;
            break;
          }
          if (
            event.type === 'error' &&
            attempt < settings.maxRetries &&
            isRetryableError(message, model.contextWindow, signal)
          ) {
            attempt++;
            const currentDelay = delayMs;
            delayMs = Math.min(delayMs * 2, settings.maxDelayMs);
            const detail = sanitizeText(oneLine(message.errorMessage || 'Unknown error'));
            console.error(
              `slopq: retry attempt ${attempt}/${settings.maxRetries} in ${currentDelay}ms:`,
              detail,
            );
            await wait(currentDelay, signal);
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
  return lazyStream(model, async () => generate(), undefined, signal);
}
