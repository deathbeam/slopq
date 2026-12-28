import type { TestContext } from 'node:test';

import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type FauxProviderHandle,
  fauxAssistantMessage,
  lazyStream,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options';

import { builtins } from '../../packages/slopq/src/models.ts';
import { localHome } from './home.ts';

export type Call = {
  context: TranscriptContext;
  model: string;
  toolChoice: string | undefined;
  maxTokens: number | undefined;
  reasoning: SimpleStreamOptions['reasoning'];
  signal: AbortSignal | undefined;
  sessionId: string | undefined;
  disableContinuation: boolean | undefined;
  cacheRetention: string | undefined;
  maxRetries: number | undefined;
};

export function earlyError(message: string) {
  return fauxAssistantMessage([], { stopReason: 'error', errorMessage: message });
}

export function captureWarnings(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...parts: unknown[]) => lines.push(parts.join(' ')));
  return lines;
}

// Records each backoff. It ends at once, or never when `hang` is set.
export function mockBackoff(t: TestContext, hang = false, includeZero = false) {
  const delays: number[] = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms = 0) => {
    if (!includeZero && ms < 1000) return real(callback, ms);
    delays.push(ms);
    if (!hang) return real(callback, 0);
  });
  return delays;
}

export function streamHome(t: TestContext, providers: Provider[], settings?: unknown) {
  const h = localHome(t);
  if (settings !== undefined) h.settings(settings);
  t.mock.method(builtins, 'providers', () => providers);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected network request');
  });
  return h;
}

export function generatedStream(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
  generate: () => AsyncGenerator<AssistantMessageEvent>,
) {
  return lazyStream(model, async () => generate(), undefined, options?.signal);
}

export function script(
  faux: FauxProviderHandle,
  handler: (call: Call) => AssistantMessage | Promise<AssistantMessage>,
) {
  const calls: Call[] = [];
  function response(
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
    _state: unknown,
    model: Model<Api>,
  ) {
    const maxTokens =
      options?.maxTokens === undefined
        ? undefined
        : clampMaxTokensToContext(model, context, options.maxTokens);
    const current = {
      context: structuredClone(context),
      model: model.id,
      toolChoice: options?.toolChoice,
      maxTokens,
      reasoning: options?.reasoning,
      signal: options?.signal,
      sessionId: options?.sessionId,
      disableContinuation: options?.disableContinuation,
      cacheRetention: options?.cacheRetention,
      maxRetries: options?.maxRetries,
    };
    calls.push(current);
    faux.appendResponses([response]);
    return handler(current);
  }
  faux.setResponses([response]);
  return calls;
}
