import { buildSidebar, formatRelativeTime, groupEntries } from '/sessions.js';
import { closeMobile, openNewPanel, selectSession, store, useStore } from '/state.js';
import { Creature, Icon, Marker, html } from '/ui.js';
import { useEffect, useRef, useState } from 'preact/hooks';

function TreeRow({ node }) {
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
  let row;
  if (hasChildren && node.onSelect) {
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
      <button
        type="button"
        class=${`tree-main row${node.rowClass ? ` ${node.rowClass}` : ''}${selected ? ' selected' : ''}`}
        data-id=${node.id || undefined}
        title=${node.title || undefined}
        aria-current=${selected ? 'true' : undefined}
        onClick=${node.onSelect}
      >
        ${agent}${creature}${label}${right}
      </button>
    </div>`;
  } else {
    row = html`<button
      type="button"
      class=${`${rowClass} row`}
      style=${style}
      data-id=${node.id || undefined}
      title=${node.title || undefined}
      aria-expanded=${hasChildren ? (expanded ? 'true' : 'false') : undefined}
      aria-current=${selected ? 'true' : undefined}
      onClick=${node.onSelect ?? node.onToggle}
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
  const [collapsed, setCollapsed] = useState(new Set());
  const [showAll, setShowAll] = useState(new Set());
  const [openSessions, setOpenSessions] = useState(new Set());
  const [otherOpen, setOtherOpen] = useState(false);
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
      sidebar?.querySelector('.tree-row.selected:is(button), .tree-row.selected .tree-main') ??
      sidebar?.querySelector('button')
    )?.focus();
    function onKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMobile();
        return;
      }
      if (event.key !== 'Tab' || !sidebar) return;
      const focusable = [...sidebar.querySelectorAll('button:not(:disabled)')].filter(
        (element) => element.getClientRects().length > 0,
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable.at(-1);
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
    const media = matchMedia('(min-width: 761px)');
    function onChange(event) {
      if (event.matches) closeMobile();
    }
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  const orderRef = useRef();
  const sidebar = buildSidebar(sessions.rows, selectedId, now, orderRef.current);
  orderRef.current = sidebar.memory;
  useEffect(() => {
    if (selectedId === null) return;
    const rows = sessions.rows;
    const parents = [];
    const seen = new Set();
    let current = rows.get(selectedId);
    while (current?.parentId && rows.has(current.parentId) && !seen.has(current.id)) {
      seen.add(current.id);
      parents.push(current.parentId);
      current = rows.get(current.parentId);
    }
    if (parents.length === 0) return;
    setOpenSessions((prev) =>
      parents.every((id) => prev.has(id)) ? prev : new Set([...prev, ...parents]),
    );
  }, [selectedId, sessions.rows]);
  useEffect(() => {
    if (sidebar.selectedGroupCwd) {
      setCollapsed((prev) => {
        if (!prev.has(sidebar.selectedGroupCwd)) return prev;
        const next = new Set(prev);
        next.delete(sidebar.selectedGroupCwd);
        return next;
      });
      if (sidebar.otherProjects.some((group) => group.cwd === sidebar.selectedGroupCwd)) {
        setOtherOpen(true);
      }
    }
  }, [selectedId]);
  function toggleIn(setter, value) {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return next;
    });
  }
  function showLess(group) {
    setShowAll((prev) => {
      const next = new Set(prev);
      next.delete(group.cwd);
      return next;
    });
    const memory = orderRef.current;
    const ids = new Set([...group.visible, ...group.more].map((row) => row.id));
    orderRef.current = {
      ...memory,
      visible: new Set([...memory.visible].filter((id) => !ids.has(id))),
      projects: new Set([...memory.projects].filter((cwd) => cwd !== group.cwd)),
    };
  }
  function treeNode(row, depth, worker = false) {
    const task = (row.prompt || '').trim() || 'New session';
    const workers = worker ? undefined : sidebar.workersByRoot.get(row.id);
    const children = (worker ? row.children : (workers?.tree ?? [])).map((child) =>
      treeNode(child, depth + 1, true),
    );
    const agent = row.agent || 'default';
    return {
      key: row.id,
      id: row.id,
      depth,
      rowClass: worker ? 'worker' : 'session',
      marker: children.length > 0 ? 'arrow' : null,
      agent,
      label: worker
        ? html`<span class="worker-task">${task}</span>`
        : html`<span class="session-title">${task}</span>`,
      title: `${agent}: ${task}`,
      selected: row.id === selectedId,
      expanded: openSessions.has(row.id),
      children,
      childrenLabel:
        children.length > 0
          ? worker
            ? `${children.length} nested ${children.length === 1 ? 'worker' : 'workers'}`
            : workers.summary
          : undefined,
      right: row.displayState
        ? html`<${Marker} state=${row.displayState} />`
        : html`<span class="session-time">${formatRelativeTime(row.activity, now)}</span>`,
      onToggle: () => toggleIn(setOpenSessions, row.id),
      onSelect: () => selectSession(row.id),
    };
  }
  function projectNode(group, depth) {
    const groupCollapsed = collapsed.has(group.cwd);
    const expanded = showAll.has(group.cwd);
    const children = groupEntries(group, expanded).map((entry) =>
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
  const tree = sidebar.groups.map((group) => projectNode(group, 0));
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
      onClick=${(event) => openNewPanel(event.currentTarget)}
    >
      <span class="tree-marker"><${Icon} name="plus" /></span>
      <span class="tree-label">New session</span>
    </button>
    <nav class="tree" id="sessions" aria-label="Projects and sessions">
      <ul class="tree-list">
        ${tree.map((node) => html`<${TreeRow} key=${node.key} node=${node} />`)}
      </ul>
    </nav>
  </aside>`;
}
