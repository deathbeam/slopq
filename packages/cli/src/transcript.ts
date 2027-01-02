// Served to the browser as /transcript.js, so this file has no runtime imports.

import type { ImageContent, TextContent, Usage } from '@earendil-works/pi-ai';

import type {
  LiveBlock,
  Sender,
  SessionEvent,
  SessionMessage,
  SessionState,
  TranscriptUpdate,
  StoredAssistantMessage,
  StoredUserMessage,
} from './session.ts';

const maxPreview = 640;

type RowType = 'tool' | 'thinking' | 'notice' | 'queued';

export interface RowArg {
  key: string;
  text: string;
  format: 'text' | 'pre';
}

export interface ChatImage {
  mimeType: string;
  /** Stored file name under the state images directory, when the message came from disk. */
  file?: string;
  /** Inline base64 data, or null when the transport strips it (GUI SSE). */
  data?: string | null;
}

/** One conversation row. It carries facts only; each UI picks icons, colours and words. */
export interface RowItem {
  kind: 'row';
  id: string;
  type: RowType;
  status: 'running' | 'done' | 'failed' | 'queued';
  name: string;
  preview: string;
  /** Undefined when the row has nothing to open. */
  body?: { args?: RowArg[]; output?: string; text?: string };
  images?: ChatImage[];
  /** Unix time in milliseconds when the work started, when the log recorded it. */
  startedAt?: number;
  /** Total time in milliseconds once known. */
  durationMs?: number;
  sender?: Sender;
}

export interface UserItem {
  kind: 'user';
  id: string;
  text: string;
  sender?: Sender;
  images?: ChatImage[];
}

export interface AnswerItem {
  kind: 'answer';
  id: string;
  text: string;
}

export interface DividerItem {
  kind: 'divider';
  id: string;
  text: string;
}

export type ChatItem = RowItem | UserItem | AnswerItem | DividerItem;

export interface ContextUsage {
  tokens: number;
  window: number;
}

export interface CacheUsage {
  ratio: number;
  tokens: number;
}

type UsageTone = 'ok' | 'running' | 'error';

interface UsageMeter {
  percent: number;
  tone: UsageTone;
}

interface UsageSegment {
  before: string;
  value: string;
  tone: UsageTone;
  after: string;
  label: string;
}

interface TokenTotals {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Shown timing: TTFT of the last successful response and the current turn's average speed. */
interface TranscriptTiming {
  firstTokenMs: number;
  tokensPerSecond?: number;
}

/** What to draw, in order; queued prompts come last. */
export interface Transcript {
  readonly items: readonly ChatItem[];
  readonly usage: { context?: ContextUsage; cache?: CacheUsage; timing?: TranscriptTiming };
  readonly state?: SessionState;
  /** Applies one update from `slopq.logs`. Returns whether something to draw changed. */
  apply(update: TranscriptUpdate): boolean;
}

interface State {
  items: ChatItem[];
  eventTools: Map<string, RowItem>;
  savedTools: Map<string, RowItem>;
  openNotices: Map<string, RowItem>;
  userRequests: Map<string, UserItem>;
  nextId: number;
  usage: { context?: ContextUsage; cache?: CacheUsage; timing?: TranscriptTiming };
  totals: TokenTotals;
  turn: { runId?: string; output: number; generationMs: number };
  queued: RowItem[];
  saved: Set<string>;
  live: Map<string, LiveBlock>;
  sessionState?: SessionState;
}

type QueuedPrompt = Extract<TranscriptUpdate, { type: 'queued' }>['prompts'][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyArg(value: unknown) {
  if (value == null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

function nextItemId(state: State, prefix: string) {
  return `${prefix}-${state.nextId++}`;
}

function oneLine(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

function pushItem<T extends ChatItem>(state: State, item: T) {
  state.items.push(item);
  return item;
}

function findRow(state: State, id: string) {
  return state.items.find((item): item is RowItem => item.kind === 'row' && item.id === id);
}

function imagesOf(content: readonly (TextContent | ImageContent)[]) {
  return content
    .filter((block): block is ImageContent & { file?: string } => block.type === 'image')
    .map(({ mimeType, data, file }) => ({
      mimeType,
      ...(file === undefined ? {} : { file }),
      ...(data === undefined ? {} : { data }),
    }));
}

function argText(value: unknown, indent?: number) {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, indent) ?? String(value));
}

function formatToolArgs(input: unknown) {
  const args = input == null ? undefined : isRecord(input) ? input : { value: input };
  const parts: RowArg[] = [];
  const preview: string[] = [];
  if (isRecord(args)) {
    const entries = Object.entries(args);
    entries.sort(([a], [b]) => Number(b === 'description') - Number(a === 'description'));
    for (const [key, value] of entries) {
      if (emptyArg(value)) continue;
      const items = Array.isArray(value) ? value : [value];
      const text =
        items.length === 1
          ? argText(items[0], 2)
          : items.map((item) => `- ${argText(item)}`).join('\n');
      parts.push({
        key,
        text,
        format: items.every((item) => typeof item === 'string') ? 'text' : 'pre',
      });
      const shown = items.map((item) => argText(item)).join(', ');
      preview.push(key === 'description' && typeof value === 'string' ? shown.trim() : shown);
    }
  }
  return {
    args: parts,
    preview: shortenText(preview.join(' · ').replace(/\s+/g, ' '), maxPreview),
  };
}

function setToolCall(item: RowItem, name: string, args: unknown) {
  const before = JSON.stringify([item.name, item.preview, item.body?.args]);
  item.name = name || item.name || 'tool';
  const formatted = formatToolArgs(args);
  item.preview = formatted.preview;
  bodyOf(item, { args: formatted.args });
  return before !== JSON.stringify([item.name, item.preview, item.body?.args]);
}

function bodyOf(item: RowItem, patch: { args?: RowArg[]; output?: string; text?: string }) {
  const body = { ...item.body, ...patch };
  if (body.output) body.output = body.output.trimEnd();
  if (body.text) body.text = body.text.trimEnd();
  if (!body.args?.length) delete body.args;
  if (!body.output) delete body.output;
  if (!body.text) delete body.text;
  item.body = body.args || body.output || body.text ? body : undefined;
}

function row(
  state: State,
  type: RowType,
  fields: Pick<RowItem, 'status'> & Partial<Omit<RowItem, 'kind' | 'id' | 'type' | 'status'>>,
): RowItem {
  const { name = '', ...rest } = fields;
  return {
    kind: 'row',
    type,
    id: nextItemId(state, type),
    name: type === 'tool' ? name : name.toLowerCase(),
    preview: '',
    ...rest,
  };
}

function userItem(state: State, requestId: string) {
  let item = state.userRequests.get(requestId);
  if (!item) {
    item = { kind: 'user', id: userItemId(requestId), text: '' };
    state.userRequests.set(requestId, item);
  }
  return item;
}

function settleUser(state: State, requestId: string, item: UserItem) {
  // Saved user messages always have text or a sender, so neither means the message has not arrived.
  if ((!item.text && !item.sender) || !state.items.includes(item)) return;
  state.queued = state.queued.filter((queued) => queued.id !== userItemId(requestId));
}

function messageText(content: string | readonly (TextContent | { type: string })[]) {
  return typeof content === 'string'
    ? content
    : content
        .filter((block): block is TextContent => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
}

function eventTool(state: State, id: string, name: string) {
  const item =
    state.eventTools.get(id) ??
    state.savedTools.get(id) ??
    pushItem(state, row(state, 'tool', { name: name || 'tool', status: 'running' }));
  state.eventTools.set(id, item);
  item.name = name || item.name || 'tool';
  return item;
}

function noticeRow(
  state: State,
  title: string,
  text: string,
  status: RowItem['status'],
  time: number | undefined,
) {
  const shown = text.trimEnd();
  return pushItem(
    state,
    row(state, 'notice', {
      name: title,
      preview: oneLine(text),
      status,
      ...(shown ? { body: { text: shown } } : {}),
      ...(status === 'running' && time !== undefined ? { startedAt: time } : {}),
    }),
  );
}

function settleRow(item: RowItem, status: RowItem['status'], time: number | undefined) {
  const duration =
    time !== undefined && item.startedAt !== undefined && item.durationMs === undefined
      ? Math.max(0, time - item.startedAt)
      : item.durationMs;
  const changed = item.status !== status || item.durationMs !== duration;
  item.status = status;
  if (duration !== undefined) item.durationMs = duration;
  return changed;
}

function settleNotices(state: State, time: number | undefined) {
  for (const item of state.openNotices.values()) settleRow(item, 'failed', time);
  state.openNotices.clear();
}

function settleStopped(state: State, time: number | undefined, output = 'Run failed') {
  let changed = false;
  for (const item of state.items) {
    if (item.kind !== 'row' || item.status !== 'running') continue;
    if (item.type === 'tool' && !item.body?.output) bodyOf(item, { output });
    settleRow(item, 'failed', time);
    changed = true;
  }
  state.openNotices.clear();
  return changed;
}

function settleUnfinished(state: State, time: number | undefined, output?: string) {
  const settled = settleStopped(state, time, output);
  return dropLive(state) || settled;
}

function thinkingPreview(text: string) {
  return oneLine(shortenText(text.trimStart(), maxPreview));
}

function queuedRow(prompt: QueuedPrompt): RowItem {
  const shown = prompt.text.trimEnd();
  return {
    kind: 'row',
    id: userItemId(prompt.id),
    type: 'queued',
    status: 'queued',
    name: '',
    preview: oneLine(prompt.text),
    ...(shown ? { body: { text: shown } } : {}),
    ...(prompt.sender ? { sender: prompt.sender } : {}),
  };
}

function applyAssistantMessage(state: State, message: StoredAssistantMessage) {
  if (state.turn.runId !== message.runId)
    state.turn = { runId: message.runId, output: 0, generationMs: 0 };
  if (message.timing) {
    if (message.timing.generationMs !== undefined) {
      state.turn.output += message.usage?.output ?? 0;
      state.turn.generationMs += message.timing.generationMs;
    }
    const tokensPerSecond =
      state.turn.output > 0 && state.turn.generationMs > 0
        ? state.turn.output / (state.turn.generationMs / 1000)
        : undefined;
    state.usage.timing = {
      firstTokenMs: message.timing.firstTokenMs,
      ...(tokensPerSecond === undefined ? {} : { tokensPerSecond }),
    };
  }
  updateUsage(state, message.usage, message.contextWindow);
  const blocks = message.content;
  const aborted = message.stopReason === 'error' || message.stopReason === 'aborted';
  const messageId = message.id;
  for (const [index, call] of blocks.entries()) {
    if (call.type !== 'toolCall') continue;
    const id = messageId ? blockId(messageId, index) : '';
    if (id) {
      state.saved.add(id);
      state.live.delete(id);
    }
    if (aborted) {
      const item = id ? findRow(state, id) : undefined;
      if (!item) continue;
      setToolCall(item, call.name, call.arguments);
      bodyOf(item, { output: 'Not run' });
      settleRow(item, 'failed', undefined);
      continue;
    }
    let item = id ? findRow(state, id) : undefined;
    item ??= state.eventTools.get(call.id);
    item ??= pushItem(state, {
      ...row(state, 'tool', { name: 'tool', status: 'done' }),
      ...(id ? { id } : {}),
    });
    state.savedTools.set(call.id, item);
    setToolCall(item, call.name, call.arguments);
  }
  if (!messageId) return;
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'thinking' && block.type !== 'text') continue;
    const id = blockId(messageId, index);
    state.saved.add(id);
    state.live.delete(id);
    const text = block.type === 'thinking' ? (block.redacted ? '' : block.thinking) : block.text;
    if (text.trim()) setBlockText(state, id, text, block.type === 'thinking');
  }
}

function applyEvent(state: State, event: SessionEvent) {
  const type = event.type;
  const time = event.time;
  switch (type) {
    case 'text_start': {
      if (!state.items.some((item) => item.kind === 'answer' && item.id === event.id))
        pushItem(state, { kind: 'answer', id: event.id, text: '' });
      fillLive(state, event.id);
      break;
    }
    case 'toolcall_start': {
      const item =
        findRow(state, event.id) ??
        pushItem(state, {
          ...row(state, 'tool', { name: event.toolName || 'tool', status: 'running' }),
          id: event.id,
        });
      item.name = event.toolName || item.name || 'tool';
      if (time !== undefined) item.startedAt ??= time;
      state.eventTools.set(event.toolCallId, item);
      fillLive(state, event.id);
      break;
    }
    case 'thinking_start': {
      const item =
        findRow(state, event.id) ??
        pushItem(state, {
          ...row(state, 'thinking', { name: 'Thinking', status: 'running' }),
          id: event.id,
        });
      if (time !== undefined) item.startedAt ??= time;
      fillLive(state, event.id);
      break;
    }
    case 'thinking_end': {
      const item = findRow(state, event.id);
      if (item) settleRow(item, 'done', time);
      break;
    }
    case 'user': {
      const item = userItem(state, event.requestId);
      pushItem(state, item);
      settleUser(state, event.requestId, item);
      break;
    }
    case 'tool_execution_start': {
      const item = eventTool(state, event.toolCallId, event.toolName);
      item.status = 'running';
      if (time !== undefined) item.startedAt = time;
      break;
    }
    case 'tool_execution_end': {
      const item = eventTool(state, event.toolCallId, event.toolName);
      if (event.isError) bodyOf(item, { output: event.error || 'Tool failed' });
      settleRow(item, event.isError ? 'failed' : 'done', time);
      break;
    }
    case 'error': {
      if (event.runId) settleUnfinished(state, time, event.message || 'Run failed');
      else settleNotices(state, time);
      noticeRow(state, 'error', event.message ?? 'Unknown error', 'failed', time);
      break;
    }
    case 'assistant_end': {
      if (event.stopReason === 'error' || event.stopReason === 'aborted')
        settleNotices(state, time);
      break;
    }
    case 'cancel': {
      settleNotices(state, time);
      pushItem(state, { kind: 'divider', id: nextItemId(state, 'divider'), text: '[cancelled]' });
      break;
    }
    case 'notice': {
      const noticeId = event.id || '';
      const status = !noticeId && event.state === 'running' ? 'done' : event.state;
      let item = noticeId ? state.openNotices.get(noticeId) : undefined;
      if (noticeId && status !== 'running') state.openNotices.delete(noticeId);
      if (!item) {
        item = noticeRow(state, event.title, event.text, status, time);
        if (noticeId && status === 'running') state.openNotices.set(noticeId, item);
        break;
      }
      item.name = event.title.toLowerCase();
      item.preview = oneLine(event.text);
      bodyOf(item, { text: event.text });
      if (status === 'running') {
        if (item.startedAt === undefined && time !== undefined) item.startedAt = time;
        item.status = status;
      } else {
        settleRow(item, status, time);
      }
      break;
    }
    case 'run_end':
      settleStopped(state, time);
      break;
    case 'run_start':
      settleNotices(state, time);
      break;
    case 'clear': {
      settleNotices(state, time);
      delete state.usage.context;
      delete state.usage.cache;
      delete state.usage.timing;
      state.totals = { input: 0, cacheRead: 0, cacheWrite: 0 };
      state.turn = { output: 0, generationMs: 0 };
      for (const item of state.items)
        if (item.kind === 'row' && item.status === 'running') settleRow(item, 'done', time);
      state.eventTools = new Map();
      state.savedTools = new Map();
      state.saved = new Set();
      state.live = new Map();
      state.userRequests = new Map();
      pushItem(state, {
        kind: 'divider',
        id: nextItemId(state, 'divider'),
        text: '[cleared]',
      });
      break;
    }
  }
}

function applyUserMessage(state: State, message: StoredUserMessage) {
  const requestId = message.requestId;
  if (!requestId) return;
  const item = userItem(state, requestId);
  item.text = messageText(message.content);
  if (message.sender) item.sender = message.sender;
  const images = typeof message.content === 'string' ? [] : imagesOf(message.content);
  if (images.length) item.images = images;
  settleUser(state, requestId, item);
}

function applyMessage(state: State, message: SessionMessage) {
  if (message.role === 'user') return applyUserMessage(state, message);
  if (message.role === 'assistant') return applyAssistantMessage(state, message);
  const item =
    state.savedTools.get(message.toolCallId) ??
    state.eventTools.get(message.toolCallId) ??
    pushItem(state, row(state, 'tool', { name: 'tool', status: 'done' }));
  const text = messageText(message.content);
  if (text) bodyOf(item, { output: text });
  const images = imagesOf(message.content);
  if (images.length) item.images = images;
  item.status = message.isError || item.status === 'failed' ? 'failed' : 'done';
  if (message.durationMs !== undefined) item.durationMs = message.durationMs;
}

function setBlockText(state: State, id: string, text: string, done = false) {
  const item = state.items.find((entry) => entry.id === id);
  if (item?.kind === 'answer') {
    if (item.text === text) return false;
    item.text = text;
    return true;
  }
  if (item?.kind !== 'row' || item.type !== 'thinking') return false;
  const shown = text.trimEnd();
  const changed = item.body?.text !== shown || (done && item.status !== 'done');
  if (item.body?.text !== shown) {
    item.preview = thinkingPreview(shown);
    bodyOf(item, { text: shown });
  }
  if (done) item.status = 'done';
  return changed;
}

function fillLive(state: State, id: string) {
  const block = state.live.get(id);
  if (!block) return false;
  if ('text' in block) return setBlockText(state, id, block.text);
  const item = findRow(state, id);
  return item?.type === 'tool' ? setToolCall(item, block.name, block.arguments) : false;
}

function applyLive(state: State, update: Extract<TranscriptUpdate, { type: 'live' }>) {
  let changed = false;
  for (const block of update.blocks) {
    if (!block.id || state.saved.has(block.id)) continue;
    if ('text' in block ? !block.text.trim() : !block.name) continue;
    state.live.set(block.id, block);
    changed = fillLive(state, block.id) || changed;
  }
  return changed;
}

function dropLive(state: State) {
  let changed = false;
  for (const [id, block] of state.live) {
    if ('text' in block) {
      changed = setBlockText(state, id, '') || changed;
      continue;
    }
    const item = findRow(state, id);
    if (!item || item.type !== 'tool') continue;
    if (item.preview || item.body?.args) changed = true;
    item.preview = '';
    bodyOf(item, { args: [] });
  }
  state.live.clear();
  return changed;
}

function promptTokens(usage: Pick<Usage, 'input' | 'cacheRead' | 'cacheWrite'>) {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function contextUsage(usage: Usage, contextWindow: number | undefined): ContextUsage | undefined {
  const prompt = promptTokens(usage);
  if (prompt <= 0 || contextWindow === undefined || contextWindow <= 0) return undefined;
  return { tokens: prompt + usage.output, window: contextWindow };
}

function cacheUsage(totals: TokenTotals): CacheUsage | undefined {
  const prompt = promptTokens(totals);
  if (prompt <= 0 || !(totals.cacheRead > 0 || totals.cacheWrite > 0)) return undefined;
  return { ratio: totals.cacheRead / prompt, tokens: totals.cacheRead };
}

function updateUsage(state: State, usage: Usage | undefined, contextWindow?: number) {
  if (!usage || promptTokens(usage) <= 0) return;
  const context = contextUsage(usage, contextWindow);
  if (context) state.usage.context = context;
  else delete state.usage.context;
  state.totals.input += usage.input;
  state.totals.cacheRead += usage.cacheRead;
  state.totals.cacheWrite += usage.cacheWrite;
  const cache = cacheUsage(state.totals);
  if (cache) state.usage.cache = cache;
  else delete state.usage.cache;
}

function applyUpdate(state: State, update: TranscriptUpdate) {
  if (update.type === 'event') {
    applyEvent(state, update.event);
    return true;
  }
  if (update.type === 'message') {
    applyMessage(state, update.message);
    return true;
  }
  if (update.type === 'live') return applyLive(state, update);
  if (update.type === 'queued') {
    const queued = update.prompts.map(queuedRow);
    if (JSON.stringify(queued) === JSON.stringify(state.queued)) return false;
    state.queued = queued;
    return true;
  }
  if (update.type === 'state') {
    const changed = state.sessionState !== update.state;
    state.sessionState = update.state;
    const settled =
      (update.state === 'error' || update.state === 'killed') && settleUnfinished(state, undefined);
    return changed || settled;
  }
  return false;
}

function imagePlaceholder(number: number) {
  return `[image ${number}]`;
}

function usageMeter(usage: ContextUsage | CacheUsage): UsageMeter {
  if ('ratio' in usage) {
    const percent = Math.round(usage.ratio * 100);
    return { percent, tone: percent >= 90 ? 'ok' : percent >= 75 ? 'running' : 'error' };
  }
  const percent = Math.round((usage.tokens / usage.window) * 100);
  return { percent, tone: percent > 90 ? 'error' : percent > 70 ? 'running' : 'ok' };
}

/** Saved assistant block id shared by live events and search matches. */
export function blockId(messageId: string, contentIndex: number) {
  return `${messageId}:${contentIndex}`;
}

/** Stable user message id shared with search matches. */
export function userItemId(requestId: string) {
  return `user:${requestId}`;
}

/** Shortens text to at most `max` code points, ending with `…` when it cuts. */
export function shortenText(text: string, max: number) {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  const chars = Array.from(text.slice(0, 2 * max + 1));
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

export function createTranscript(): Transcript {
  const state: State = {
    items: [],
    eventTools: new Map(),
    savedTools: new Map(),
    openNotices: new Map(),
    userRequests: new Map(),
    nextId: 1,
    usage: {},
    totals: { input: 0, cacheRead: 0, cacheWrite: 0 },
    turn: { output: 0, generationMs: 0 },
    queued: [],
    saved: new Set(),
    live: new Map(),
  };
  return {
    get items() {
      return [
        ...state.items.filter((item) => {
          if (item.kind === 'row' && item.type === 'thinking')
            return item.status === 'running' || Boolean(item.preview);
          if (item.kind === 'user') return Boolean(item.text || item.sender);
          return item.kind !== 'answer' || Boolean(item.text);
        }),
        ...state.queued,
      ];
    },
    get usage() {
      return state.usage;
    },
    get state() {
      return state.sessionState;
    },
    apply(update) {
      return applyUpdate(state, update);
    },
  };
}

/** Stores an image under the next number and returns its placeholder text. */
export function addImage<T>(images: Map<number, T>, image: T) {
  const number = images.size + 1;
  images.set(number, image);
  return imagePlaceholder(number);
}

export function imagesInText<T>(text: string, images: ReadonlyMap<number, T>): T[] {
  return [...images]
    .filter(([number]) => text.includes(imagePlaceholder(number)))
    .map(([, image]) => image);
}

/** User and worker messages and dividers end the current agent turn. */
export function isTurnBoundary(item: ChatItem): item is UserItem | DividerItem {
  return item.kind === 'user' || item.kind === 'divider';
}

/** Total time of a finished row, or elapsed time of a running one. Undefined when times are unknown. */
export function rowDuration(row: RowItem, now: number): number | undefined {
  if (row.durationMs !== undefined) return row.durationMs;
  if (row.status !== 'running' || row.startedAt === undefined) return undefined;
  return Math.max(0, now - row.startedAt);
}

export function formatDuration(ms: number | undefined) {
  if (ms === undefined) return '';
  return ms < 1000 ? `${Math.max(1, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function formatTokens(count: number) {
  if (count < 1000) return String(count);
  if (count < 10000) return `${Number((count / 1000).toFixed(1))}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${Number((count / 1000000).toFixed(1))}M`;
  if (count < 1000000000) return `${Math.round(count / 1000000)}M`;
  return `${Number((count / 1000000000).toFixed(1))}B`;
}

export function usageSegments(usage: Transcript['usage']): UsageSegment[] {
  const segments: UsageSegment[] = [];
  const { context, cache, timing } = usage;
  if (context && context.tokens >= 0 && context.window > 0) {
    const meter = usageMeter(context);
    const tokens = formatTokens(context.tokens);
    const window = formatTokens(context.window);
    segments.push({
      before: `CTX ${tokens}/${window} `,
      value: `${meter.percent}%`,
      tone: meter.tone,
      after: '',
      label: `Context usage ${tokens} of ${window} tokens (${meter.percent}%)`,
    });
  }
  if (cache) {
    const meter = usageMeter(cache);
    const tokens = formatTokens(cache.tokens);
    segments.push({
      before: `CACHE ${tokens} `,
      value: `${meter.percent}%`,
      tone: meter.tone,
      after: '',
      label: `Cached ${tokens} tokens (${meter.percent}% cache hit rate)`,
    });
  }
  if (timing) {
    const { firstTokenMs, tokensPerSecond } = timing;
    const ttft = formatDuration(firstTokenMs);
    segments.push({
      before: '',
      value: ttft,
      tone: firstTokenMs <= 2000 ? 'ok' : firstTokenMs <= 5000 ? 'running' : 'error',
      after: ' TTFT',
      label: `Last response time to first token ${ttft}`,
    });
    if (tokensPerSecond !== undefined) {
      const rate =
        tokensPerSecond < 10 ? tokensPerSecond.toFixed(1) : String(Math.round(tokensPerSecond));
      segments.push({
        before: '',
        value: rate,
        tone: tokensPerSecond >= 80 ? 'ok' : tokensPerSecond >= 30 ? 'running' : 'error',
        after: ' TOK/S',
        label: `Turn average ${rate} tokens per second`,
      });
    }
  }
  return segments;
}

/** Display name for a message sender: "You", a session's agent name, or a fallback. */
export function senderName(
  sender: Sender | undefined,
  agentOf: (id: string) => string | undefined,
) {
  if (!sender) return 'You';
  return agentOf(sender.id) || (sender.reason === undefined ? 'parent' : 'worker');
}

/** Row label: `row()` lowercases non-tool names; queued rows show their lowercase sender. */
export function rowName(row: RowItem, agentOf: (id: string) => string | undefined) {
  if (row.type === 'queued') return senderName(row.sender, agentOf).toLowerCase();
  return row.name;
}
