import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildSidebar,
  formatRelativeTime,
  groupEntries,
  reasonView,
  recentWindowMs,
  searchItemId,
  sessionName,
  shortPath,
  stateView,
  type SidebarSession,
  type WorkerNode,
} from '../../static/sessions.ts';

const now = 2_000_000_000_000;

function treeIds(nodes: readonly WorkerNode[] | undefined): string[] {
  return (nodes ?? []).flatMap((node) => [node.id, ...treeIds(node.children)]);
}

function session(
  id: string,
  overrides: Partial<SidebarSession & { selected?: boolean }> = {},
): SidebarSession & { selected?: boolean } {
  return {
    id,
    agent: 'default',
    cwd: '/work/alpha',
    activity: now - 1000,
    state: 'idle',
    prompt: `prompt ${id}`,
    ...overrides,
  };
}

test('shortPath shortens the exact home directory and whole path segments only', () => {
  assert.equal(shortPath('/srv/people/bob/project', '/srv/people/bob'), '~/project');
  assert.equal(shortPath('/srv/people/bob', '/srv/people/bob'), '~');
  assert.equal(shortPath('/srv/people/bob/', '/srv/people/bob/'), '~/');
  assert.equal(
    shortPath('/srv/people/bobby/project', '/srv/people/bob'),
    '/srv/people/bobby/project',
  );
  assert.equal(shortPath('/home/bob/project', '/srv/people/bob'), '/home/bob/project');
  assert.equal(shortPath('/home/bob', ''), '/home/bob');
  assert.equal(shortPath('', '/srv/people/bob'), '');
});

test('groups by cwd, orders by activity and resolves duplicate project names', () => {
  const rows = [
    session('a', { cwd: '/home/me/app', activity: now - 5000 }),
    session('b', { cwd: '/home/me/app', activity: now - 1000 }),
    session('c', { cwd: '/other/me/app', activity: now - 30 * recentWindowMs }),
    session('d', { cwd: '/srv/tools', activity: now - 2000 }),
  ];
  const sidebar = buildSidebar(rows, null, now);
  assert.deepEqual(
    sidebar.groups.map((group) => [group.label, group.old]),
    [
      ['home/me/app', false],
      ['tools', false],
      ['other/me/app', true],
    ],
  );
  assert.equal(sidebar.groups[0].cwd, '/home/me/app');
  assert.deepEqual(
    sidebar.groups[0].visible.map((row) => row.id),
    ['b', 'a'],
  );
  assert.equal(sidebar.groups[0].fullPath, '/home/me/app');
});

test('every project shows its first five sessions plus active and selected ones', () => {
  const rows = [
    session('recent', { activity: now - recentWindowMs + 1 }),
    session('boundary', { activity: now - recentWindowMs - 1 }),
    session('active-old', { activity: now - 30 * recentWindowMs, state: 'waiting' }),
    session('failed-old', { activity: now - 30 * recentWindowMs, state: 'error' }),
    session('selected-old', { activity: now - 30 * recentWindowMs }),
    session('plain-old', { activity: now - 30 * recentWindowMs }),
    session('old-parent', { activity: now - 30 * recentWindowMs }),
    session('recent-worker', {
      parentId: 'old-parent',
      agent: 'worker',
      activity: now - 1000,
    }),
  ];
  const sidebar = buildSidebar(rows, 'selected-old', now);
  const main = sidebar.groups.find((group) => group.cwd === '/work/alpha');
  assert.ok(main);
  assert.deepEqual(
    main.visible.map((row) => row.id),
    ['recent', 'boundary', 'active-old', 'failed-old', 'old-parent', 'selected-old'],
  );
  const parentWorkers = sidebar.workersByRoot.get('old-parent');
  assert.ok(parentWorkers);
  assert.ok(treeIds(parentWorkers.tree).includes('recent-worker'));
  assert.deepEqual(
    main.more.map((row) => row.id),
    ['plain-old'],
  );
  assert.equal(main.old, false);
});

test('selected worker keeps an old parent visible and opens its worker list', () => {
  const rows = [
    session('root', { activity: now - 30 * recentWindowMs }),
    session('worker', { parentId: 'root', activity: now - 30 * recentWindowMs }),
    session('nested', { parentId: 'worker', activity: now - 30 * recentWindowMs }),
    session('recent', { activity: now - 1000 }),
  ];
  const sidebar = buildSidebar(rows, 'nested', now);
  const main = sidebar.groups.find((group) => group.cwd === '/work/alpha');
  assert.ok(main);
  assert.ok(main.visible.some((row) => row.id === 'root'));
  const workers = sidebar.workersByRoot.get('root');
  assert.ok(workers);
  assert.deepEqual(
    workers.tree.map((worker) => worker.id),
    ['worker'],
  );
  assert.equal(workers.tree[0].children[0].id, 'nested');
  assert.deepEqual(treeIds(workers.tree), ['worker', 'nested']);
});

test('worker summary counts running, waiting, pending, failed and killed and sorts active first', () => {
  const rows = [
    session('root'),
    session('w-idle', { parentId: 'root', activity: now - 100 }),
    session('w-old-running', { parentId: 'root', state: 'running', activity: now - 5000 }),
    session('w-failed', { parentId: 'root', state: 'error', activity: now - 10 }),
    session('w-killed', { parentId: 'root', state: 'killed', activity: now - 20 }),
    session('w-waiting', { parentId: 'root', state: 'waiting', activity: now - 200 }),
    session('w-pending', { parentId: 'root', state: 'pending', activity: now - 50 }),
    session('w-newest-idle', { parentId: 'root', activity: now - 1 }),
  ];
  const sidebar = buildSidebar(rows, 'root', now);
  const workers = sidebar.workersByRoot.get('root');
  assert.ok(workers);
  assert.equal(workers.summary, '7 workers, 1 running, 1 waiting, 1 pending, 1 failed, 1 killed');
  assert.deepEqual(treeIds(workers.tree), [
    'w-pending',
    'w-waiting',
    'w-old-running',
    'w-newest-idle',
    'w-failed',
    'w-killed',
    'w-idle',
  ]);
  assert.equal(workers.tree.find((worker) => worker.id === 'w-failed')?.displayState, 'error');
  assert.equal(workers.tree.find((worker) => worker.id === 'w-killed')?.displayState, 'killed');
});

test('project rows get a dot only for meaningful state, including active workers', () => {
  const rows = [
    session('idle', { cwd: '/a', state: 'idle' }),
    session('failed', { cwd: '/b', state: 'error', activity: now - 30 * recentWindowMs }),
    session('parent', { cwd: '/c', state: 'idle' }),
    session('child', { cwd: '/c', parentId: 'parent', state: 'running' }),
    session('error-parent', { cwd: '/d', state: 'idle' }),
    session('error-child', { cwd: '/d', parentId: 'error-parent', state: 'error' }),
    session('killed-parent', { cwd: '/e', state: 'idle' }),
    session('killed-child', { cwd: '/e', parentId: 'killed-parent', state: 'killed' }),
  ];
  const sidebar = buildSidebar(rows, null, now);
  const all = new Map(
    sidebar.groups.flatMap((group) => group.visible).map((row) => [row.id, row.displayState]),
  );
  assert.equal(all.get('idle'), undefined);
  assert.equal(all.get('failed'), 'error');
  assert.equal(sidebar.groups.find((group) => group.cwd === '/b')?.old, true);
  assert.equal(all.get('parent'), 'running');
  assert.equal(all.get('error-parent'), 'error');
  assert.equal(all.get('killed-parent'), 'killed');
  assert.equal(sidebar.workersByRoot.get('parent')?.summary, '1 worker, 1 running');
  assert.equal(sidebar.workersByRoot.has('idle'), false);
});

test('projects with only old sessions come last with the old flag', () => {
  const rows = [
    session('recent', { cwd: '/recent', activity: now - 1000 }),
    session('old-a', { cwd: '/old-a', activity: now - 30 * recentWindowMs }),
    session('old-b', { cwd: '/old-a', activity: now - 20 * recentWindowMs }),
    session('old-c', { cwd: '/old-c', activity: now - 10 * recentWindowMs, state: 'error' }),
  ];
  const sidebar = buildSidebar(rows, null, now);
  assert.deepEqual(
    sidebar.groups.map((group) => [group.cwd, group.old]),
    [
      ['/recent', false],
      ['/old-a', true],
      ['/old-c', true],
    ],
  );
  assert.deepEqual(
    sidebar.groups[1].visible.map((row) => row.id),
    ['old-b', 'old-a'],
  );
});

test('the seven-day limit alone decides whether a project is old', () => {
  const oldSidebar = buildSidebar(
    [session('old', { cwd: '/work/old', activity: now - recentWindowMs - 1 })],
    null,
    now,
  );
  assert.equal(oldSidebar.groups[0]?.old, true);
  const recentSidebar = buildSidebar(
    [session('recent', { cwd: '/work/recent', activity: now - recentWindowMs + 1 })],
    null,
    now,
  );
  assert.equal(recentSidebar.groups[0]?.old, false);
});

test('formats relative times quietly', () => {
  assert.equal(formatRelativeTime(now - 10_000, now), 'now');
  assert.equal(formatRelativeTime(now - 90_000, now), '1m');
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3h');
  assert.equal(formatRelativeTime(now - 2 * 86400_000, now), '2d');
  assert.equal(formatRelativeTime(now - 15 * 86400_000, now), '2w');
  assert.equal(formatRelativeTime(now - 90 * 86400_000, now), '3mo');
});

test('activity and state changes keep project, session and worker order fixed', () => {
  const rows = [
    session('older', { cwd: '/work/a', activity: now - 5000 }),
    session('newer', { cwd: '/work/a', activity: now - 1000 }),
    session('zeta', { cwd: '/work/z', activity: now - 500 }),
    session('root', { cwd: '/work/a', activity: now - 3000 }),
    session('w-running', { parentId: 'root', state: 'running', activity: now - 9000 }),
    session('w-idle', { parentId: 'root', activity: now - 2000 }),
  ];
  const first = buildSidebar(rows, null, now);
  assert.deepEqual(
    first.groups.map((group) => group.label),
    ['a', 'z'],
  );
  const project = first.groups[0];
  assert.deepEqual(
    project.visible.map((row) => row.id),
    ['newer', 'root', 'older'],
  );
  assert.deepEqual(treeIds(first.workersByRoot.get('root')?.tree), ['w-running', 'w-idle']);
  const changed: SidebarSession[] = rows.map((row) => {
    if (row.id === 'older') return { ...row, activity: now - 100, state: 'waiting' };
    if (row.id === 'zeta') return { ...row, activity: now - 50 };
    if (row.id === 'w-running') return { ...row, state: 'idle', activity: now - 10 };
    if (row.id === 'w-idle') return { ...row, state: 'error', activity: now - 40 };
    return row;
  });
  const second = buildSidebar(changed, null, now + 1000, first.memory);
  assert.deepEqual(
    second.groups.map((group) => group.label),
    ['a', 'z'],
  );
  assert.deepEqual(
    second.groups[0].visible.map((row) => row.id),
    ['newer', 'root', 'older'],
  );
  assert.deepEqual(treeIds(second.workersByRoot.get('root')?.tree), ['w-running', 'w-idle']);
  assert.equal(second.groups[0].visible.find((row) => row.id === 'older')?.displayState, 'waiting');
  assert.equal(second.workersByRoot.get('root')?.summary, '2 workers, 1 failed');
});

test('new sessions and workers go on top and new projects land alphabetically', () => {
  const rows = [
    session('older', { cwd: '/work/a', activity: now - 1000 }),
    session('root', { cwd: '/work/a', activity: now - 5000 }),
    session('worker', { parentId: 'root', activity: now - 1000 }),
  ];
  const first = buildSidebar(rows, null, now);
  const next = [
    ...rows,
    session('new-session', { cwd: '/work/a', activity: now - 2000 }),
    session('new-worker', { parentId: 'root', activity: now - 2000 }),
    session('project', { cwd: '/work/aa', activity: now - 2000 }),
  ];
  const second = buildSidebar(next, null, now, first.memory);
  assert.deepEqual(
    second.groups.map((group) => group.label),
    ['a', 'aa'],
  );
  assert.equal(second.groups[0].visible[0].id, 'new-session');
  assert.deepEqual(treeIds(second.workersByRoot.get('root')?.tree), ['new-worker', 'worker']);
});

test('projects show five recent sessions plus always-visible active and selected ones', () => {
  const rows = [];
  for (let i = 0; i < 7; i++) {
    rows.push(session(`recent-${i}`, { activity: now - (10 + i) * 1000 }));
  }
  rows.push(session('old-1', { activity: now - 30 * recentWindowMs }));
  rows.push(session('old-2', { activity: now - 40 * recentWindowMs }));
  rows.push(session('active-old', { activity: now - 50 * recentWindowMs, state: 'running' }));
  rows.push(session('selected-old', { activity: now - 60 * recentWindowMs }));
  const sidebar = buildSidebar(rows, 'selected-old', now);
  const group = sidebar.groups[0];
  assert.deepEqual(
    group.visible.map((row) => row.id),
    ['recent-0', 'recent-1', 'recent-2', 'recent-3', 'recent-4', 'active-old', 'selected-old'],
  );
  assert.deepEqual(
    group.more.map((row) => row.id),
    ['recent-5', 'recent-6', 'old-1', 'old-2'],
  );
});

test('a recent project fills its five slots with older sessions', () => {
  const rows = [
    session('recent', { activity: now - 1000 }),
    ...Array.from({ length: 6 }, (_, i) =>
      session(`old-${i}`, { activity: now - (30 + i) * recentWindowMs }),
    ),
  ];
  const sidebar = buildSidebar(rows, null, now);
  const group = sidebar.groups[0];
  assert.equal(group.old, false);
  assert.deepEqual(
    group.visible.map((row) => row.id),
    ['recent', 'old-0', 'old-1', 'old-2', 'old-3'],
  );
  assert.deepEqual(
    group.more.map((row) => row.id),
    ['old-4', 'old-5'],
  );
});

test('fixed visibility and order survive new arrivals and going idle until Show less', () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push(session(`s-${i}`, { activity: now - (i + 1) * 1000 }));
  const first = buildSidebar(rows, null, now);
  assert.deepEqual(
    first.groups[0].visible.map((row) => row.id),
    ['s-0', 's-1', 's-2', 's-3', 's-4'],
  );
  const withNew = [...rows, session('s-new', { activity: now - 100 })];
  const second = buildSidebar(withNew, null, now + 1000, first.memory);
  assert.deepEqual(
    second.groups[0].visible.map((row) => row.id),
    ['s-new', 's-0', 's-1', 's-2', 's-3', 's-4'],
  );
  const goneOld: SidebarSession[] = withNew.map((row) =>
    row.id === 's-4' ? { ...row, activity: now - 30 * recentWindowMs, state: 'idle' } : row,
  );
  const third = buildSidebar(goneOld, null, now + 30 * recentWindowMs, second.memory);
  assert.ok(third.groups[0].visible.some((row) => row.id === 's-4'));
  const ids = new Set([...third.groups[0].visible, ...third.groups[0].more].map((row) => row.id));
  const afterLess = buildSidebar(goneOld, null, now + 30 * recentWindowMs, {
    ...third.memory,
    visible: new Set([...third.memory.visible].filter((id) => !ids.has(id))),
    projects: new Set([...third.memory.projects].filter((cwd) => cwd !== '/work/alpha')),
  });
  assert.deepEqual(
    afterLess.groups[0].visible.map((row) => row.id),
    ['s-new', 's-0', 's-1', 's-2', 's-3'],
  );
  assert.equal(afterLess.groups[0].old, true);
});

test('old projects use the limit of five and become recent when active again', () => {
  const rows = [];
  for (let i = 0; i < 7; i++) {
    rows.push(
      session(`old-${i}`, {
        cwd: '/work/old',
        activity: now - (30 + i) * recentWindowMs,
      }),
    );
  }
  const first = buildSidebar(rows, null, now);
  assert.equal(first.groups.length, 1);
  const other = first.groups[0];
  assert.equal(other.old, true);
  assert.deepEqual(
    other.visible.map((row) => row.id),
    ['old-0', 'old-1', 'old-2', 'old-3', 'old-4'],
  );
  assert.deepEqual(
    other.more.map((row) => row.id),
    ['old-5', 'old-6'],
  );
  const activated: SidebarSession[] = rows.map((row) =>
    row.id === 'old-6' ? { ...row, state: 'waiting' } : row,
  );
  const second = buildSidebar(activated, null, now, first.memory);
  assert.equal(second.groups[0].old, false);
  assert.deepEqual(
    second.groups[0].visible.map((row) => row.id),
    ['old-0', 'old-1', 'old-2', 'old-3', 'old-4', 'old-6'],
  );
  const idleAgain: SidebarSession[] = activated.map((row) =>
    row.id === 'old-6' ? { ...row, state: 'idle' } : row,
  );
  const third = buildSidebar(idleAgain, null, now + 1000, second.memory);
  assert.ok(third.groups.some((group) => group.visible.some((row) => row.id === 'old-6')));
  assert.equal(third.groups[0].old, false);
});

test('Show less is the last item of an expanded group', () => {
  const rows = [];
  for (let i = 0; i < 7; i++) rows.push(session(`s-${i}`, { activity: now - (i + 1) * 1000 }));
  const group = buildSidebar(rows, null, now).groups[0];
  assert.ok(group);
  const collapsed = groupEntries(group, false);
  assert.deepEqual(
    collapsed.map((entry) => (entry.kind === 'session' ? entry.row.id : entry.text)),
    ['s-0', 's-1', 's-2', 's-3', 's-4', 'Show 2 more'],
  );
  const expanded = groupEntries(group, true);
  assert.deepEqual(
    expanded.map((entry) => (entry.kind === 'session' ? entry.row.id : entry.text)),
    ['s-0', 's-1', 's-2', 's-3', 's-4', 's-5', 's-6', 'Show less'],
  );
});

test('empty idle sessions without workers are hidden before grouping', () => {
  const rows = [
    session('named', { prompt: 'Real prompt' }),
    session('empty-idle', { prompt: '' }),
    session('empty-selected', { prompt: '', selected: true }),
    session('empty-pending', { prompt: '', state: 'pending' }),
    session('empty-running', { prompt: '', state: 'running' }),
    session('empty-failed', { prompt: '', state: 'error' }),
    session('empty-parent', { prompt: '' }),
    session('worker-child', { prompt: '', parentId: 'empty-parent' }),
    session('only-empty-project', { cwd: '/work/empty', prompt: '' }),
    session('only-empty-other', { cwd: '/work/other-empty', prompt: '' }),
  ];
  const sidebar = buildSidebar(rows, 'empty-selected', now);
  const alpha = sidebar.groups.find((group) => group.cwd === '/work/alpha');
  assert.ok(alpha);
  const visible = [...alpha.visible, ...alpha.more].map((row) => row.id);
  assert.deepEqual(visible.sort(), [
    'empty-failed',
    'empty-parent',
    'empty-pending',
    'empty-running',
    'empty-selected',
    'named',
  ]);
  assert.equal(visible.includes('empty-idle'), false);
  assert.equal(visible.includes('worker-child'), false);
  assert.equal(
    sidebar.groups.some((group) => group.cwd === '/work/empty'),
    false,
  );
  assert.equal(
    sidebar.groups.some((group) => group.cwd === '/work/other-empty'),
    false,
  );
});

test('hidden empty sessions do not count towards newest five or Show more', () => {
  const rows = [
    session('one', { prompt: 'one', activity: now - 1000 }),
    session('two', { prompt: 'two', activity: now - 2000 }),
    session('three', { prompt: 'three', activity: now - 3000 }),
    session('four', { prompt: 'four', activity: now - 4000 }),
    session('five', { prompt: 'five', activity: now - 5000 }),
    session('six', { prompt: 'six', activity: now - 6000 }),
    session('empty-newer', { prompt: '', activity: now - 10 }),
    session('empty-newer-2', { prompt: '', activity: now - 20 }),
  ];
  const sidebar = buildSidebar(rows, null, now);
  const group = sidebar.groups.find((entry) => entry.cwd === '/work/alpha');
  assert.ok(group);
  assert.deepEqual(group.visible.map((row) => row.id).sort(), [
    'five',
    'four',
    'one',
    'three',
    'two',
  ]);
  assert.deepEqual(
    group.more.map((row) => row.id),
    ['six'],
  );
  assert.equal(group.more.length, 1);
});

test('stateView maps session states for markers', () => {
  assert.deepEqual(stateView('error'), { marker: 'failed', label: 'failed', tone: 'error' });
  assert.deepEqual(stateView('killed'), {
    marker: 'failed',
    label: 'killed',
    tone: 'error',
  });
  assert.deepEqual(stateView('running'), { marker: 'running', label: 'running', tone: 'running' });
  assert.deepEqual(stateView('sideways'), {
    marker: 'pending',
    label: 'sideways',
    tone: 'neutral',
  });
  assert.equal(stateView(''), undefined);
});

test('reasonView maps worker report reasons for markers', () => {
  assert.equal(reasonView('stop'), undefined);
  assert.equal(reasonView(), undefined);
  assert.deepEqual(reasonView('error'), { marker: 'failed', label: 'failed', tone: 'error' });
  assert.deepEqual(reasonView('aborted'), { marker: 'stop', label: 'aborted', tone: 'waiting' });
  assert.deepEqual(reasonView('length'), { marker: 'stop', label: 'length', tone: 'waiting' });
  assert.deepEqual(reasonView('other'), { marker: 'stop', label: 'other', tone: 'waiting' });
});

test('session titles win over prompts and titled sessions stay visible before a prompt', () => {
  assert.equal(sessionName({ title: 'Title', prompt: 'Prompt' }), 'Title');
  assert.equal(sessionName({ prompt: ' Prompt \n' }), 'Prompt');
  assert.equal(sessionName({ title: '  ', prompt: 'Prompt' }), 'Prompt');
  assert.equal(sessionName({ prompt: '   ' }), '');
  assert.equal(sessionName({}), '');

  const rows = [
    session('titled', { title: 'Named session', prompt: '' }),
    session('untitled', { prompt: '' }),
  ];
  const sidebar = buildSidebar(rows, null, now);
  const visible = sidebar.groups.flatMap((group) => group.visible).map((row) => row.id);
  assert.ok(visible.includes('titled'));
  assert.ok(!visible.includes('untitled'));
});

test('only message search matches carry a transcript item link', () => {
  const user = { role: 'user' as const, excerpt: 'needle', itemId: 'user:r1' };
  const answer = { role: 'assistant' as const, excerpt: 'needle', itemId: 'm:1' };
  assert.equal(searchItemId({ match: 'user', matches: [user] }), 'user:r1');
  assert.equal(searchItemId({ match: 'answer', matches: [answer] }), 'm:1');
  assert.equal(searchItemId({ match: 'folder', matches: [user] }), null);
  assert.equal(searchItemId({ match: 'title', matches: [] }), null);
  assert.equal(searchItemId({ match: 'user', matches: [{ role: 'user', excerpt: 'old' }] }), null);
});
