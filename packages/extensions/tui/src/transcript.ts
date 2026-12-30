import {
  type Component,
  getCapabilities,
  Image,
  Markdown,
  setCapabilityOverrides,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import { sanitizeText, type TranscriptUpdate } from '@slopq/cli';
import {
  createTranscript,
  formatDuration,
  isTurnBoundary,
  rowDuration,
  rowName,
  senderName,
  type AnswerItem,
  type ChatImage,
  type ChatItem,
  type DividerItem,
  type RowItem,
  type UserItem,
} from '@slopq/cli/transcript';

import { bold, createTheme } from './theme.ts';

// Display link destinations as text, never as terminal actions (even with PI_HYPERLINKS=1).
setCapabilityOverrides({ hyperlinks: false });

type Tone = ReturnType<typeof createTheme>['input'];
type AgentOf = (id: string) => string | undefined;
type ImageEntry = { data: string; mimeType: string; maxHeight: number; component: Image };

const MARGIN_X = 1;
const TICK_MS = 160;
const MAX_IMAGE_HEIGHT = 12;
const SPINNER = ['◐', '◓', '◑', '◒'] as const;

type ViewEnv = {
  theme: ReturnType<typeof createTheme>;
  agentOf: AgentOf;
  maxImageHeight: number;
};

function lineText(text: string) {
  return sanitizeText(text).replace(/\s+/g, ' ').trim();
}

function cleanText(text: string) {
  return sanitizeText(text).replaceAll('\u2028', '\n').replaceAll('\u2029', '\n');
}

function layout(width: number) {
  return {
    wrap: Math.max(1, width - 4),
    limit: width - 1,
    margin: ' ',
    usable: width - 2,
  };
}

function messageLayout(width: number) {
  return { indent: ' ', wrap: width - 2, limit: width - 1 };
}

function clamp(line: string, limit: number) {
  return visibleWidth(line) > limit ? truncateToWidth(line, limit, '') : line;
}

function cut(text: string, width: number) {
  return truncateToWidth(lineText(text), width, '…');
}

function padTinted(line: string, width: number, tone: Tone) {
  const clean = clamp(line, width);
  return tone.bg(clean + ' '.repeat(Math.max(0, width - visibleWidth(clean))));
}

function wrapLines(text: string, width: number) {
  return text.split('\n').flatMap((raw) => wrapTextWithAnsi(raw, width));
}

function ownRow(
  id: string,
  name: string,
  text: string,
  status: 'running' | 'done' | 'failed',
  extra: Pick<RowItem, 'startedAt' | 'durationMs'> = {},
): RowItem {
  return {
    kind: 'row',
    id,
    type: 'notice',
    status,
    name,
    ...(text ? { body: { text } } : {}),
    preview: text.replace(/\s+/g, ' ').trim(),
    ...extra,
  };
}

class View {
  item: ChatItem;
  open = false;
  frame = 0;
  elapsed?: number;
  top = 0;
  height = 1;
  markdown?: Markdown;
  markdownText = '';
  private lastStatus?: string;
  private lastStartedAt?: number;
  private imageEntries = new Map<number, ImageEntry>();
  private cache?: { key: readonly unknown[]; lines: readonly string[] };

  constructor(item: ChatItem) {
    this.item = item;
  }

  get row() {
    return this.item.kind === 'row' ? this.item : undefined;
  }

  get closed() {
    return Boolean(this.row && !this.row.images?.length && (!this.row.body || !this.open));
  }

  invalidate() {
    this.cache = undefined;
    this.markdown?.invalidate();
    for (const entry of this.imageEntries.values()) entry.component.invalidate();
  }

  private imageEntry(
    image: ChatImage,
    data: string,
    maxHeight: number,
    env: ViewEnv,
    index: number,
  ) {
    const previous = this.imageEntries.get(index);
    if (
      previous &&
      previous.data === data &&
      previous.mimeType === image.mimeType &&
      previous.maxHeight === maxHeight
    )
      return previous;
    const imageId =
      previous?.data === data && previous.mimeType === image.mimeType
        ? previous.component.getImageId()
        : undefined;
    const safeData = Buffer.from(data, 'base64').toString('base64');
    const mimeType = lineText(image.mimeType);
    // shortcut: Kitty needs PNG, so non-PNG images use pi-tui's text fallback unless a transcoder is registered.
    const component = new Image(
      safeData,
      mimeType,
      { fallbackColor: env.theme.quiet },
      {
        maxHeightCells: maxHeight,
        ...(imageId === undefined ? {} : { imageId }),
      },
    );
    return { data, mimeType: image.mimeType, maxHeight, component };
  }

  /** Image lines stay raw so the terminal protocol sequence is never wrapped, padded or tinted. */
  renderImages(images: readonly ChatImage[] | undefined, width: number, env: ViewEnv) {
    if (!images?.length) {
      this.imageEntries.clear();
      return [];
    }
    const entries = new Map<number, ImageEntry>();
    const lines: { line: string; raw: boolean }[] = [];
    const caps = getCapabilities();
    for (const [index, image] of images.entries()) {
      if (!image.data) continue;
      const entry = this.imageEntry(image, image.data, env.maxImageHeight, env, index);
      entries.set(index, entry);
      const rendered = entry.component.render(width);
      const raw = caps.images === 'iterm2' || entry.component.getImageId() !== undefined;
      for (const line of rendered) lines.push({ line, raw });
    }
    this.imageEntries = entries;
    return lines;
  }

  render(width: number, env: ViewEnv): readonly string[] {
    const item = this.item;
    if (item.kind === 'row') {
      if (item.status !== this.lastStatus) {
        this.open ||= Boolean(item.body && item.status === 'failed');
        this.lastStatus = item.status;
      }
      if (item.startedAt !== this.lastStartedAt) {
        this.lastStartedAt = item.startedAt;
        this.elapsed = item.status === 'running' ? rowDuration(item, Date.now()) : undefined;
      }
    }
    const key = viewKey(this, width);
    const cache = this.cache;
    if (
      cache &&
      cache.key.length === key.length &&
      cache.key.every((value, index) => Object.is(value, key[index]))
    )
      return cache.lines;
    const lines = drawView(this, width, env);
    this.cache = { key, lines };
    return lines;
  }
}

function markdown(view: View, text: string, env: ViewEnv, report = false) {
  const options = report ? { bgColor: env.theme.report.bg } : undefined;
  view.markdown ??= new Markdown('', 0, 0, env.theme.markdown, options);
  if (view.markdownText === text) return view.markdown;
  view.markdown.setText(text);
  view.markdownText = text;
  return view.markdown;
}

// Raw inputs only: views compare these before sanitizing or laying out text.
function viewKey(view: View, width: number): readonly unknown[] {
  const item = view.item;
  if (item.kind === 'row')
    return [
      width,
      view.open,
      view.frame,
      view.elapsed,
      item.type,
      item.status,
      item.name,
      item.preview,
      item.body,
      item.durationMs,
      item.startedAt,
      item.sender?.id,
      item.sender?.reason,
      item.images,
    ];
  if (item.kind === 'user')
    return [width, item.text, item.sender?.id, item.sender?.reason, item.images];
  return [width, item.text];
}

function drawView(view: View, width: number, env: ViewEnv): string[] {
  const item = view.item;
  if (item.kind === 'row') return drawRow(view, item, width, env);
  if (item.kind === 'user') return drawUser(view, item, width, env);
  if (item.kind === 'answer') return drawAnswer(view, item, width, env);
  return drawDivider(item, width, env);
}

function rowTone(item: RowItem, theme: ViewEnv['theme']) {
  if (item.status === 'running' || item.status === 'queued') return theme.pending.fg;
  if (item.status === 'failed') return theme.failure.fg;
  if (item.type === 'tool') return theme.success.fg;
  return item.type === 'thinking' ? theme.quiet : theme.report.fg;
}

function rowIcon(item: RowItem, frame: number) {
  if (item.status === 'failed') return '✗';
  if (item.type === 'queued') return '○';
  if (item.status === 'running') return SPINNER[frame % SPINNER.length]!;
  if (item.type === 'thinking') return '✻';
  return item.type === 'tool' ? '✓' : 'i';
}

function drawRow(view: View, item: RowItem, width: number, env: ViewEnv) {
  const theme = env.theme;
  const unfinished = item.status === 'running';
  const tone = rowTone(item, theme);
  const icon = rowIcon(item, view.frame);
  const time =
    item.type === 'queued' ? '' : formatDuration(unfinished ? view.elapsed : item.durationMs);
  const hasBody = Boolean(item.body);
  const arrow = hasBody ? (view.open ? '▾' : '▸') : ' ';
  const { margin, limit, usable } = layout(width);
  const arrowRight = theme.quiet(arrow);
  const padded = time.padStart(Math.max(6, visibleWidth(time)));
  const fitted = [padded, time].find((text) => visibleWidth(text) + 2 <= usable);
  const right = time && fitted ? `${theme.quiet(fitted)} ${arrowRight}` : arrowRight;
  const room = usable - visibleWidth(right);
  const gap = room >= 5 ? 2 : room >= 3 ? 1 : 0;
  const leftBudget = Math.max(0, room - gap);
  let left = '';
  if (leftBudget === 1) left = tone(icon);
  else if (leftBudget >= 2) {
    const nameBudget = leftBudget - 2;
    const name = cut(rowName(item, env.agentOf), Math.max(0, nameBudget));
    const previewBudget = nameBudget - visibleWidth(name) - 1;
    const preview =
      !view.open && name && previewBudget >= 1 ? cut(item.preview, previewBudget) : '';
    left = `${tone(icon)} ${name ? tone(bold(name)) : ''}${preview ? ` ${theme.quiet(preview)}` : ''}`;
  }
  const pad = ' '.repeat(Math.max(0, usable - visibleWidth(left) - visibleWidth(right)));
  const lines = [`${margin}${left}${pad}${right}`];
  for (const { line, raw } of view.renderImages(item.images, width, env))
    lines.push(raw ? line : clamp(`${margin}  ${line}`, limit));
  if (!view.open || !hasBody) return lines;
  lines.push(...drawBody(item, width, env));
  return lines;
}

function drawBody(item: RowItem, width: number, env: ViewEnv) {
  const { theme } = env;
  const { margin, limit, wrap: bodyWrap } = layout(width);
  const pipePrefix = `${margin}${theme.quiet('│')} `;
  const pipeOnly = `${margin}${theme.quiet('│')}`;
  const lines: string[] = [];
  const body = item.body;
  if (!body) return lines;
  function add(line: string) {
    lines.push(clamp(line, limit));
  }
  function addText(text: string, paint?: (line: string) => string) {
    const normalized = cleanText(text).replaceAll('\t', '  ').replace(/\s+$/u, '');
    if (!normalized) return;
    for (const raw of normalized.split('\n')) {
      if (!raw.trim()) {
        add(pipeOnly);
        continue;
      }
      for (const line of wrapTextWithAnsi(raw, bodyWrap))
        add(pipePrefix + (paint ? paint(line) : theme.quiet(line)));
    }
  }

  if (item.type !== 'tool') {
    if (body.text) addText(body.text);
    return lines;
  }
  const args = body.args ?? [];
  if (args.length === 1) addText(args[0]!.text);
  else if (args.length > 1) {
    const keyLimit = Math.max(1, Math.floor(bodyWrap / 3));
    const keys = args.map((arg) => lineText(arg.key));
    const keyWidth = Math.min(Math.max(...keys.map((key) => visibleWidth(key))), keyLimit);
    for (let index = 0; index < args.length; index++) {
      const key = keys[index]!;
      const value = cleanText(args[index]!.text).replaceAll('\t', '  ').replace(/\s+$/u, '');
      const available = bodyWrap - keyWidth - 2;
      const inline =
        visibleWidth(key) <= keyWidth &&
        !value.includes('\n') &&
        available >= 1 &&
        visibleWidth(value) <= available;
      if (inline) {
        add(
          `${pipePrefix}${bold(key)}${' '.repeat(keyWidth - visibleWidth(key) + 2)}${theme.quiet(value)}`,
        );
      } else {
        add(pipePrefix + bold(cut(key, bodyWrap)));
        addText(value);
      }
    }
  }

  if (body.output) {
    if (args.length > 0) add(pipeOnly);
    add(pipePrefix + bold('output'));
    addText(body.output, item.status === 'failed' ? theme.failure.fg : undefined);
  } else if (args.length === 0 && body.text) {
    addText(body.text);
  }
  return lines;
}

function drawUser(view: View, item: UserItem, width: number, env: ViewEnv) {
  const { theme } = env;
  const report = item.sender?.reason !== undefined;
  const tone = report ? theme.report : theme.input;
  const { indent, wrap: wrapWidth } = messageLayout(width);
  const name = cut(
    senderName(item.sender, env.agentOf).toLowerCase(),
    Math.max(1, width - indent.length - MARGIN_X),
  );
  const text = cleanText(item.text);
  const lines = [
    padTinted('', width, tone),
    padTinted(`${indent}${tone.fg(bold(name))}`, width, tone),
  ];
  if (report) {
    const right = tone.bg(' '.repeat(Math.max(0, width - indent.length - wrapWidth)));
    const left = tone.bg(indent);
    for (const line of markdown(view, text.trimEnd(), env, true).render(wrapWidth))
      lines.push(left + line + right);
  } else {
    for (const line of wrapLines(text.replaceAll('\t', '  '), wrapWidth))
      lines.push(padTinted(`${indent}${line}`, width, tone));
  }
  const images = view.renderImages(item.images, width, env);
  for (const { line, raw } of images)
    if (!raw) lines.push(padTinted(`${indent}${line}`, width, tone));
  lines.push(padTinted('', width, tone));
  for (const { line, raw } of images) if (raw) lines.push(line);
  return lines;
}

function drawAnswer(view: View, item: AnswerItem, width: number, env: ViewEnv) {
  const text = cleanText(item.text).trimEnd();
  const { indent, wrap, limit } = messageLayout(width);
  return markdown(view, text, env)
    .render(wrap)
    .map((line) => clamp(indent + line, limit));
}

function drawDivider(item: DividerItem, width: number, env: ViewEnv) {
  const { indent, limit } = messageLayout(width);
  return [clamp(`${indent}${env.theme.quiet(lineText(item.text))}`, limit)];
}

export class Transcript implements Component {
  readonly theme = createTheme();
  readonly state = createTranscript();
  onChange?: () => void;
  private env: ViewEnv;
  private views = new Map<string, View>();
  private commandRows: View[] = [];
  private nextOwnId = 0;
  private rendered: View[] = [];
  private frame = 0;
  private timer?: ReturnType<typeof setInterval>;
  private viewportTop = 0;
  private totalLines = 0;
  private agent: string;

  constructor(senderAgent?: AgentOf, agent = '') {
    this.env = {
      theme: this.theme,
      agentOf: senderAgent ?? (() => undefined),
      maxImageHeight: MAX_IMAGE_HEIGHT,
    };
    this.agent = agent;
  }

  setTerminalRows(rows: number) {
    const maxImageHeight = Math.max(1, Math.min(MAX_IMAGE_HEIGHT, rows));
    if (maxImageHeight === this.env.maxImageHeight) return;
    this.env = { ...this.env, maxImageHeight };
    this.invalidate();
  }

  get usageStats() {
    const { context, cache } = this.state.usage;
    return { context, cache: cache?.ratio, cacheTokens: cache?.tokens ?? 0 };
  }

  setAgent(agent: string) {
    if (this.agent === agent) return;
    this.agent = agent;
    this.invalidate();
  }

  apply(update: TranscriptUpdate): boolean {
    return this.state.apply(update);
  }

  error(message?: string) {
    this.commandView(
      ownRow(`tui-${++this.nextOwnId}`, 'error', message ?? 'Unknown error', 'failed'),
    );
  }

  private commandView(item: RowItem) {
    const view = new View(item);
    view.open = true;
    this.commandRows.push(view);
  }

  commandPending(command: string) {
    this.commandRows = [];
    this.commandView(
      ownRow(`cmd-${++this.nextOwnId}`, command, '', 'running', { startedAt: Date.now() }),
    );
  }

  commandOutput(command: string, output: string, error?: string) {
    const text = sanitizeText(output).trimEnd();
    const pending = this.commandRows.find((view) => view.row?.status === 'running');
    if (!text || !pending) this.commandRows = [];
    if (text && pending) {
      const startedAt = pending.row?.startedAt ?? Date.now();
      pending.item = ownRow(pending.item.id, command, text, 'done', {
        durationMs: Date.now() - startedAt,
      });
      pending.open = true;
    } else if (text) {
      this.commandView(ownRow(`cmd-${++this.nextOwnId}`, command, text, 'done'));
    }
    if (error !== undefined)
      this.commandView(ownRow(`cmd-${++this.nextOwnId}`, 'error', sanitizeText(error), 'failed'));
  }

  clearCommand() {
    if (this.commandRows.length === 0) return false;
    this.commandRows = [];
    return true;
  }

  toggle() {
    const rows = this.collect().filter((view) => view.row?.body);
    const open = rows.some((view) => !view.open);
    for (const row of rows) row.open = open;
  }

  invalidate() {
    for (const view of [...this.views.values(), ...this.commandRows]) view.invalidate();
  }

  setViewport(totalLines: number, terminalRows: number) {
    this.totalLines = totalLines;
    this.viewportTop = Math.max(0, totalLines - terminalRows);
    this.syncTimer();
  }

  stop() {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  tick(now = Date.now()) {
    const frame = ++this.frame;
    let changed = false;
    for (const view of this.rendered) {
      const row = this.live(view);
      if (!row) continue;
      view.frame = frame;
      if (row.startedAt !== undefined) view.elapsed = rowDuration(row, now);
      changed = true;
    }
    return changed;
  }

  private live(view: View) {
    const row = view.row;
    return row && row.status === 'running' && this.visible(view) ? row : undefined;
  }

  private visible(view: View) {
    return (
      this.totalLines > 0 && view.top + view.height > this.viewportTop && view.top < this.totalLines
    );
  }

  private syncTimer() {
    const live = this.rendered.some((view) => this.live(view));
    if (live && this.timer === undefined)
      this.timer = setInterval(() => {
        if (this.tick()) this.onChange?.();
      }, TICK_MS);
    else if (!live) this.stop();
  }

  private collect(): View[] {
    const views: View[] = [];
    const add = (item: ChatItem) => {
      let view = this.views.get(item.id);
      if (!view) {
        view = new View(item);
        this.views.set(item.id, view);
      }
      view.item = item;
      views.push(view);
    };
    for (const item of this.state.items) add(item);
    for (const view of this.commandRows) views.push(view);
    return views;
  }

  private startsTurn(view: View, previous: View | undefined) {
    const item = view.item;
    if (item.kind !== 'row' && item.kind !== 'answer') return false;
    if (item.kind === 'row' && item.type === 'queued') return false;
    if (this.commandRows.includes(view)) return false;
    return !previous || isTurnBoundary(previous.item);
  }

  render(width: number): readonly string[] {
    const views = this.collect();
    const lines: string[] = [];
    const rows: View[] = [];
    for (let index = 0; index < views.length; index++) {
      const view = views[index]!;
      const previous = views[index - 1];
      if (index > 0 && !(previous!.closed && view.closed)) lines.push('');
      if (this.agent && this.startsTurn(view, previous)) {
        const { indent, limit } = messageLayout(width);
        const name = cut(this.agent.toLowerCase(), Math.max(1, width - indent.length - MARGIN_X));
        lines.push(clamp(`${indent}${bold(name)}`, limit));
      }
      const start = lines.length;
      const viewLines = view.render(width, this.env);
      if (view.row) {
        view.top = start;
        view.height = viewLines.length;
        rows.push(view);
      }
      for (const line of viewLines) lines.push(line);
    }
    this.rendered = rows;
    return lines;
  }
}
