import type { SearchResult, SessionState } from '@slopq/cli';
import type { ComponentChild } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

import {
  ancestorIds,
  buildSidebar,
  formatRelativeTime,
  groupEntries,
  searchItemId,
  sessionName,
  stateView,
  type SidebarGroup,
  type SidebarMemory,
  type SidebarSession,
  type WorkerNode,
} from './sessions.ts';
import {
  api,
  applyHashChange,
  closeMobile,
  messageOf,
  openNewPanel,
  selectSession,
  store,
  useStore,
} from './state.ts';
import { Creature, Icon, Marker, html } from './ui.ts';
import { sessionHash } from './url.ts';

interface SearchState {
  text: string;
  results: SearchResult[];
  error: string;
}

interface TreeRowNode {
  key: string;
  id?: string;
  depth: number;
  rowClass?: string;
  marker?: string | null;
  agent?: string;
  label: ComponentChild;
  title?: string;
  selected?: boolean;
  expanded?: boolean;
  children: TreeRowNode[];
  childrenLabel?: string;
  right?: ComponentChild;
  href?: string;
  onToggle?: () => void;
}

type TreeRowData = SidebarSession & {
  displayState?: SessionState;
  children?: WorkerNode[];
};

const emptySearch: SearchState = { text: '', results: [], error: '' };

function TreeRow({ node }: { node: TreeRowNode }) {
  const selected = Boolean(node.selected);
  const marker = node.marker === 'arrow' ? html`<${Icon} name="arrow" class="chevron" />` : null;
  const creature = node.agent
    ? html`<${Creature} name=${node.agent} class="tree-creature" />`
    : null;
  const agent = node.agent ? html`<span class="sr-only">${node.agent}</span>` : null;
  const label = html`<span class="tree-label">${node.label}</span>`;
  const right = node.right ? html`<span class="tree-right">${node.right}</span>` : null;
  const style = `--depth:${node.depth}`;
  const children = node.children;
  const hasChildren = children.length > 0;
  const expanded = Boolean(node.expanded);
  const rowClass = `tree-row${node.rowClass ? ` ${node.rowClass}` : ''}${selected ? ' selected' : ''}`;
  function linkClick() {
    closeMobile();
    if (node.href && location.hash === node.href) applyHashChange();
  }
  let row;
  if (hasChildren && node.href) {
    row = html`<div class=${rowClass} style=${style}>
      <button
        type="button"
        class="tree-toggle"
        aria-expanded=${expanded ? 'true' : 'false'}
        aria-label=${node.childrenLabel || 'Toggle children'}
        title=${node.childrenLabel || undefined}
        onClick=${node.onToggle}
      >
        ${marker}
      </button>
      <a
        href=${node.href}
        class=${`tree-main row${node.rowClass ? ` ${node.rowClass}` : ''}${selected ? ' selected' : ''}`}
        data-id=${node.id || undefined}
        title=${node.title || undefined}
        aria-current=${selected ? 'true' : undefined}
        onClick=${linkClick}
      >
        ${agent}${creature}${label}${right}
      </a>
    </div>`;
  } else if (node.href) {
    row = html`<a
      href=${node.href}
      class=${`${rowClass} row`}
      style=${style}
      data-id=${node.id || undefined}
      title=${node.title || undefined}
      aria-current=${selected ? 'true' : undefined}
      onClick=${linkClick}
    >
      <span class="tree-marker">${marker}</span>
      ${agent}${creature}${label}${right}
    </a>`;
  } else {
    row = html`<button
      type="button"
      class=${`${rowClass} row`}
      style=${style}
      data-id=${node.id || undefined}
      title=${node.title || undefined}
      aria-expanded=${hasChildren ? (expanded ? 'true' : 'false') : undefined}
      onClick=${node.onToggle}
    >
      <span class="tree-marker">${marker}</span>
      ${agent}${creature}${label}${right}
    </button>`;
  }
  return html`<li>
    ${row}
    ${
      hasChildren && expanded
        ? html`<ul class="tree-children">
            ${children.map((child) => html`<${TreeRow} key=${child.key} node=${child} />`)}
          </ul>`
        : null
    }
  </li>`;
}

export function Sidebar() {
  const sessions = useStore(store, (state) => state.sessions);
  const selectedId = useStore(store, (state) => state.selectedId);
  const mobileOpen = useStore(store, (state) => state.mobileOpen);
  const ready = useStore(store, (state) => state.ready);
  const bootError = useStore(store, (state) => state.bootError);
  const disconnected = useStore(store, (state) => state.disconnected);
  const [now, setNow] = useState(Date.now());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [showAll, setShowAll] = useState<Set<string>>(new Set());
  const [openSessions, setOpenSessions] = useState<Set<string>>(new Set());
  const [otherOpen, setOtherOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<SearchState>(emptySearch);
  const [retry, setRetry] = useState(0);
  const trimmed = query.trim();
  const searching = trimmed !== '';
  const complete = search.text === trimmed;
  const treeScroll = useRef(0);
  const searchSelection = useRef<string | null>(selectedId);
  const searchResults = search.results.slice(0, 100);
  const hasMore = search.results.length > searchResults.length;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const wasMobileOpen = useRef(false);
  useEffect(() => {
    const sidebar = document.getElementById('sidebar');
    if (!mobileOpen) {
      if (wasMobileOpen.current && store.get().panel?.kind !== 'new') {
        const menu = document.getElementById('menu-btn');
        if (menu?.getClientRects().length) menu.focus();
      }
      wasMobileOpen.current = false;
      return;
    }
    wasMobileOpen.current = true;
    (
      sidebar?.querySelector<HTMLElement>(
        '.tree-row.selected:is(button, a), .tree-row.selected .tree-main',
      ) ?? sidebar?.querySelector<HTMLElement>('button')
    )?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Tab' || !sidebar) return;
      const focusable = [
        ...sidebar.querySelectorAll<HTMLElement>(
          'button:not(:disabled), a[href], input:not(:disabled)',
        ),
      ].filter((element) => element.getClientRects().length > 0);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable.at(-1)!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      const sidebar = document.getElementById('sidebar');
      const input = sidebar?.querySelector<HTMLInputElement>('.search-input');
      if (input?.value.trim() && sidebar?.contains(document.activeElement)) {
        event.preventDefault();
        if (document.activeElement !== input) input?.focus();
        setQuery('');
      } else if (mobileOpen) {
        event.preventDefault();
        closeMobile();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen]);
  useEffect(() => {
    const media = matchMedia('(min-width: 761px)');
    function onChange(event: MediaQueryListEvent) {
      if (event.matches) closeMobile();
    }
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  function changeQuery(value: string) {
    const nav = document.getElementById('sessions');
    if (nav && value.trim() && !searching) treeScroll.current = nav.scrollTop;
    setQuery(value);
  }
  useEffect(() => {
    if (!trimmed) {
      setSearch(emptySearch);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const url = `/api/search?q=${encodeURIComponent(trimmed)}`;
        const results = await api<SearchResult[]>('GET', url, undefined, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted)
          setSearch({ text: trimmed, results: results ?? [], error: '' });
      } catch (error) {
        if (!controller.signal.aborted)
          setSearch({ text: trimmed, results: [], error: messageOf(error) });
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed, disconnected, retry]);
  useLayoutEffect(() => {
    const nav = document.getElementById('sessions');
    if (nav) nav.scrollTop = searching ? 0 : treeScroll.current;
    if (searching) searchSelection.current = selectedId;
    else if (nav && selectedId !== searchSelection.current)
      nav.querySelector<HTMLElement>('.tree-row.selected')?.scrollIntoView({ block: 'nearest' });
  }, [searching]);
  const orderRef = useRef<SidebarMemory | undefined>(undefined);
  const sidebar = buildSidebar(sessions.rows, selectedId, now, orderRef.current);
  orderRef.current = sidebar.memory;
  useEffect(() => {
    if (selectedId === null) return;
    const parents = ancestorIds(sessions.rows, selectedId);
    if (parents.length === 0) return;
    setOpenSessions((prev) =>
      parents.every((id) => prev.has(id)) ? prev : new Set([...prev, ...parents]),
    );
  }, [selectedId, sessions.rows]);
  useEffect(() => {
    const selectedCwd = sidebar.selectedGroupCwd;
    if (!selectedCwd) return;
    setCollapsed((prev) => {
      if (!prev.has(selectedCwd)) return prev;
      const next = new Set(prev);
      next.delete(selectedCwd);
      return next;
    });
    if (sidebar.otherProjects.some((group) => group.cwd === selectedCwd)) setOtherOpen(true);
  }, [selectedId]);
  function toggleIn(
    setter: (update: (current: Set<string>) => Set<string>) => void,
    value: string,
  ) {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return next;
    });
  }
  function showLess(group: SidebarGroup) {
    setShowAll((prev) => {
      const next = new Set(prev);
      next.delete(group.cwd);
      return next;
    });
    const memory = orderRef.current;
    if (!memory) return;
    const ids = new Set([...group.visible, ...group.more].map((row) => row.id));
    orderRef.current = {
      ...memory,
      visible: new Set([...memory.visible].filter((id) => !ids.has(id))),
      projects: new Set([...memory.projects].filter((cwd) => cwd !== group.cwd)),
    };
  }
  function treeNode(
    row: TreeRowData,
    depth: number,
    worker = false,
    flat = false,
    href = sessionHash(row.id),
  ): TreeRowNode {
    const task = sessionName(row) || 'New session';
    const workers = worker || flat ? undefined : sidebar.workersByRoot.get(row.id);
    const children = flat
      ? []
      : (worker ? (row.children ?? []) : (workers?.tree ?? [])).map((child) =>
          treeNode(child, depth + 1, true),
        );
    const agent = row.agent || 'default';
    const excerpt =
      flat && (row.match !== 'title' || row.excerpt?.startsWith('…')) ? row.excerpt : null;
    const project = flat ? (row.cwd || '').split(/[\\/]/).filter(Boolean).pop() : '';
    const displayState =
      row.displayState ?? (flat && stateView(row.state)?.marker ? row.state : undefined);
    return {
      key: row.id,
      id: row.id,
      depth,
      rowClass: `${worker ? 'worker' : 'session'}${flat ? ' result-row' : ''}`,
      marker: children.length > 0 ? 'arrow' : null,
      agent,
      label: html`<span class=${worker ? 'worker-task' : 'session-title'}>${task}</span>${
          excerpt ? html`<span class="worker-task">${excerpt}</span>` : null
        }`,
      title: `${agent}: ${project ? `${project} — ` : ''}${task}`,
      selected: row.id === selectedId,
      expanded: openSessions.has(row.id),
      children,
      childrenLabel:
        children.length > 0
          ? worker
            ? `${children.length} nested ${children.length === 1 ? 'worker' : 'workers'}`
            : workers?.summary
          : undefined,
      right: displayState
        ? html`<${Marker} state=${displayState} />`
        : html`<span class="session-time">${formatRelativeTime(row.activity, now)}</span>`,
      onToggle: () => toggleIn(setOpenSessions, row.id),
      href,
    };
  }
  function projectNode(group: SidebarGroup, depth: number): TreeRowNode {
    const groupCollapsed = collapsed.has(group.cwd);
    const expanded = showAll.has(group.cwd);
    const children = groupEntries(group, expanded).map((entry): TreeRowNode =>
      entry.kind === 'session'
        ? treeNode(entry.row, depth + 1)
        : {
            key: `more-${group.cwd}`,
            depth: depth + 1,
            rowClass: 'more',
            label: entry.text,
            expanded: entry.expanded,
            children: [],
            onToggle: () => (expanded ? showLess(group) : toggleIn(setShowAll, group.cwd)),
          },
    );
    return {
      key: `project-${group.cwd}`,
      depth,
      rowClass: 'project-row',
      marker: 'arrow',
      label: html`<span class="project-name">${group.label}</span>`,
      title: group.fullPath,
      expanded: !groupCollapsed,
      children,
      childrenLabel: `${group.label} sessions`,
      onToggle: () => toggleIn(setCollapsed, group.cwd),
      right: groupCollapsed
        ? html`<span class="project-trail">
            ${group.displayState ? html`<${Marker} state=${group.displayState} />` : null}
            <span>${group.count}</span>
          </span>`
        : undefined,
    };
  }
  const tree: TreeRowNode[] = sidebar.groups.map((group) => projectNode(group, 0));
  if (sidebar.otherProjects.length > 0) {
    tree.push({
      key: 'other-projects',
      depth: 0,
      rowClass: 'project-row',
      marker: 'arrow',
      label: html`<span class="project-name">Other projects</span>`,
      title: 'Other projects',
      expanded: otherOpen,
      children: sidebar.otherProjects.map((group) => projectNode(group, 1)),
      childrenLabel: 'Other projects',
      onToggle: () => setOtherOpen((value) => !value),
      right: html`<span class="project-trail"><span>${sidebar.otherProjects.length}</span></span>`,
    });
  }
  function renderSearch() {
    const note = search.error
      ? html`<li class="search-note search-error" role="alert">${search.error}</li>`
      : search.results.length
        ? null
        : html`<li class="search-note">No matches</li>`;
    return html`<ul
      class=${`tree-list search-results${complete ? '' : ' dimmed'}`}
      aria-busy=${complete ? 'false' : 'true'}
    >
      ${searchResults.map((result) => {
        const live = sessions.rows.get(result.id);
        return html`<${TreeRow}
          key=${result.id}
          node=${treeNode(
            live ? { ...result, ...live } : result,
            0,
            Boolean(result.parentId),
            true,
            sessionHash(result.id, searchItemId(result)),
          )}
        />`;
      })}
      ${complete ? note : null}
      ${
        hasMore
          ? html`<li class="search-note">
              Showing first 100 results. Refine the search to see more.
            </li>`
          : null
      }
    </ul>`;
  }
  return html`<aside
    class=${`sidebar${mobileOpen ? ' open' : ''}`}
    id="sidebar"
    aria-label="Sessions"
  >
    <div class="brand tree-row" style="--depth:0">
      <span class="tree-marker"><${Icon} name="logo" /></span>
      <span class="tree-label">slopq</span>
    </div>
    <button
      type="button"
      class="tree-row row"
      id="new-btn"
      style="--depth:0"
      disabled=${!ready || Boolean(bootError) || disconnected}
      onClick=${(event: MouseEvent) => openNewPanel(event.currentTarget as HTMLElement)}
    >
      <span class="tree-marker"><${Icon} name="plus" /></span>
      <span class="tree-label">New session</span>
    </button>
    <label class="tree-row search-row">
      <span class="tree-marker"><${Icon} name="search" /></span>
      <input
        type="search"
        class="search-input"
        placeholder="Search"
        aria-label="Search sessions"
        autocomplete="off"
        value=${query}
        onInput=${(event: Event) => changeQuery((event.currentTarget as HTMLInputElement).value)}
        onKeyDown=${(event: KeyboardEvent) => {
          if (event.key !== 'Enter' || event.isComposing) return;
          if (search.error && complete) {
            event.preventDefault();
            setRetry((value) => value + 1);
            return;
          }
          if (!complete || !search.results.length) return;
          event.preventDefault();
          const first = search.results[0];
          selectSession(first.id, searchItemId(first));
        }}
      />
    </label>
    <nav class="tree" id="sessions" aria-label="Projects and sessions">
      ${
        searching
          ? renderSearch()
          : html`<ul class="tree-list">
              ${tree.map((node) => html`<${TreeRow} key=${node.key} node=${node} />`)}
            </ul>`
      }
    </nav>
  </aside>`;
}
