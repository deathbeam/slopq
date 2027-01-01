import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applySettling,
  buildSidebar,
  formatRelativeTime,
  groupEntries,
  reasonView,
  reconcileSettle,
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

test('groups by cwd, orders projects alphabetically and resolves duplicate project names', () => {
  const rows = [
    session('a', { cwd: '/home/me/app', activity: now - 5000 }),
    session('b', { cwd: '/home/me/app', activity: now - 1000 }),
    session('c', { cwd: '/other/me/app', activity: now - 3000 }),
    session('d', { cwd: '/srv/tools', activity: now - 2000 }),
  ];
  const sidebar = buildSidebar(rows, null);
  assert.deepEqual(
    sidebar.groups.map((group) => group.label),
    ['home/me/app', 'other/me/app', 'tools'],
  );
  assert.equal(sidebar.groups[0].cwd, '/home/me/app');
  assert.deepEqual(
    sidebar.groups[0].visible.map((row) => row.id),
    ['b', 'a'],
  );
  assert.equal(sidebar.groups[0].fullPath, '/home/me/app');
});

test('active projects show all active chats plus the selected root, with no limit on active chats', () => {
  const rows = [
    session('recent-idle', { activity: now - 1000 }),
    session('active-unsettled', { active: true, state: 'idle', activity: now - 9000 }),
    session('active-running', { active: false, state: 'running', activity: now - 8000 }),
    session('parent', { active: false, state: 'idle', activity: now - 7000 }),
    session('worker', { parentId: 'parent', state: 'running', activity: now - 100 }),
    session('selected', { activity: now - 30_000 }),
  ];
  const sidebar = buildSidebar(rows, 'selected');
  const main = sidebar.groups.find((group) => group.cwd === '/work/alpha');
  assert.ok(main);
  assert.equal(main.active, true);
  assert.deepEqual(
    main.visible.map((row) => row.id),
    ['parent', 'active-running', 'active-unsettled', 'selected'],
  );
  assert.deepEqual(
    main.more.map((row) => row.id),
    ['recent-idle'],
  );
});

test('selected worker keeps its parent visible and opens its worker list', () => {
  const rows = [
    session('root', { activity: now - 3000 }),
    session('worker', { parentId: 'root', activity: now - 3000 }),
    session('nested', { parentId: 'worker', activity: now - 3000 }),
    session('recent', { activity: now - 1000 }),
  ];
  const sidebar = buildSidebar(rows, 'nested');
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
  const sidebar = buildSidebar(rows, 'root');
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
    session('failed', { cwd: '/b', state: 'error' }),
    session('parent', { cwd: '/c', state: 'idle' }),
    session('child', { cwd: '/c', parentId: 'parent', state: 'running' }),
    session('error-parent', { cwd: '/d', state: 'idle' }),
    session('error-child', { cwd: '/d', parentId: 'error-parent', state: 'error' }),
    session('killed-parent', { cwd: '/e', state: 'idle' }),
    session('killed-child', { cwd: '/e', parentId: 'killed-parent', state: 'killed' }),
  ];
  const sidebar = buildSidebar(rows, null);
  const all = new Map(
    sidebar.groups.flatMap((group) => group.visible).map((row) => [row.id, row.displayState]),
  );
  assert.equal(all.get('idle'), undefined);
  assert.equal(all.get('failed'), 'error');
  assert.equal(all.get('parent'), 'running');
  assert.equal(all.get('error-parent'), 'error');
  assert.equal(all.get('killed-parent'), 'killed');
  assert.equal(sidebar.workersByRoot.get('parent')?.summary, '1 worker, 1 running');
  assert.equal(sidebar.workersByRoot.has('idle'), false);
});

test('project header state comes only from active chats', () => {
  const rows = [
    session('settled-failed', { cwd: '/a', state: 'error', active: false }),
    session('active-idle', { cwd: '/b', state: 'idle', active: true }),
    session('working-parent', { cwd: '/c', state: 'idle', active: false }),
    session('working-child', { cwd: '/c', parentId: 'working-parent', state: 'running' }),
    session('active-failed', { cwd: '/d', state: 'error', active: true }),
  ];
  const sidebar = buildSidebar(rows, null);
  function group(cwd: string) {
    return sidebar.groups.find((item) => item.cwd === cwd);
  }
  assert.equal(group('/a')?.displayState, undefined);
  assert.equal(group('/a')?.visible[0].displayState, 'error');
  assert.equal(group('/b')?.displayState, undefined);
  assert.equal(group('/c')?.displayState, 'running');
  assert.equal(group('/d')?.displayState, 'error');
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
    session('root', { cwd: '/work/a', activity: now - 3000, active: true }),
    session('w-running', { parentId: 'root', state: 'running', activity: now - 9000 }),
    session('w-idle', { parentId: 'root', activity: now - 2000 }),
  ];
  const first = buildSidebar(rows, null);
  assert.deepEqual(
    first.groups.map((group) => group.label),
    ['a', 'z'],
  );
  const project = first.groups[0];
  assert.deepEqual(
    project.visible.map((row) => row.id),
    ['root'],
  );
  assert.deepEqual(
    project.more.map((row) => row.id),
    ['newer', 'older'],
  );
  assert.deepEqual(treeIds(first.workersByRoot.get('root')?.tree), ['w-running', 'w-idle']);
  const changed: SidebarSession[] = rows.map((row) => {
    if (row.id === 'older') return { ...row, activity: now - 100, state: 'waiting' };
    if (row.id === 'zeta') return { ...row, activity: now - 50 };
    if (row.id === 'root') return { ...row, active: false, state: 'idle' };
    if (row.id === 'w-running') return { ...row, state: 'idle', activity: now - 10 };
    if (row.id === 'w-idle') return { ...row, state: 'error', activity: now - 40 };
    return row;
  });
  const second = buildSidebar(changed, null, first.memory);
  assert.deepEqual(
    second.groups.map((group) => group.label),
    ['a', 'z'],
  );
  assert.deepEqual(
    second.groups[0].visible.map((row) => row.id),
    ['older'],
  );
  assert.deepEqual(
    second.groups[0].more.map((row) => row.id),
    ['newer', 'root'],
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
  const first = buildSidebar(rows, null);
  const next = [
    ...rows,
    session('new-session', { cwd: '/work/a', activity: now - 2000 }),
    session('new-worker', { parentId: 'root', activity: now - 2000 }),
    session('project', { cwd: '/work/aa', activity: now - 2000 }),
  ];
  const second = buildSidebar(next, null, first.memory);
  assert.deepEqual(
    second.groups.map((group) => group.label),
    ['a', 'aa'],
  );
  assert.equal(second.groups[0].visible[0].id, 'new-session');
  assert.deepEqual(treeIds(second.workersByRoot.get('root')?.tree), ['new-worker', 'worker']);
});

test('inactive projects show their latest five chats plus the selected one', () => {
  const rows = [];
  for (let i = 0; i < 7; i++) {
    rows.push(session(`recent-${i}`, { activity: now - (10 + i) * 1000 }));
  }
  rows.push(session('old-1', { activity: now - 30_000 }));
  rows.push(session('selected-old', { activity: now - 60_000 }));
  const sidebar = buildSidebar(rows, 'selected-old');
  const group = sidebar.groups[0];
  assert.equal(group.active, false);
  assert.deepEqual(
    group.visible.map((row) => row.id),
    ['recent-0', 'recent-1', 'recent-2', 'recent-3', 'recent-4', 'selected-old'],
  );
  assert.deepEqual(
    group.more.map((row) => row.id),
    ['recent-5', 'recent-6', 'old-1'],
  );
});

test('new sessions go on top and hidden rows stay behind Show more without visibility memory', () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push(session(`s-${i}`, { activity: now - (i + 1) * 1000 }));
  const first = buildSidebar(rows, null);
  assert.deepEqual(
    first.groups[0].visible.map((row) => row.id),
    ['s-0', 's-1', 's-2', 's-3', 's-4'],
  );
  const withNew = [...rows, session('s-new', { activity: now - 100 })];
  const second = buildSidebar(withNew, null, first.memory);
  assert.deepEqual(
    second.groups[0].visible.map((row) => row.id),
    ['s-new', 's-0', 's-1', 's-2', 's-3'],
  );
  assert.deepEqual(
    second.groups[0].more.map((row) => row.id),
    ['s-4', 's-5'],
  );
});

test('Show less is the last item of an expanded group', () => {
  const rows = [];
  for (let i = 0; i < 7; i++) rows.push(session(`s-${i}`, { activity: now - (i + 1) * 1000 }));
  const group = buildSidebar(rows, null).groups[0];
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
  const sidebar = buildSidebar(rows, 'empty-selected');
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
  const sidebar = buildSidebar(rows, null);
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

test('settling the last active chat hides it behind Show more and clears project active state', () => {
  const rows = [
    ...Array.from({ length: 6 }, (_, i) =>
      session(`recent-${i}`, { activity: now - (10 + i) * 1000 }),
    ),
    session('active-old', { active: true, state: 'idle', activity: now - 30_000 }),
  ];
  const first = buildSidebar(rows, null);
  const group = first.groups.find((entry) => entry.cwd === '/work/alpha');
  assert.ok(group);
  assert.equal(group.active, true);
  assert.deepEqual(
    group.visible.map((row) => row.id),
    ['active-old'],
  );
  const settled: SidebarSession[] = rows.map((row) =>
    row.id === 'active-old' ? { ...row, active: false } : row,
  );
  const second = buildSidebar(settled, null, first.memory);
  const after = second.groups.find((entry) => entry.cwd === '/work/alpha');
  assert.ok(after);
  assert.equal(after.active, false);
  assert.deepEqual(
    after.visible.map((row) => row.id),
    ['recent-0', 'recent-1', 'recent-2', 'recent-3', 'recent-4'],
  );
  assert.deepEqual(
    after.more.map((row) => row.id),
    ['recent-5', 'active-old'],
  );
});

test('a reply to a settled chat makes it active without reordering', () => {
  const rows = [
    session('old-active', { cwd: '/work/old', active: false, activity: now - 30_000 }),
    session('old-a', { cwd: '/work/old', activity: now - 31_000 }),
    session('old-b', { cwd: '/work/old', activity: now - 32_000 }),
  ];
  const first = buildSidebar(rows, null);
  assert.equal(first.groups[0].active, false);
  assert.deepEqual(
    first.groups[0].visible.map((row) => row.id),
    ['old-active', 'old-a', 'old-b'],
  );
  const replied: SidebarSession[] = rows.map((row) =>
    row.id === 'old-active'
      ? { ...row, active: true, state: 'running', activity: now + 5000 }
      : row,
  );
  const second = buildSidebar(replied, null, first.memory);
  assert.equal(second.groups[0].active, true);
  assert.deepEqual(
    second.groups[0].visible.map((row) => row.id),
    ['old-active'],
  );
  assert.deepEqual(
    second.groups[0].more.map((row) => row.id),
    ['old-a', 'old-b'],
  );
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
  const sidebar = buildSidebar(rows, null);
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

test('a settling chat looks settled at once and the settle state ends on server changes', () => {
  const rows = new Map([
    ['active', session('active', { active: true, activity: now - 9000 })],
    ...Array.from(
      { length: 6 },
      (_, i) =>
        [`recent-${i}`, session(`recent-${i}`, { activity: now - (i + 1) * 1000 })] as const,
    ),
  ]);
  const serverSettled = new Map(rows);
  serverSettled.set('active', { ...rows.get('active')!, active: false });
  const local = applySettling(rows, new Set(['active']));
  assert.deepEqual(buildSidebar(local, null).groups, buildSidebar(serverSettled, null).groups);
  assert.equal(rows.get('active')?.active, true);

  const pending = { pending: new Set(['active', 'gone']), error: null };
  assert.deepEqual([...reconcileSettle(pending, rows, false).pending], ['active']);
  assert.deepEqual([...reconcileSettle(pending, rows, true).pending], []);
  assert.deepEqual([...reconcileSettle(pending, serverSettled, false).pending], []);
  const running = new Map(rows);
  running.set('active', { ...rows.get('active')!, state: 'running' });
  assert.deepEqual([...reconcileSettle(pending, running, false).pending], []);
  assert.deepEqual([...reconcileSettle(pending, new Map(), false).pending], []);

  const failed = { pending: new Set<string>(), error: { id: 'active', text: 'failed' } };
  assert.equal(reconcileSettle(failed, rows, false), failed);
  assert.equal(reconcileSettle(failed, serverSettled, false).error, null);
});
