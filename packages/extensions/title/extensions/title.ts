import { type AssistantMessage, contentText, type Models } from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import {
  type ExtensionAPI,
  type ExtensionContext,
  oneLine,
  parseModel,
  readSettings,
  sanitizeText,
  shortenText,
  slopq,
} from '@slopq/cli';

const KEY = 'title';
const TIMEOUT_MS = 10000;
const MAX_PROMPT_CHARS = 2000;
const MAX_ANSWER_CHARS = 1000;
const MAX_TITLE_CHARS = 80;

function titleSettings(models: Models) {
  const { title } = readSettings();
  if (title === undefined) return undefined;
  if (!isRecord(title)) throw new Error('Invalid settings: title must be an object');
  const reference = title.model;
  if (reference === undefined) return undefined;
  if (typeof reference !== 'string')
    throw new Error('Invalid settings: title.model must be a string');
  const { model, thinking } = parseModel(reference);
  const slash = model.indexOf('/');
  const selected = models.getModel(model.slice(0, slash), model.slice(slash + 1));
  if (!selected) throw new Error(`Unknown title model: ${reference}`);
  return { model: selected, thinking };
}

function cleanTitle(value: string): string {
  const title = oneLine(value)
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'“”‘’`*_~#>-]+/, '')
    .replace(/[\s"'“”‘’`*_~.。]+$/, '');
  return shortenText(title, MAX_TITLE_CHARS);
}

function titleContext(ctx: ExtensionContext, answer: AssistantMessage) {
  const first = ctx.messages.find((message) => message.role === 'user');
  if (!first) return;
  const prompt = [
    "Write a short title for this conversation in the user's language.",
    'Use at most six words. No quotes, Markdown or full stop. Return only the title.',
    '',
    'User:',
    contentText(first.content).slice(0, MAX_PROMPT_CHARS),
    '',
    'Assistant:',
    contentText(answer.content).slice(0, MAX_ANSWER_CHARS),
  ].join('\n');
  return {
    messages: [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: prompt }],
        timestamp: Date.now(),
      },
    ],
  };
}

export default function register(api: ExtensionAPI) {
  api.on('messageEnd', async ({ message }, ctx) => {
    const id = ctx.session.id;
    if (
      message.role !== 'assistant' ||
      (message.stopReason !== 'stop' && message.stopReason !== 'length') ||
      message.content.some((block) => block.type === 'toolCall') ||
      !id ||
      ctx.session.parentId ||
      ctx.session.title ||
      ctx.data.get(KEY) !== undefined ||
      ctx.messages
        .slice(0, -1)
        .some(
          (earlier) =>
            earlier.role === 'assistant' &&
            (earlier.stopReason === 'stop' || earlier.stopReason === 'length'),
        )
    )
      return;
    ctx.data.set(KEY, true);
    let setting: ReturnType<typeof titleSettings>;
    try {
      setting = titleSettings(ctx.registry);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      ctx.notify({ title: 'Title', text: oneLine(text), state: 'failed' });
      console.error('slopq: title:', process.stderr.isTTY ? sanitizeText(text) : text);
      return;
    }
    try {
      let selected = setting?.model;
      if (!selected) {
        const { model: reference } = parseModel(ctx.session.model);
        const slash = reference.indexOf('/');
        selected = ctx.registry.getModel(reference.slice(0, slash), reference.slice(slash + 1));
      }
      const context = titleContext(ctx, message);
      if (!selected || !context) return;
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      const reply = await ctx.registry
        .streamSimple(selected, context, {
          reasoning: setting?.thinking === 'off' ? undefined : setting?.thinking,
          toolChoice: 'none',
          sessionId: id,
          disableContinuation: true,
          cacheRetention: 'none',
          signal,
        })
        .result();
      if (reply.stopReason !== 'stop') return;
      const title = cleanTitle(sanitizeText(contentText(reply.content)));
      if (!title) return;
      if ((await slopq.get(id)).title !== undefined) return;
      // shortcut: a person can set a title between this check and set; we accept that instead of compare-and-set.
      await slopq.set(id, { title });
    } catch {
      // A failed title call leaves the session untitled and must not fail the run.
    }
  });
}
