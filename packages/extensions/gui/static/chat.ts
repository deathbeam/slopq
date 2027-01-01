import type { CompletionSuggestion, SessionSummary } from '@slopq/cli';
import {
  addImage,
  formatDuration,
  formatTokens,
  imagesInText,
  isTurnBoundary,
  rowDuration,
  rowName,
  senderName,
  usageMeter,
} from '@slopq/cli/transcript';
import type {
  AnswerItem,
  CacheUsage,
  ChatItem,
  ContextUsage,
  DividerItem,
  RowArg,
  RowItem,
  UserItem,
} from '@slopq/cli/transcript';
import MarkdownIt from 'markdown-it/browser';
import type { ComponentChild, RefObject } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

import { chatWindow, pageSize, rowLinkable, rowState, targetWindow } from './chat-window.ts';
import { clock } from './clock.ts';
import { completionBefore, completionRange } from './completion.ts';
import { createMarkdown, renderMarkdownBlocks } from './markdown.ts';
import { reasonView, sessionName, shortPath, stateView } from './sessions.ts';
import type { AgentInfo, Panel, State } from './state.ts';
import {
  applySessionEvent,
  api,
  closePanel,
  disconnectedMessage,
  focusOpener,
  messageOf,
  openMobile,
  selectSession,
  setPanel,
  store,
  token,
  useStore,
} from './state.ts';
import { Button, Creature, Icon, ImageGallery, Line, Marker, MenuButton, html } from './ui.ts';
import { sessionUrl } from './url.ts';

const md = createMarkdown(MarkdownIt);

const MENU_LIST_ID = 'suggestion-menu';
const MENU_OPTION_PREFIX = 'suggestion-option-';
const MENU_MESSAGE_ID = 'suggestion-message';
const PAGE_TRIGGER = 400;
// shortcut: 200 items fill roughly 6,000px, which no real window reaches; raise pageSize if very tall viewports matter.

const COMBOBOX_BASE = {
  role: 'combobox',
  'aria-autocomplete': 'list',
  'aria-controls': MENU_LIST_ID,
} as const;

const CLOSED_COMBOBOX = { ...COMBOBOX_BASE, 'aria-expanded': 'false' } as const;
const NO_SUGGESTIONS: readonly SuggestionItem[] = [];

interface CompletionAnswer {
  sessionId: string;
  before: string;
  prefix: string;
  items: CompletionSuggestion[];
}

interface SuggestionItem {
  label: string;
  description?: string;
  value: string;
}

interface MenuItem extends SuggestionItem {
  description: string;
  prefix: string | null;
}

interface DraftError {
  id: string;
  text: string;
}

interface CompletionResponse {
  items?: CompletionSuggestion[];
  prefix?: string;
}

interface CommandResponse {
  sent?: boolean;
  output?: string;
  error?: string;
  sessionId?: string;
  row?: SessionSummary;
}

interface NewResponse {
  id: string;
  row: SessionSummary;
}

interface TranscriptView {
  following: boolean;
  firstId: string | null;
}

interface RowGroup {
  kind: 'rows';
  key: string;
  items: RowItem[];
}

interface ItemGroup {
  kind: 'item';
  key: string;
  item: AnswerItem;
}

type TurnGroup = RowGroup | ItemGroup;

type Turn =
  | { kind: 'user'; key: string; item: UserItem }
  | { kind: 'divider'; key: string; item: DividerItem }
  | { kind: 'assistant'; key: string; groups: TurnGroup[] };

function sessionAgent(sessions: ReadonlyMap<string, SessionSummary>, id: string) {
  return sessions.get(id)?.agent || undefined;
}

function selectedRow(state: State) {
  return state.selectedId === null ? undefined : state.sessions.rows.get(state.selectedId);
}

function Markdown({ text, class: extra = '' }: { text: string; class?: string }) {
  const blocks = useMemo(() => renderMarkdownBlocks(md, text), [text]);
  return html`<div class=${`markdown ${extra}`.trim()}>
    ${blocks.map(
      (block) =>
        html`<div
          class="markdown-block"
          key=${block.key}
          dangerouslySetInnerHTML=${{ __html: block.html }}
        ></div>`,
    )}
  </div>`;
}

function SenderLine({ name }: { name: string }) {
  return html`<div class="sender-line">
    <span class="sender-lead"><${Creature} name=${name} /></span>
    <span class="sender">${name}</span>
  </div>`;
}

function Divider({ item }: { item: DividerItem }) {
  return html`<div class="divider">${item.text}</div>`;
}

function revealOpen(element: Element | null, first: Element | null = element) {
  if (!element || !first) return;
  const main = element.closest('.main');
  if (!main) return;
  const mainRect = main.getBoundingClientRect();
  const top = Math.max(mainRect.top, main.querySelector('.topbar')!.getBoundingClientRect().bottom);
  const bottom = Math.min(
    mainRect.bottom,
    main.querySelector('.composer-wrap')!.getBoundingClientRect().top,
  );
  const rect = element.getBoundingClientRect();
  const firstTop = first.getBoundingClientRect().top;
  if (rect.height > bottom - top) main.scrollTop += firstTop - top;
  else if (rect.bottom > bottom) main.scrollTop += rect.bottom - bottom;
  else if (firstTop < top) main.scrollTop += firstTop - top;
}

function findItemElement(root: HTMLElement, id: string) {
  for (const element of root.querySelectorAll<HTMLElement>('[data-item-id]'))
    if (element.dataset.itemId === id) return element;
  return null;
}

function scrollToItem(root: HTMLElement, element: HTMLElement) {
  const rootRect = root.getBoundingClientRect();
  const topbar = root.querySelector('.topbar')?.getBoundingClientRect();
  const composer = root.querySelector('.composer-wrap')?.getBoundingClientRect();
  const top = topbar ? Math.max(rootRect.top, topbar.bottom) : rootRect.top;
  const bottom = composer ? Math.min(rootRect.bottom, composer.top) : rootRect.bottom;
  const rect = element.getBoundingClientRect();
  root.scrollTop +=
    rect.height > bottom - top ? rect.top - top : rect.top - top - (bottom - top - rect.height) / 2;
}

function Message({
  item,
  sessions,
  sessionId,
  target,
}: {
  item: UserItem;
  sessions: ReadonlyMap<string, SessionSummary>;
  sessionId: string;
  target: boolean;
}) {
  const sender = item.sender;
  const report = Boolean(sender);
  const name = sender ? senderName(sender, (id) => sessionAgent(sessions, id)) : '';
  const senderId = sender?.id;
  const linked = Boolean(senderId && sessions.has(senderId));
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState<boolean | null>(null);
  const ref = useRef<HTMLElement>(null);
  const lineRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollOpenRef = useRef(false);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const closedHeight = parseFloat(
      getComputedStyle(body).getPropertyValue('--message-closed-height'),
    );
    function measure() {
      setLong(body!.scrollHeight > closedHeight);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [item.text]);
  useLayoutEffect(() => {
    if (!open) {
      scrollOpenRef.current = false;
      return;
    }
    if (!scrollOpenRef.current) return;
    scrollOpenRef.current = false;
    revealOpen(ref.current, lineRef.current);
  }, [open]);
  const hasText = Boolean(item.text?.trim());
  const clamped = hasText && long !== false && !open;
  const reason = sender ? reasonView(sender.reason) : undefined;
  const trail =
    hasText && long
      ? html`<span class="row-trail"><${Icon} name="arrow" class="chevron" /></span>`
      : null;
  const content = html`<span class="sender-lead">
      ${report ? html`<${Creature} name=${name} />` : html`<${Icon} name="player" />`}
    </span>
    <span class="sender">${report ? name : 'You'}</span>
    ${reason ? html`<${Marker} state=${sender?.reason} info=${reason} showLabel=${true} class="sender-reason" />` : null}
    ${trail}`;
  const line = long
    ? html`<button
        type="button"
        ref=${lineRef}
        class="sender-line"
        title=${senderId || undefined}
        aria-expanded=${open ? 'true' : 'false'}
        onClick=${() => {
          scrollOpenRef.current = true;
          setOpen((value) => !value);
        }}
      >
        ${content}
      </button>`
    : html`<div ref=${lineRef} class="sender-line" title=${senderId || undefined}>${content}</div>`;
  return html`<article
    class=${`turn user${target ? ' item-target' : ''}`}
    data-item-id=${item.id}
    ref=${ref}
  >
    <div class="message-sender">
      ${line}
      ${
        linked
          ? html`<${Button}
              variant="quiet"
              class="sender-action"
              title=${senderId}
              onClick=${() => senderId && selectSession(senderId)}
              >Open session</${Button}
            >`
          : null
      }
      <${CopyButton}
        value=${sessionUrl(sessionId, item.id)}
        label=${sender ? `Copy link to message from ${name}` : 'Copy link to your message'}
        class="item-action"
      />
    </div>
    ${
      hasText
        ? html`<div class=${`message-body${clamped ? ' message-clamped' : ''}`} ref=${bodyRef}>
            ${
              report
                ? html`<${Markdown} text=${item.text} />`
                : html`<div class="bubble">${item.text}</div>`
            }
          </div>`
        : null
    }
    ${
      item.images?.length
        ? html`<${ImageGallery}
            images=${item.images}
            label=${report ? name : 'You'}
            token=${token}
          />`
        : null
    }
  </article>`;
}

function RowMarker({ row }: { row: RowItem }) {
  const state = rowState(row);
  if (!state) return null;
  return html`<span class="marker" data-state=${row.status} data-tone=${state.tone}>
    <${Icon} name=${state.icon} />
    <span class="sr-only">${row.status}</span>
  </span>`;
}

function Elapsed({ row }: { row: RowItem }) {
  const startedAt = row.startedAt;
  const running =
    row.durationMs === undefined && startedAt !== undefined && row.status === 'running';
  const [elapsed, setElapsed] = useState('');
  useEffect(() => {
    if (!running) return;
    function update(now = Date.now()) {
      const next = formatDuration(rowDuration(row, now));
      setElapsed((current) => (current === next ? current : next));
    }
    update();
    clock.add(update);
    return () => clock.remove(update);
  }, [running, startedAt]);
  if (!running) {
    if (row.durationMs === undefined) return null;
    return html`<span class="row-duration">${formatDuration(row.durationMs)}</span>`;
  }
  return html`<span class="row-duration">${elapsed}</span>`;
}

function RowValue({
  text = '',
  format = 'text',
  tone,
  class: extra = '',
}: {
  text?: string;
  format?: RowArg['format'];
  tone?: string;
  class?: string;
}) {
  const className = `row-part-${format === 'pre' ? 'pre' : 'text'} ${extra}`.trim();
  return format === 'pre'
    ? html`<pre class=${className} data-tone=${tone || undefined}>${text}</pre>`
    : html`<div class=${className} data-tone=${tone || undefined}>${text}</div>`;
}

function RowBody({ row }: { row: RowItem }) {
  const body = row.body;
  if (!body) return null;
  if (row.type !== 'tool') return body.text ? html`<${RowValue} text=${body.text} />` : null;
  const args = body.args ?? [];
  return html`
    ${
      args.length === 1 ? html`<${RowValue} text=${args[0].text} format=${args[0].format} />` : null
    }
    ${
      args.length > 1
        ? html`<div class="row-args">
            ${args.map(
              (part, index) =>
                html`<div
                  class=${`row-arg${part.text.includes('\n') ? ' row-arg-block' : ''}`}
                  key=${index}
                >
                  <span class="row-part-key">${part.key}</span>
                  <${RowValue} text=${part.text} format=${part.format} class="row-arg-value" />
                </div>`,
            )}
          </div>`
        : null
    }
    ${
      body.output
        ? html`<div class="row-part-label">output</div>
            <${RowValue}
              text=${body.output}
              format="pre"
              tone=${row.status === 'failed' ? 'error' : undefined}
              class="row-output"
            />`
        : null
    }
    ${
      !body.output && args.length === 0 && body.text
        ? html`<${RowValue} text=${body.text} />`
        : null
    }
  `;
}

function Row({
  row,
  agentOf,
  sessionId,
  target,
}: {
  row: RowItem;
  agentOf: (id: string) => string | undefined;
  sessionId: string;
  target: boolean;
}) {
  const failed = row.status === 'failed';
  const hasBody = Boolean(row.body);
  const hasImages = Boolean(row.images?.length);
  const wrapped = hasBody || hasImages;
  const linkable = rowLinkable(row);
  const targetClass = target ? ' item-target' : '';
  const [open, setOpen] = useState(Boolean(row.body && failed));
  const detailsRef = useRef<HTMLDivElement>(null);
  const scrollOpenRef = useRef(false);
  const previousFailed = useRef<boolean>(failed);
  useEffect(() => {
    if (row.body && failed && !previousFailed.current) setOpen(true);
    previousFailed.current = failed;
  }, [row.body, failed]);
  useLayoutEffect(() => {
    if (!open) {
      scrollOpenRef.current = false;
      return;
    }
    if (!scrollOpenRef.current) return;
    scrollOpenRef.current = false;
    revealOpen(detailsRef.current);
  }, [open]);
  const name = rowName(row, agentOf);
  const line = html`<${Line}
    tag=${hasBody ? 'button' : 'div'}
    type=${hasBody ? 'button' : undefined}
    class="transcript-row"
    aria-expanded=${hasBody ? (open ? 'true' : 'false') : undefined}
    data-tone=${rowState(row)?.tone}
    onClick=${
      hasBody
        ? () => {
            scrollOpenRef.current = true;
            setOpen((value) => !value);
          }
        : undefined
    }
  >
    <span class="row-lead"><${RowMarker} row=${row} /></span>
    <span class="row-name">${name}</span>
    ${open ? null : html`<span class="row-detail">${row.preview}</span>`}
    <span class="row-trail">
      <${Elapsed} row=${row} />
      <span class="row-arrow">
        ${hasBody ? html`<${Icon} name="arrow" class="chevron" />` : null}
      </span>
    </span>
  </${Line}>`;
  const controls = linkable
    ? html`<${CopyButton}
        value=${sessionUrl(sessionId, row.id)}
        label=${row.type === 'queued' ? 'Copy link to queued message' : `Copy link to ${name}`}
        class="item-action"
      />`
    : null;
  const images = hasImages
    ? html`<${ImageGallery} images=${row.images} label=${row.name || 'Tool'} token=${token} />`
    : null;
  if (!wrapped)
    return html`<div
      class=${`row-head${targetClass}`}
      data-item-id=${linkable ? row.id : undefined}
    >
      ${line}${controls}
    </div>`;
  return html`<div
    ref=${detailsRef}
    class=${`row-details${targetClass}`}
    data-item-id=${linkable ? row.id : undefined}
  >
    <div class="row-head">${line}${controls}</div>
    ${images}
    ${
      open
        ? html`<div class="row-body">
            <${RowBody} row=${row} />
          </div>`
        : null
    }
  </div>`;
}

const drafts = new Map<string | null, string>();
const pastedImages = new Map<string, Map<number, File>>();

function linkableItem(item: ChatItem) {
  return item.kind !== 'divider' && (item.kind !== 'row' || rowLinkable(item));
}

function Answer({
  item,
  sessionId,
  target,
}: {
  item: AnswerItem;
  sessionId: string;
  target: boolean;
}) {
  return html`<div class=${`answer-item${target ? ' item-target' : ''}`} data-item-id=${item.id}>
    <${Markdown} text=${(item.text || '').trimEnd()} />
    <${CopyButton}
      value=${sessionUrl(sessionId, item.id)}
      label="Copy link to answer"
      class="item-action"
    />
  </div>`;
}

function groupTurns(items: readonly ChatItem[], initialBoundary = 'start'): Turn[] {
  const turns: Turn[] = [];
  let assistant: Extract<Turn, { kind: 'assistant' }> | null = null;
  let boundary = initialBoundary;
  function closeAssistant() {
    if (assistant) {
      turns.push(assistant);
      assistant = null;
    }
  }
  for (const item of items) {
    if (isTurnBoundary(item)) {
      closeAssistant();
      boundary = item.id;
      if (item.kind === 'user') turns.push({ kind: 'user', key: item.id, item });
      else turns.push({ kind: 'divider', key: item.id, item });
      continue;
    }
    if (!assistant) assistant = { kind: 'assistant', key: `assistant-${boundary}`, groups: [] };
    if (item.kind === 'row') {
      const last = assistant.groups.at(-1);
      if (last?.kind === 'rows') last.items.push(item);
      else
        assistant.groups.push({
          kind: 'rows',
          key: last ? `rows-after-${last.item.id}` : `rows-start-${assistant.key}`,
          items: [item],
        });
    } else {
      assistant.groups.push({ kind: 'item', key: `item-${item.id}`, item });
    }
  }
  closeAssistant();
  return turns;
}

function Transcript({
  agent,
  sessionId,
  scrollRef,
}: {
  agent: string;
  sessionId: string;
  scrollRef: RefObject<HTMLElement | null>;
}) {
  const all = useStore(store, (state) => state.chat.transcript);
  const targetId = useStore(store, (state) => state.itemId);
  const itemRequest = useStore(store, (state) => state.itemRequest);
  const [transcript, queued] = useMemo(() => {
    const transcript: ChatItem[] = [];
    const queued: RowItem[] = [];
    for (const item of all) {
      if (item.kind === 'row' && item.type === 'queued') queued.push(item);
      else transcript.push(item);
    }
    return [transcript, queued];
  }, [all]);
  const sessions = useStore(store, (state) => state.sessions.rows);
  function agentOf(id: string) {
    return sessionAgent(sessions, id);
  }
  const targetActive = all.some((item) => item.id === targetId && linkableItem(item));
  const [view, setView] = useState<TranscriptView>({ following: true, firstId: null });
  const transcriptRef = useRef<readonly ChatItem[]>(transcript);
  transcriptRef.current = transcript;
  const viewRef = useRef<TranscriptView>(view);
  viewRef.current = view;
  const targetActiveRef = useRef(false);
  targetActiveRef.current = targetActive;
  const anchorRef = useRef<{ el: Element; top: number } | null>(null);
  const handledTarget = useRef<number | null>(null);
  const pendingTarget = useRef<string | null>(null);
  const visible = useMemo(
    () => chatWindow(transcript, view.firstId, view.following),
    [transcript, view],
  );
  const visibleRef = useRef<readonly ChatItem[]>(visible);
  visibleRef.current = visible;
  function olderId(): string | null {
    const items = transcriptRef.current;
    const start = items.length - visibleRef.current.length;
    return start > 0 ? items[Math.max(0, start - pageSize)].id : null;
  }
  function rememberAnchor(node: HTMLElement) {
    const viewport = node.getBoundingClientRect();
    const target = document.getElementById('transcript');
    if (!target) return;
    function firstVisible(selector: string) {
      return [...target!.querySelectorAll<Element>(selector)].find((item) => {
        const rect = item.getBoundingClientRect();
        return rect.bottom > viewport.top && rect.top < viewport.bottom;
      });
    }
    const el =
      firstVisible('.transcript-row, .markdown-block, .bubble, .divider') ??
      firstVisible('.sender-line');
    anchorRef.current = el ? { el, top: el.getBoundingClientRect().top } : null;
  }
  function revealAnchor(node: HTMLElement) {
    const anchor = anchorRef.current;
    if (!anchor || !anchor.el.isConnected) return false;
    const top = anchor.el.getBoundingClientRect().top;
    if (top !== anchor.top) node.scrollTop += top - anchor.top;
    anchor.top = anchor.el.getBoundingClientRect().top;
    return true;
  }
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (targetId === null) {
      if (handledTarget.current !== null) {
        handledTarget.current = null;
        pendingTarget.current = null;
        if (!viewRef.current.following || viewRef.current.firstId !== null) {
          anchorRef.current = null;
          setView({ following: true, firstId: null });
          return;
        }
      }
    } else if (targetActive && handledTarget.current !== itemRequest) {
      // A queued target is rendered outside the transcript window.
      const window = targetWindow(transcript, targetId, pageSize) ?? {
        following: false,
        firstId: null,
      };
      handledTarget.current = itemRequest;
      pendingTarget.current = targetId;
      if (viewRef.current.following || viewRef.current.firstId !== window.firstId) {
        anchorRef.current = null;
        setView(window);
        return;
      }
    }
    if (pendingTarget.current !== null) {
      const target = findItemElement(node, pendingTarget.current);
      if (target) {
        pendingTarget.current = null;
        anchorRef.current = null;
        scrollToItem(node, target);
        return;
      }
    }
    if (view.following) {
      anchorRef.current = null;
      node.scrollTop = node.scrollHeight;
    } else if (!revealAnchor(node)) rememberAnchor(node);
  }, [transcript, queued, view, targetId, targetActive, itemRequest]);
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    function onScroll() {
      const atBottom = node!.scrollHeight - node!.scrollTop - node!.clientHeight < 48;
      const current = viewRef.current;
      let next = current;
      if (atBottom) {
        anchorRef.current = null;
        const firstId = targetActiveRef.current ? current.firstId : null;
        if (!current.following || current.firstId !== firstId) next = { following: true, firstId };
      } else {
        rememberAnchor(node!);
        if (current.following)
          next = { following: false, firstId: visibleRef.current[0]?.id ?? null };
        if (node!.scrollTop < PAGE_TRIGGER) {
          const target = olderId();
          if (target && target !== next.firstId) next = { ...next, firstId: target };
        }
      }
      if (next !== current) setView(next);
    }
    function onResize() {
      if (viewRef.current.following) node!.scrollTop = node!.scrollHeight;
    }
    const observer = new ResizeObserver(onResize);
    observer.observe(node);
    const composer = node.querySelector('.composer-wrap');
    if (composer) observer.observe(composer);
    node.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      node.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef]);
  const turns = useMemo(() => {
    const start = transcript.length - visible.length;
    const boundary =
      transcript.findLast((item, index) => index < start && isTurnBoundary(item))?.id ?? 'start';
    return groupTurns(visible, boundary);
  }, [transcript, visible]);
  return html`<section class="transcript" id="transcript" aria-label="Conversation">
    ${turns.map((turn) => {
      if (turn.kind === 'user')
        return html`<${Message}
          key=${turn.key}
          item=${turn.item}
          sessions=${sessions}
          sessionId=${sessionId}
          target=${turn.item.id === targetId}
        />`;
      if (turn.kind === 'divider') return html`<${Divider} key=${turn.key} item=${turn.item} />`;
      return html`<article class="turn" key=${turn.key}>
        <${SenderLine} name=${agent} />
        <div class="turn-body">
          ${turn.groups.map((group) =>
            group.kind === 'rows'
              ? html`<div class="row-run" key=${group.key}>
                  ${group.items.map(
                    (item) =>
                      html`<${Row}
                        key=${item.id}
                        row=${item}
                        agentOf=${agentOf}
                        sessionId=${sessionId}
                        target=${rowLinkable(item) && item.id === targetId}
                      />`,
                  )}
                </div>`
              : html`<${Answer}
                  key=${group.key}
                  item=${group.item}
                  sessionId=${sessionId}
                  target=${group.item.id === targetId}
                />`,
          )}
        </div>
      </article>`;
    })}
    ${
      queued.length > 0
        ? html`<div class="row-run" id="queued">
            ${queued.map(
              (item) =>
                html`<${Row}
                  key=${item.id}
                  row=${item}
                  agentOf=${agentOf}
                  sessionId=${sessionId}
                  target=${item.id === targetId}
                />`,
            )}
          </div>`
        : null
    }
  </section>`;
}

function useStreamError() {
  return useStore(store, (state) => state.streamError);
}

function ContextMeter({ context, cache }: { context?: ContextUsage; cache?: CacheUsage }) {
  const shownContext = context && context.tokens >= 0 && context.window > 0 ? context : undefined;
  const shownCache = cache;
  if (!shownContext && !shownCache) return null;
  const hasContext = Boolean(shownContext);
  const contextMeter = shownContext ? usageMeter(shownContext) : undefined;
  const cacheMeter = shownCache ? usageMeter(shownCache) : undefined;
  const contextPercent = contextMeter?.percent ?? 0;
  const contextTone = contextMeter?.tone ?? 'ok';
  const cachePercent = cacheMeter?.percent ?? 0;
  const cacheTone = cacheMeter?.tone ?? 'error';
  const contextText = shownContext ? `${shownContext.tokens} of ${shownContext.window} tokens` : '';
  const cacheText = shownCache
    ? `Cache hit rate ${cachePercent}%, ${formatTokens(shownCache.tokens)} tokens read from cache`
    : '';
  const spoken = [
    shownContext &&
      `Context usage ${formatTokens(shownContext.tokens)} of ${formatTokens(shownContext.window)} tokens (${contextPercent}%)`,
    shownCache &&
      `Cached ${formatTokens(shownCache.tokens)} tokens (${cachePercent}% cache hit rate)`,
  ]
    .filter(Boolean)
    .join('; ');
  const contextValue = shownContext
    ? html`<span class="context-value"
        >${`${formatTokens(shownContext.tokens)}/${formatTokens(shownContext.window)} `}<span
          data-tone=${contextTone}
          >${contextPercent}%</span
        ></span
      >`
    : null;
  const cacheValue = shownCache
    ? html`<span class="cache-value"
        >${`${hasContext ? ' (' : ''}${formatTokens(shownCache.tokens)} `}<span
          data-tone=${cacheTone}
          >${cachePercent}%</span
        >${' '}cached${hasContext ? ')' : ''}</span
      >`
    : null;
  return html`<div
    class="context"
    title=${[contextText, cacheText].filter(Boolean).join('; ') || undefined}
  >
    <span class="usage-value" aria-hidden="true">${contextValue}${cacheValue}</span>
    <span class="sr-only">${spoken}</span>
  </div>`;
}

function CopyButton({
  value,
  label = 'Copy session ID',
  class: extra = '',
}: {
  value: string;
  label?: string;
  class?: string;
}) {
  const [status, setStatus] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  async function copy() {
    let next = 'error';
    try {
      await navigator.clipboard.writeText(value);
      next = 'ok';
    } catch {}
    setStatus(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus(''), 1600);
  }
  const spoken = status === 'ok' ? 'Copied' : status === 'error' ? 'Copy failed' : '';
  return html`<span class=${`copy-control ${extra}`.trim()}>
    <button
      class="copy-btn"
      type="button"
      aria-label=${label}
      title=${label}
      data-tone=${status || undefined}
      onClick=${copy}
    >
      <${Icon} name=${status === 'ok' ? 'done' : status === 'error' ? 'failed' : 'copy'} />
    </button>
    <span class="sr-only" role="status">${spoken}</span>
  </span>`;
}

function Header() {
  const selectedId = useStore(store, (state) => state.selectedId);
  const row = useStore(store, selectedRow);
  const streamError = useStreamError();
  const prompt = (row?.prompt || '').trim();
  const name = sessionName(row || {});
  const base = name || 'New session';
  const title = row ? base : streamError ? 'Session unavailable' : base;
  const hasTitle = row ? Boolean(name) : Boolean(streamError);
  const agent = row?.agent || 'default';
  const home = useStore(store, (state) => state.home);
  const path = shortPath(row?.cwd || '', home);
  const model = typeof row?.model === 'string' ? row.model : '';
  useEffect(() => {
    document.title = hasTitle ? `${title} · slopq` : 'slopq';
  }, [hasTitle, title]);
  return html`<header class="topbar">
    <div class="topbar-inner">
      <${MenuButton} id="menu-btn" onClick=${openMobile} />
      <${Creature} name=${agent} class="top" />
      <h1 id="session-title" class="session-title" title=${prompt || base}>${title}</h1>
      <span class="session-meta">
        <span class="session-agent" title=${agent}>${agent}</span>
        ${model ? html`<span class="session-model" title=${model}>${model}</span>` : null}
        ${path ? html`<span class="session-path" title=${row?.cwd}>${path}</span>` : null}
      </span>
      <div class="topbar-end">
        <${CopyButton} key=${selectedId} value=${selectedId} />
      </div>
    </div>
  </header>`;
}

function StatusLine() {
  const sessionState = useStore(store, (state) => selectedRow(state)?.state);
  const context = useStore(store, (state) => state.chat.context);
  const cache = useStore(store, (state) => state.chat.cache);
  const streamError = useStreamError();
  const state = sessionState || (streamError ? 'error' : 'idle');
  const info = stateView(state)!;
  return html`<div class="status-line">
    <span class="row-lead">
      ${
        info.marker
          ? html`<span class="marker" data-tone=${info.tone}><${Icon} name=${info.marker} /></span>`
          : null
      }
    </span>
    <span class="status-body">
      <span
        id="session-state"
        class="marker status-label"
        data-state=${state}
        data-tone=${info.tone}
        title=${info.label}
        >${info.label}</span
      >${' '}
      <${ContextMeter} context=${context} cache=${cache} />
    </span>
  </div>`;
}

function readPastedImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result);
      const comma = value.indexOf(',');
      resolve(comma < 0 ? '' : value.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Cannot read the pasted image'));
    reader.readAsDataURL(file);
  });
}

function useSuggestionMenu({
  items,
  onAccept,
  message,
  highlightFirst = false,
}: {
  items: readonly SuggestionItem[];
  onAccept: (index: number) => boolean | void;
  message?: { text: string; error?: boolean };
  highlightFirst?: boolean;
}) {
  const [closed, setClosed] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(highlightFirst ? 0 : null);
  const initial = highlightFirst ? 0 : null;
  const active =
    activeIndex === null || items.length === 0 ? null : Math.min(activeIndex, items.length - 1);
  const visible = !closed && (items.length > 0 || Boolean(message?.text));
  useEffect(() => setActiveIndex(initial), [items, initial]);
  useEffect(() => {
    if (!visible || active === null) return;
    document.getElementById(`${MENU_OPTION_PREFIX}${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [visible, active]);
  function open() {
    setClosed(false);
    setActiveIndex(initial);
  }
  function close() {
    setClosed(true);
  }
  function onKeyDown(event: KeyboardEvent): boolean {
    if (!visible || event.isComposing) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return true;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (items.length === 0) return false;
      event.preventDefault();
      if (event.key === 'ArrowDown')
        setActiveIndex(active === null ? 0 : (active + 1) % items.length);
      else
        setActiveIndex(
          active === null ? items.length - 1 : (active - 1 + items.length) % items.length,
        );
      return true;
    }
    if (active === null) return false;
    if (event.key === 'Enter') {
      if (onAccept(active) === false) return false;
      event.preventDefault();
      return true;
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      onAccept(active);
      return true;
    }
    return false;
  }
  return {
    aria: {
      ...COMBOBOX_BASE,
      'aria-expanded': visible ? 'true' : 'false',
      'aria-activedescendant':
        visible && active !== null ? `${MENU_OPTION_PREFIX}${active}` : undefined,
      'aria-describedby': visible && message?.error ? MENU_MESSAGE_ID : undefined,
    },
    isOpen: visible,
    onKeyDown,
    open,
    close,
    menu: visible
      ? html`<${SuggestionMenu}
          items=${items}
          active=${active}
          onAccept=${onAccept}
          onActive=${highlightFirst ? setActiveIndex : undefined}
          message=${message}
        />`
      : null,
  };
}

function SuggestionMenu({
  items,
  active,
  onAccept,
  onActive,
  message,
}: {
  items: readonly SuggestionItem[];
  active: number | null;
  onAccept: (index: number) => boolean | void;
  onActive?: (index: number) => void;
  message?: { text: string; error?: boolean };
}) {
  return html`<div class="slash pixel-edge" aria-label="Suggestions">
    <div class="pixel-inner">
      <ul
        class="slash-list"
        id=${MENU_LIST_ID}
        role="listbox"
        aria-label="Suggestions"
        tabIndex=${-1}
      >
        ${
          message
            ? html`<li
                class=${`slash-empty${message.error ? ' field-error' : ''}`}
                id=${MENU_MESSAGE_ID}
                role=${message.error ? 'alert' : undefined}
              >
                ${message.text}
              </li>`
            : items.map(
                (item, index) =>
                  html`<${Line}
                    tag="li"
                    key=${`${index}:${item.value}`}
                    id=${`${MENU_OPTION_PREFIX}${index}`}
                    role="option"
                    aria-selected=${index === active ? 'true' : 'false'}
                    class=${`slash-row${index === active ? ' selected' : ''}`}
                    onMouseDown=${(event: MouseEvent) => {
                      event.preventDefault();
                      onAccept(index);
                    }}
                    onMouseEnter=${onActive ? () => onActive(index) : undefined}
                  >
                    ${
                      index === active
                        ? html`<${Icon} name="arrow" class="slash-cursor" />`
                        : html`<span class="slash-cursor" aria-hidden="true"></span>`
                    }
                    <span class="slash-name">${item.label}</span>
                    <span class="slash-desc">${item.description ?? ''}</span>
                  </${Line}>`,
              )
        }
      </ul>
    </div>
  </div>`;
}

function Composer() {
  const selectedId = useStore(store, (state) => state.selectedId);
  const sessionState = useStore(store, (state) => selectedRow(state)?.state);
  const disconnected = useStore(store, (state) => state.disconnected);
  const commands = useStore(store, (state) => state.commands);
  const sessionError = useStreamError();
  const [text, setTextValue] = useState(() => drafts.get(selectedId) ?? '');
  const [cursor, setCursor] = useState<number | null>(() => (drafts.get(selectedId) ?? '').length);
  const [answer, setAnswer] = useState<CompletionAnswer | null>(null);
  const [error, setError] = useState<DraftError | null>(null);
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const blocked = !selectedId || disconnected || Boolean(sessionError);
  const before = completionBefore(text, cursor);
  useEffect(() => {
    if (!before || !selectedId) {
      setAnswer(null);
      return;
    }
    const controller = new AbortController();
    api<CompletionResponse>(
      'POST',
      '/api/complete',
      { id: selectedId, text: before },
      {
        signal: controller.signal,
      },
    )
      .then((data) => {
        setAnswer({
          sessionId: selectedId,
          before,
          prefix: typeof data.prefix === 'string' ? data.prefix : '',
          items: Array.isArray(data.items) ? data.items : [],
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setAnswer(null);
      });
    return () => controller.abort();
  }, [selectedId, before]);
  function setText(value: string) {
    setTextValue(value);
    if (selectedId !== null) drafts.set(selectedId, value);
  }
  function clearDraft(id: string, value: string) {
    if ((drafts.get(id) ?? '') === value) drafts.delete(id);
    if (store.get().selectedId === id)
      setTextValue((current) => (current === value ? '' : current));
  }
  function restoreDraft(id: string, value: string) {
    const typed = drafts.get(id) ?? '';
    if (store.get().selectedId !== id) {
      drafts.set(id, typed ? `${value}\n${typed}` : value);
      return;
    }
    if (typed) {
      const input = inputRef.current;
      if (!input) return;
      input.setRangeText(`${value}\n`, 0, 0, 'preserve');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    drafts.set(id, value);
    setTextValue(value);
    setCursor(value.length);
  }
  const commandInput = text.startsWith('/') && !text.startsWith('//');
  const space = text.search(/\s/);
  const commandName = commandInput ? text.slice(1, space < 0 ? undefined : space) : '';
  const shown = answer?.sessionId === selectedId && before !== null ? answer : null;
  const fresh = shown !== null && shown.before === before;
  const knownCommand = commandInput
    ? commands.find((command) => command.name === commandName)
    : undefined;
  const menuItems = useMemo<readonly MenuItem[]>(() => {
    if (commandInput && space < 0) {
      const matches = commands
        .filter((command) => command.name.toLowerCase().startsWith(commandName.toLowerCase()))
        .map((command) => ({
          label: `/${command.name}`,
          description: command.description,
          value: `/${command.name} `,
          prefix: null,
        }));
      if (matches.length > 0) return matches;
    }
    return shown
      ? shown.items.map((item) => ({
          label: item.label ?? item.value,
          description: item.description ?? '',
          value: item.value,
          prefix: shown.prefix,
        }))
      : [];
  }, [commandInput, space, commandName, commands, shown, before, selectedId]);
  const menu = useSuggestionMenu({
    items: focused ? menuItems : NO_SUGGESTIONS,
    onAccept: (index) => {
      const item = menuItems[index];
      return item ? accept(item) : false;
    },
    highlightFirst: true,
  });
  useLayoutEffect(() => {
    const value = drafts.get(selectedId) ?? '';
    setTextValue(value);
    setCursor(value.length);
    menu.open();
    setAnswer(null);
  }, [selectedId]);
  const showUsage = Boolean(knownCommand) && !menu.menu;
  function accept(item: MenuItem) {
    if (item.prefix !== null && !fresh) return false;
    const input = inputRef.current;
    if (!input) return true;
    if (item.prefix === null) {
      input.setRangeText(item.value, 0, input.value.length, 'end');
    } else {
      if (!shown) return false;
      const { start, end } = completionRange(input.value, shown.before, item.prefix, item.value);
      input.setRangeText(item.value, start, end, 'end');
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    menu.close();
    input.focus();
    return true;
  }
  function allowed(value: string): boolean {
    return !blocked && !sending && Boolean(value.trim());
  }
  async function submit() {
    const value = text;
    if (!allowed(value) || selectedId === null) return;
    const id = selectedId;
    const isCommand = value.startsWith('/');
    const sessionImages = pastedImages.get(id);
    const imageCount = sessionImages?.size ?? 0;
    const files = sessionImages ? imagesInText(value, sessionImages) : [];
    setError((current) => (current?.id === id ? null : current));
    setSending(true);
    if (isCommand) {
      setPanel({ kind: 'command', sessionId: id, command: value, pending: true, text: '' });
      menu.open();
    }
    clearDraft(id, value);
    try {
      const images = await Promise.all(files.map(readPastedImage));
      const result = await api<CommandResponse>('POST', isCommand ? '/api/command' : '/api/send', {
        ...(isCommand ? { id, command: value } : { id, text: value }),
        ...(images.length ? { images } : {}),
      });
      if (isCommand && !result.sent && result.error) restoreDraft(id, value);
      else if (sessionImages?.size === imageCount && pastedImages.get(id) === sessionImages)
        pastedImages.delete(id);
      if (!isCommand) return;
      const output = [result.output, result.error].filter(Boolean).join('\n');
      if (result.row) applySessionEvent({ upsert: [result.row] });
      const sessionId = result.sent || !result.sessionId ? id : result.sessionId;
      if (sessionId !== id) selectSession(sessionId);
      setPanel(
        output
          ? { kind: 'command', sessionId, command: value, pending: false, text: output }
          : null,
      );
    } catch (caught) {
      restoreDraft(id, value);
      if (store.get().disconnected) {
        if (isCommand) setPanel(null);
        return;
      }
      if (isCommand)
        setPanel({
          kind: 'command',
          sessionId: id,
          command: value,
          pending: false,
          text: messageOf(caught),
        });
      else setError({ id, text: messageOf(caught) });
    } finally {
      setSending(false);
      if (store.get().selectedId === id) inputRef.current?.focus();
    }
  }
  async function stop() {
    if (blocked || selectedId === null) return;
    setError((current) => (current?.id === selectedId ? null : current));
    try {
      await api('POST', '/api/cancel', { id: selectedId });
    } catch (caught) {
      if (!store.get().disconnected) setError({ id: selectedId, text: messageOf(caught) });
    }
  }
  function onInput(event: Event) {
    const input = event.currentTarget as HTMLTextAreaElement;
    setText(input.value);
    setCursor(input.selectionStart === input.selectionEnd ? input.selectionStart : null);
    menu.open();
  }
  function onSelect(event: Event) {
    const input = event.currentTarget as HTMLTextAreaElement;
    setCursor(input.selectionStart === input.selectionEnd ? input.selectionStart : null);
  }
  function insertPlaceholder(placeholder: string) {
    if (document.execCommand('insertText', false, placeholder)) return;
    const input = inputRef.current;
    if (!input) return;
    input.setRangeText(
      placeholder,
      input.selectionStart ?? input.value.length,
      input.selectionEnd ?? input.value.length,
      'end',
    );
    input.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: placeholder }),
    );
  }
  function onPaste(event: ClipboardEvent) {
    const items = Array.from(event.clipboardData?.items ?? []);
    const item = items.find((entry) => entry.kind === 'file' && entry.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (!file) return;
    event.preventDefault();
    if (selectedId === null) return;
    let sessionImages = pastedImages.get(selectedId);
    if (!sessionImages) {
      sessionImages = new Map();
      pastedImages.set(selectedId, sessionImages);
    }
    insertPlaceholder(addImage(sessionImages, file));
  }
  function onKeyDown(event: KeyboardEvent) {
    if (menu.onKeyDown(event)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit();
    }
  }
  return html`<div class="composer-wrap">
    ${menu.menu}
    <${PanelHost} selectedId=${selectedId} />
    <form
      class="composer pixel-edge"
      id="composer"
      onSubmit=${(event: Event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div class="pixel-inner composer-inner">
        ${
          error?.id === selectedId
            ? html`<div class="error-line" id="form-error" role="alert">${error.text}</div>`
            : null
        }
        ${
          showUsage
            ? html`<div class="command-usage" id="command-usage">${knownCommand?.usage}</div>`
            : null
        }
        <div class="composer-row">
          <label class="sr-only" for="input">Message</label>
          <textarea
            id="input"
            ref=${inputRef}
            rows="1"
            placeholder="What next?"
            value=${text}
            disabled=${blocked}
            ...${menu.aria}
            onInput=${onInput}
            onSelect=${onSelect}
            onKeyUp=${onSelect}
            onClick=${onSelect}
            onFocus=${() => setFocused(true)}
            onBlur=${() => setFocused(false)}
            onKeyDown=${onKeyDown}
            onPaste=${onPaste}
          ></textarea>
          <div class="composer-actions">
            ${
              sessionState === 'running'
                ? html`<${Button} variant="quiet" id="stop-btn" disabled=${blocked} onClick=${stop}
                    >Stop</${Button}
                  >`
                : null
            }
            <${Button} variant="primary" id="send-btn" type="submit" disabled=${!allowed(text)}
              >Send</${Button}
            >
          </div>
        </div>
      </div>
    </form>
    <${StatusLine} />
  </div>`;
}

function DisconnectedBanner() {
  const disconnected = useStore(store, (state) => state.disconnected);
  if (!disconnected) return null;
  return html`<div class="alert" id="disconnected" role="alert">
    <span class="alert-lead">
      <${Marker} state="error" sr="Disconnected" />
    </span>
    <span class="alert-text">${disconnectedMessage}</span>
  </div>`;
}

function Empty() {
  const selectedId = useStore(store, (state) => state.selectedId);
  const bootError = useStore(store, (state) => state.bootError);
  const disconnected = useStore(store, (state) => state.disconnected);
  if (!bootError && (selectedId !== null || disconnected)) return null;
  return html`<div class="empty" id="empty">
    <${MenuButton} id="menu-btn" onClick=${openMobile} />
    <h1>${bootError ? 'Cannot open the GUI' : 'No session selected'}</h1>
    ${bootError ? html`<p>${bootError}</p>` : null}
  </div>`;
}

function Panel({
  id,
  title,
  busy,
  buttons,
  children,
}: {
  id: string;
  title: string;
  busy?: boolean;
  buttons?: ComponentChild;
  children?: ComponentChild;
}) {
  return html`<section
    class="panel pixel-edge"
    id=${id}
    aria-label=${title}
    aria-busy=${busy === undefined ? undefined : busy ? 'true' : 'false'}
  >
    <div class="pixel-inner">
      <header class="panel-head">
        <span class="panel-title" title=${title}>${title}</span>
        <div class="panel-actions">${buttons}</div>
      </header>
      <div class="panel-content">${children}</div>
    </div>
  </section>`;
}

function PanelHost({ selectedId }: { selectedId: string | null }) {
  const panel = useStore(store, (state) => state.panel);
  if (!panel) return null;
  if (panel.kind === 'command') {
    if (panel.sessionId !== selectedId) return null;
    return html`<${Panel}
      id="command-output"
      title=${panel.command}
      busy=${panel.pending}
      buttons=${html`<${Button}
        variant="quiet"
        aria-label="Dismiss command output"
        onClick=${closePanel}
        >Dismiss</${Button}
      >`}
    >
      <pre class="command-output-text">${panel.pending ? 'Running…' : panel.text}</pre>
    </${Panel}>`;
  }
  return html`<${NewPanel} panel=${panel} />`;
}

function NewPanel({ panel }: { panel: Extract<Panel, { kind: 'new' }> }) {
  const folderRef = useRef<HTMLInputElement>(null);
  const home = useStore(store, (state) => state.home);
  const [checked, setChecked] = useState(panel.cwd);
  const [folder, setFolder] = useState(panel.cwd);
  const [edited, setEdited] = useState(false);
  const [field, setField] = useState<'folder' | 'model'>('folder');
  const [folderResult, setFolderResult] = useState<{
    key: string;
    items: string[];
    error: string;
  } | null>(null);
  const lastItemsRef = useRef<readonly SuggestionItem[] | null>(null);
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [agentsCwd, setAgentsCwd] = useState<string | null>(null);
  const [agent, setAgent] = useState('');
  const [models, setModels] = useState<string[] | null>(null);
  const [model, setModel] = useState('');
  const [folderError, setFolderError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const disconnected = useStore(store, (state) => state.disconnected);
  const text = edited ? folder : '';
  const currentResult = folderResult?.key === text ? folderResult : null;
  const listError = currentResult?.error ?? '';
  const currentItems = useMemo<SuggestionItem[] | null>(
    () =>
      currentResult && !currentResult.error
        ? currentResult.items.map((path) => ({ label: shortPath(path, home), value: path }))
        : null,
    [currentResult, home],
  );
  if (currentItems) lastItemsRef.current = currentItems;
  const folderItems = useMemo<readonly SuggestionItem[]>(
    () => (listError ? [] : (currentItems ?? lastItemsRef.current ?? [])),
    [listError, currentItems],
  );
  const modelItems = useMemo<SuggestionItem[]>(
    () =>
      models === null
        ? []
        : models
            .filter((value) => value.toLowerCase().includes(model.trim().toLowerCase()))
            .map((value) => ({ label: value, value })),
    [models, model],
  );
  const menuItems = useMemo(
    () => (field === 'model' ? modelItems : folderItems),
    [field, modelItems, folderItems],
  );
  const message =
    field === 'model'
      ? models !== null && modelItems.length === 0
        ? { text: 'No matching models' }
        : undefined
      : listError
        ? { text: listError, error: true }
        : currentResult && folderItems.length === 0
          ? { text: 'No matching folders' }
          : undefined;
  const menu = useSuggestionMenu({ items: menuItems, onAccept: acceptMenuItem, message });
  const listErrorShown = field === 'folder' && menu.isOpen && Boolean(listError);
  const belowError = listErrorShown
    ? folderError === listError
      ? ''
      : folderError
    : listError || folderError;
  const folderAria = {
    ...(field === 'folder' ? menu.aria : CLOSED_COMBOBOX),
    ...(belowError ? { 'aria-describedby': 'new-cwd-error' } : {}),
  };
  const modelAria = field === 'model' ? menu.aria : CLOSED_COMBOBOX;
  useEffect(() => {
    folderRef.current?.focus();
    folderRef.current?.select();
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      event.preventDefault();
      closePanel();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        api<string[]>('GET', `/api/folders?text=${encodeURIComponent(text)}`, undefined, {
          signal: controller.signal,
        }).then(
          (items) => {
            if (!live) return;
            setFolderResult({ key: text, items: Array.isArray(items) ? items : [], error: '' });
          },
          (caught) => {
            if (!live || controller.signal.aborted) return;
            setFolderResult({ key: text, items: [], error: messageOf(caught) });
          },
        );
      },
      edited ? 120 : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, edited]);
  useEffect(() => {
    let live = true;
    setFolderError('');
    api<AgentInfo[]>('GET', `/api/agents?cwd=${encodeURIComponent(checked)}`).then(
      (list) => {
        if (!live) return;
        setAgents(list);
        setAgentsCwd(checked);
        setAgent((current) =>
          list.some((entry) => entry.id === current) ? current : list[0]?.id || '',
        );
      },
      (caught) => {
        if (!live) return;
        setAgents([]);
        setAgentsCwd(checked);
        setAgent('');
        if (folderRef.current?.value.trim() === checked) setFolderError(messageOf(caught));
      },
    );
    return () => {
      live = false;
    };
  }, [checked]);
  useEffect(() => {
    let live = true;
    api<string[]>('GET', '/api/models').then(
      (list) => {
        if (live) setModels(list);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  function acceptFolderItem(item: SuggestionItem) {
    setFolder(item.value);
    setEdited(item.value.endsWith('/'));
    setChecked(item.value.trim());
    setError('');
    folderRef.current?.focus();
    if (item.value.endsWith('/')) menu.open();
    else menu.close();
  }
  function acceptMenuItem(index: number) {
    if (field === 'model') {
      const item = modelItems[index];
      if (!item) return;
      setModel(item.value);
      menu.close();
      return;
    }
    const item = folderItems[index];
    if (item) acceptFolderItem(item);
  }
  function openField(next: 'folder' | 'model') {
    setField(next);
    menu.open();
  }
  function onFolderInput(event: Event) {
    setFolder((event.currentTarget as HTMLInputElement).value);
    setEdited(true);
    setFolderError('');
    setError('');
    openField('folder');
  }
  function onModelInput(event: Event) {
    setModel((event.currentTarget as HTMLInputElement).value);
    setError('');
    openField('model');
  }
  function onFieldKeyDown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (menu.onKeyDown(event)) return;
    if (
      menu.isOpen &&
      event.key === 'Tab' &&
      !event.shiftKey &&
      field === 'folder' &&
      currentItems?.length === 1 &&
      currentItems[0]!.value.endsWith('/')
    ) {
      event.preventDefault();
      acceptFolderItem(currentItems[0]!);
    }
  }
  async function submit(event: Event) {
    event.preventDefault();
    if (busy || disconnected) return;
    const folderValue = folder.trim();
    const modelValue = model.trim();
    menu.close();
    setBusy(true);
    setError('');
    try {
      let list = agentsCwd === folderValue ? agents : null;
      if (!list) {
        try {
          list = await api<AgentInfo[]>(
            'GET',
            `/api/agents?cwd=${encodeURIComponent(folderValue)}`,
          );
        } catch (caught) {
          setFolderError(messageOf(caught));
          setBusy(false);
          folderRef.current?.focus();
          return;
        }
        setAgents(list);
        setAgentsCwd(folderValue);
      }
      const chosen = list.some((entry) => entry.id === agent) ? agent : list[0]?.id || '';
      setAgent(chosen);
      const result = await api<NewResponse>('POST', '/api/new', {
        cwd: folderValue,
        agent: chosen,
        ...(modelValue ? { model: modelValue } : {}),
      });
      applySessionEvent({ upsert: [result.row] });
      selectSession(result.id);
      setPanel(null);
      focusOpener(null);
    } catch (caught) {
      setError(messageOf(caught));
      setBusy(false);
      folderRef.current?.focus();
    }
  }
  return html`${menu.menu}<${Panel}
      id="new-panel"
      title="New session"
      busy=${busy}
      buttons=${html`
        <${Button} variant="quiet" id="new-dismiss" onClick=${closePanel}>Dismiss</${Button}>
        <${Button}
          variant="primary"
          id="new-create"
          type="submit"
          form="new-form"
          disabled=${busy || disconnected}
        >
          Create
        </${Button}>
      `}
    >
      <form
        id="new-form"
        class="panel-form"
        onSubmit=${submit}
        onKeyDown=${(event: KeyboardEvent) => {
          if (
            event.defaultPrevented ||
            event.key !== 'Enter' ||
            (event.target as HTMLElement | null)?.tagName !== 'INPUT'
          )
            return;
          event.preventDefault();
          (event.currentTarget as HTMLFormElement).requestSubmit();
        }}
      >
        <label for="new-cwd">Folder</label>
        <input
          id="new-cwd"
          ref=${folderRef}
          value=${folder}
          autocomplete="off"
          spellcheck=${false}
          ...${folderAria}
          aria-invalid=${listError || folderError ? 'true' : undefined}
          onInput=${onFolderInput}
          onFocus=${() => openField('folder')}
          onClick=${() => openField('folder')}
          onBlur=${(event: FocusEvent) => {
            menu.close();
            setChecked((event.currentTarget as HTMLInputElement).value.trim());
          }}
          onKeyDown=${onFieldKeyDown}
        />
        ${
          belowError
            ? html`<p class="field-error" id="new-cwd-error" role="alert">${belowError}</p>`
            : null
        }
        <label for="new-agent">Agent</label>
        <select
          id="new-agent"
          value=${agent}
          disabled=${disconnected || !agents?.length}
          onChange=${(event: Event) => setAgent((event.currentTarget as HTMLSelectElement).value)}
        >
          ${(agents ?? []).map(
            (entry) =>
              html`<option key=${entry.id} value=${entry.id} title=${entry.description || ''}>
                ${entry.id}
              </option>`,
          )}
        </select>
        <label for="new-model">Model</label>
        <input
          id="new-model"
          value=${model}
          autocomplete="off"
          spellcheck=${false}
          placeholder=${agents?.find((entry) => entry.id === agent)?.model || 'default'}
          ...${modelAria}
          onInput=${onModelInput}
          onFocus=${() => openField('model')}
          onClick=${() => openField('model')}
          onBlur=${() => menu.close()}
          onKeyDown=${onFieldKeyDown}
        />
        ${error ? html`<p class="panel-error" id="new-error" role="alert">${error}</p>` : null}
      </form>
    </${Panel}>`;
}

export function Chat({ scrollRef }: { scrollRef: RefObject<HTMLElement | null> }) {
  const selectedId = useStore(store, (state) => state.selectedId);
  const bootError = useStore(store, (state) => state.bootError);
  const row = useStore(store, selectedRow);
  const panel = useStore(store, (state) => state.panel);
  const error = useStreamError();
  if (selectedId === null || bootError) {
    return html`<div class="alerts"><${DisconnectedBanner} /></div>
      <${Empty} />
      ${
        panel?.kind === 'new'
          ? html`<div class="composer-wrap"><${PanelHost} selectedId=${null} /></div>`
          : null
      }`;
  }
  return html`<${Header} />
    <div class="alerts">
      ${
        error
          ? html`<div class="alert" id="session-error" role="alert">
              <span class="alert-lead">
                <${Marker} state="error" sr="Session error" />
              </span>
              <span class="alert-text">${error.message}</span>
            </div>`
          : null
      }
      <${DisconnectedBanner} />
    </div>
    <div class="content" id="content">
      <${Transcript}
        key=${selectedId}
        agent=${row?.agent || 'default'}
        sessionId=${selectedId}
        scrollRef=${scrollRef}
      />
    </div>
    <${Composer} />`;
}
