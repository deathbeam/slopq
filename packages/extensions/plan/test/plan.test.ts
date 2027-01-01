import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  contentText,
  fauxAssistantMessage,
  fauxToolCall,
  type JsonObject,
} from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import {
  barrierScript,
  home,
  holdRunnerLock,
  localHome,
  runChild,
} from '../../../../test/support/home.ts';
import { emptyPlan, planTools, writePlan } from '../../../../test/support/plan-fixture.ts';
import { directTools, runTool } from '../../../../test/support/tool-helpers.ts';
import { createSession, sessionConfig } from '../../../cli/src/session.ts';

test('five plan tools run through a faux agent under the git root and keep Pi file shape', async (t) => {
  const { env, agentDir, fake, ok, idle, messages } = home(t);
  const project = join(env.HOME, 'repo');
  const nested = join(project, 'nested');
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  mkdirSync(nested, { recursive: true });
  writeFileSync(
    join(agentDir, 'planner.md'),
    '---\ntools: [plan, plan_task, plan_update, plan_get, plan_list]\n---\nPlan.',
  );
  const calls: [string, Record<string, string | string[]>][] = [
    ['plan', { plan: 'demo-plan', title: 'Demo plan', goal: 'Goal text', detail: 'Detail text' }],
    [
      'plan_task',
      {
        plan: 'demo-plan',
        title: 'First task',
        goal: 'Do first',
        detail: 'Where: a:1',
        status: 'in_progress',
        notes: ['started'],
      },
    ],
    [
      'plan_task',
      {
        plan: 'demo-plan',
        title: 'Second task',
        goal: 'Do second',
        detail: 'Where: b:2',
        dependsOn: ['t1'],
      },
    ],
    ['plan_get', { plan: 'demo-plan', task: 't2' }],
    ['plan_update', { plan: 'demo-plan', task: 't1', status: 'completed', note: 'checked' }],
    ['plan_update', { plan: 'demo-plan', note: 'plan note' }],
    ['plan_update', { plan: 'demo-plan', title: 'Demo plan renamed' }],
    ['plan_list', {}],
    ['plan_list', { plan: 'demo-plan' }],
    ['plan_get', { plan: 'demo-plan' }],
  ];
  const responses = calls.map(([name, args]) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' }),
  );
  responses.push(fauxAssistantMessage('done'));
  fake(responses);
  const id = ok(['new', '--agent', 'planner', '--cwd', nested, '--model', 'faux/faux-1']).trim();
  ok(['send', id, 'work']);
  await idle(id);
  const results = messages(id)
    .filter((message) => message.role === 'toolResult')
    .map((message) => contentText(message.content));
  assert.deepEqual(results, [
    'demo-plan Demo plan 0/0',
    't1 [in_progress] First task\ndemo-plan 0/1',
    't2 [pending] Second task — dependsOn t1\ndemo-plan 0/2',
    [
      '# Plan demo-plan: Demo plan (0/2 closed)',
      `Created by: planner ${id} running`,
      '',
      '## Task t2 [pending]: Second task',
      'Depends on: t1',
      'Sessions:',
      `- planner ${id} running`,
      '',
      '### Goal',
      'Do second',
      '',
      '### Detail',
      'Where: b:2',
    ].join('\n'),
    't1 [completed] First task\ndemo-plan 1/2',
    'note: plan note\ndemo-plan Demo plan 1/2',
    'demo-plan Demo plan renamed 1/2',
    'demo-plan Demo plan renamed 1/2',
    't1 [completed] First task\nt2 [pending] Second task — dependsOn t1',
    [
      '# Plan demo-plan: Demo plan renamed (1/2 closed)',
      `Created by: planner ${id} running`,
      '',
      '## Goal',
      'Goal text',
      '',
      '## Detail',
      'Detail text',
      '',
      '## Notes',
      '- plan note',
      '',
      '## Tasks',
      't1 [completed] First task',
      't2 [pending] Second task — dependsOn t1',
      `  - planner ${id} running`,
    ].join('\n'),
  ]);
  const plan = {
    id: 'demo-plan',
    title: 'Demo plan renamed',
    goal: 'Goal text',
    detail: 'Detail text',
    session: { id, agent: 'planner' },
    notes: ['plan note'],
    tasks: [
      {
        id: 't1',
        title: 'First task',
        goal: 'Do first',
        detail: 'Where: a:1',
        dependsOn: [],
        status: 'completed',
        notes: ['started', 'checked'],
      },
      {
        id: 't2',
        title: 'Second task',
        goal: 'Do second',
        detail: 'Where: b:2',
        dependsOn: ['t1'],
        status: 'pending',
        notes: [],
        sessions: [{ id, agent: 'planner' }],
      },
    ],
  };
  const plansDir = join(project, '.slopq', 'plans');
  assert.equal(
    readFileSync(join(plansDir, 'demo-plan.json'), 'utf8'),
    `${JSON.stringify(plan, null, 2)}\n`,
  );
  assert.ok(!existsSync(join(nested, '.slopq')));
  assert.deepEqual(
    readdirSync(plansDir).filter((name) => name.endsWith('.json')),
    ['demo-plan.json'],
  );
  assert.deepEqual(
    readdirSync(plansDir).filter((name) => name.endsWith('.tmp')),
    [],
  );
  const exclude = join(project, '.git', 'info', 'exclude');
  if (existsSync(exclude)) assert.doesNotMatch(readFileSync(exclude, 'utf8'), /\.slopq\/plans/);

  fake([
    fauxAssistantMessage(fauxToolCall('plan_get', { plan: 'demo-plan', task: 't1' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('done'),
  ]);
  const worker = ok(['new', '--agent', 'worker', '--cwd', nested, '--model', 'faux/faux-1']).trim();
  ok(['send', worker, 'read task']);
  await idle(worker);
  const workerResult = messages(worker).find((message) => message.role === 'toolResult');
  assert.ok(workerResult);
  assert.equal(
    contentText(workerResult.content),
    [
      '# Plan demo-plan: Demo plan renamed (1/2 closed)',
      `Created by: planner ${id} idle`,
      '',
      '## Task t1 [completed]: First task',
      'Sessions:',
      `- worker ${worker} running`,
      '',
      '### Goal',
      'Do first',
      '',
      '### Detail',
      'Where: a:1',
      '',
      '### Notes',
      '- started',
      '- checked',
    ].join('\n'),
  );
});

test('portable Pi plan fixture reads, lists and appends notes without changing its shape', async (t) => {
  const { project, tools } = await planTools(t);
  const fixture = {
    id: 'fixture-plan',
    title: 'Fixture plan',
    goal: 'Keep Pi files readable',
    detail: 'Portable shape.',
    notes: ['Existing plan note'],
    tasks: [
      {
        id: 't1',
        title: 'First',
        goal: 'Finish first',
        detail: 'Where: one:1',
        dependsOn: [],
        status: 'completed',
        notes: ['Existing task note'],
      },
      {
        id: 't2',
        title: 'Second',
        goal: 'Finish second',
        detail: 'Where: two:2',
        dependsOn: ['t1'],
        status: 'in_progress',
        notes: [],
      },
    ],
  };
  const file = writePlan(project, fixture);
  assert.equal(await runTool(tools, 'plan_list', {}), 'fixture-plan Fixture plan 1/2');
  assert.equal(
    await runTool(tools, 'plan_get', { plan: 'fixture-plan' }),
    [
      '# Plan fixture-plan: Fixture plan (1/2 closed)',
      '',
      '## Goal',
      'Keep Pi files readable',
      '',
      '## Detail',
      'Portable shape.',
      '',
      '## Notes',
      '- Existing plan note',
      '',
      '## Tasks',
      't1 [completed] First',
      't2 [in_progress] Second — dependsOn t1',
    ].join('\n'),
  );
  assert.equal(
    await runTool(tools, 'plan_get', { plan: 'fixture-plan', task: 't2' }),
    [
      '# Plan fixture-plan: Fixture plan (1/2 closed)',
      '',
      '## Task t2 [in_progress]: Second',
      'Depends on: t1',
      '',
      '### Goal',
      'Finish second',
      '',
      '### Detail',
      'Where: two:2',
    ].join('\n'),
  );
  assert.equal(
    await runTool(tools, 'plan_update', {
      plan: 'fixture-plan',
      task: 't1',
      status: 'cancelled',
      note: 'Appended task note',
    }),
    't1 [cancelled] First\nfixture-plan 1/2',
  );
  assert.equal(
    await runTool(tools, 'plan_update', { plan: 'fixture-plan', note: 'Appended plan note' }),
    'note: Appended plan note\nfixture-plan Fixture plan 1/2',
  );
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    ...fixture,
    notes: ['Existing plan note', 'Appended plan note'],
    tasks: [
      {
        ...fixture.tasks[0],
        status: 'cancelled',
        notes: ['Existing task note', 'Appended task note'],
      },
      fixture.tasks[1],
    ],
  });
  assert.equal(readFileSync(file, 'utf8').endsWith('\n'), true);
});

test('reads leave no state and unreadable plans are reported without overwriting files', async (t) => {
  const { project, tools } = await planTools(t);
  const plansDir = join(project, '.slopq', 'plans');
  assert.equal(await runTool(tools, 'plan_list', {}), `No plans in ${plansDir}.`);
  assert.ok(!existsSync(join(project, '.slopq')));
  const missing = `No plan missing in ${plansDir}.`;
  function rejectsMissing(error: unknown) {
    return error instanceof Error && error.message === missing;
  }
  function rejectsUnreadable(id: string) {
    return (error: unknown) =>
      error instanceof Error && error.message === `Plan ${id} is unreadable.`;
  }
  await assert.rejects(runTool(tools, 'plan_get', { plan: 'missing' }), rejectsMissing);
  assert.ok(!existsSync(join(project, '.slopq')));

  const dir = plansDir;
  const valid = { ...emptyPlan, id: 'ok-plan', title: 'OK plan' };
  writePlan(project, valid);
  writeFileSync(join(dir, 'broken-plan.json'), '{"id":');
  writeFileSync(join(dir, 'wrong-shape.json'), '{"id":"wrong-shape"}');
  const denied = join(dir, 'denied-plan.json');
  const deniedEnabled = process.getuid?.() !== 0;
  if (deniedEnabled) {
    writeFileSync(denied, `${JSON.stringify({ ...valid, id: 'denied-plan' }, null, 2)}\n`);
    chmodSync(denied, 0o000);
  }
  try {
    const list = await runTool(tools, 'plan_list', {});
    const [first, ...rest] = list.split('\n');
    assert.equal(first, 'ok-plan OK plan 0/0');
    assert.deepEqual(rest.sort(), [
      '? broken-plan unreadable',
      ...(deniedEnabled ? ['? denied-plan unreadable'] : []),
      '? wrong-shape unreadable',
    ]);
    assert.equal(
      await runTool(tools, 'plan_get', { plan: 'ok-plan' }),
      '# Plan ok-plan: OK plan (0/0 closed)\n\n## Goal\nGoal\n\n## Detail\nDetail',
    );
    assert.ok(!existsSync(join(dir, '.lock')));
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith('.tmp')),
      [],
    );
    await assert.rejects(
      runTool(tools, 'plan_task', { plan: 'missing', title: 'T', goal: 'G', detail: 'D' }),
      rejectsMissing,
    );
    await assert.rejects(
      runTool(tools, 'plan_update', { plan: 'missing', note: 'n' }),
      rejectsMissing,
    );
    assert.ok(!existsSync(join(dir, 'missing.json')));
    await assert.rejects(
      runTool(tools, 'plan_update', { plan: 'wrong-shape', title: 'Changed' }),
      /unreadable/,
    );
    assert.equal(readFileSync(join(dir, 'wrong-shape.json'), 'utf8'), '{"id":"wrong-shape"}');
    const broken = join(dir, 'broken-plan.json');
    const before = readFileSync(broken, 'utf8');
    await assert.rejects(runTool(tools, 'plan_get', { plan: 'broken-plan' }), /unreadable/);
    await assert.rejects(
      runTool(tools, 'plan_update', { plan: 'broken-plan', note: 'n' }),
      /unreadable/,
    );
    await assert.rejects(
      runTool(tools, 'plan_task', {
        plan: 'broken-plan',
        title: 'T',
        goal: 'G',
        detail: 'D',
      }),
      /unreadable/,
    );
    await assert.rejects(
      runTool(tools, 'plan', { plan: 'broken-plan', title: 'T', goal: 'G', detail: 'D' }),
      /already exists/,
    );
    assert.equal(readFileSync(broken, 'utf8'), before);
    if (deniedEnabled)
      await assert.rejects(runTool(tools, 'plan_get', { plan: 'denied-plan' }), /unreadable/);

    const planFields = { title: 'P', goal: 'G', detail: 'D', notes: [] };
    const taskFields = {
      id: 't1',
      title: 'T',
      goal: 'G',
      detail: 'D',
      dependsOn: [],
      notes: [],
      status: 'pending',
    };
    const malformed = {
      'missing-notes': { tasks: [] },
      'null-task': { notes: [], tasks: [null] },
      'incomplete-task': { notes: [], tasks: [{ id: 't1' }] },
      'non-string-note': { notes: [null], tasks: [] },
      'non-string-dependency': {
        notes: [],
        tasks: [{ id: 't1', dependsOn: [null], notes: [] }],
      },
      'non-string-task-note': {
        notes: [],
        tasks: [{ id: 't1', dependsOn: [], notes: [null] }],
      },
      'missing-plan-title': { ...planFields, title: undefined, tasks: [] },
      'non-string-plan-goal': { ...planFields, goal: 1, tasks: [] },
      'missing-plan-detail': { ...planFields, detail: undefined, tasks: [] },
      'non-string-task-id': { ...planFields, tasks: [{ ...taskFields, id: 1 }] },
      'missing-task-title': { ...planFields, tasks: [{ ...taskFields, title: undefined }] },
      'non-string-task-goal': { ...planFields, tasks: [{ ...taskFields, goal: 1 }] },
      'missing-task-detail': { ...planFields, tasks: [{ ...taskFields, detail: undefined }] },
      'invalid-task-status': { ...planFields, tasks: [{ ...taskFields, status: 'unknown' }] },
      'invalid-plan-session': { ...planFields, session: { id: 1, agent: 'worker' }, tasks: [] },
      'invalid-task-sessions': {
        ...planFields,
        tasks: [{ ...taskFields, sessions: [{ id: 'session', agent: 1 }] }],
      },
      'non-array-task-sessions': { ...planFields, tasks: [{ ...taskFields, sessions: {} }] },
    };
    for (const [id, shape] of Object.entries(malformed)) {
      await t.test(`valid JSON with wrong shape: ${id}`, async (t) => {
        const file = join(dir, `${id}.json`);
        const before = `${JSON.stringify(shape, null, 2)}\n`;
        writeFileSync(file, before);
        await t.test('plan_list keeps readable plans visible', async () => {
          const lines = (await runTool(tools, 'plan_list', {})).split('\n');
          assert.ok(lines.includes('ok-plan OK plan 0/0'));
          assert.ok(lines.includes(`? ${id} unreadable`));
        });
        await t.test('plan_get and plan_update reject without writing', async () => {
          await assert.rejects(runTool(tools, 'plan_get', { plan: id }), rejectsUnreadable(id));
          await assert.rejects(
            runTool(tools, 'plan_update', { plan: id, note: 'n' }),
            rejectsUnreadable(id),
          );
          assert.equal(readFileSync(file, 'utf8'), before);
        });
      });
    }
  } finally {
    if (deniedEnabled) chmodSync(denied, 0o600);
  }
});

test('the filename determines the plan id and where updates are written', async (t) => {
  const { project, tools } = await planTools(t);
  const dir = join(project, '.slopq', 'plans');
  const other = { ...emptyPlan, id: 'other-plan', title: 'Other plan' };
  const otherPath = writePlan(project, other);
  const fooPath = join(dir, 'foo.json');
  writeFileSync(fooPath, `${JSON.stringify({ ...other, title: 'Mismatched file' }, null, 2)}\n`);
  const otherBefore = readFileSync(otherPath);
  assert.match(await runTool(tools, 'plan_list', {}), /^foo Mismatched file 0\/0$/m);
  await runTool(tools, 'plan_update', { plan: 'foo', note: 'only here' });
  assert.deepEqual(JSON.parse(readFileSync(fooPath, 'utf8')), {
    ...other,
    id: 'foo',
    title: 'Mismatched file',
    notes: ['only here'],
  });
  assert.deepEqual(readFileSync(otherPath), otherBefore);
});

test('mutations validate ids, text, statuses, dependencies and cycles and preserve existing files', async (t) => {
  const { project, tools } = await planTools(t);
  const file = join(project, '.slopq', 'plans', 'good-plan.json');
  assert.equal(
    await runTool(tools, 'plan', {
      plan: 'good-plan',
      title: 'Good plan',
      goal: 'Goal',
      detail: 'Detail',
    }),
    'good-plan Good plan 0/0',
  );
  await runTool(tools, 'plan_task', {
    plan: 'good-plan',
    title: 'First',
    goal: 'G1',
    detail: 'D1',
  });
  await runTool(tools, 'plan_task', {
    plan: 'good-plan',
    title: 'Second',
    goal: 'G2',
    detail: 'D2',
    dependsOn: ['t1'],
  });
  function snapshot() {
    return readFileSync(file, 'utf8');
  }
  async function unchanged(name: string, args: JsonObject, pattern: RegExp) {
    const before = snapshot();
    await assert.rejects(runTool(tools, name, args), pattern);
    assert.equal(snapshot(), before, `${name} changed the plan`);
  }

  for (const [name, args, pattern] of [
    ['plan', { plan: 'Bad Plan', title: 'T', goal: 'G', detail: 'D' }, /kebab-case/],
    ['plan', { plan: '../escape', title: 'T', goal: 'G', detail: 'D' }, /kebab-case/],
    ['plan', { plan: 'run', title: 'T', goal: 'G', detail: 'D' }, /reserved/],
    ['plan_task', { plan: 'Bad_ID', title: 'T', goal: 'G', detail: 'D' }, /kebab-case/],
    ['plan_update', { plan: 'Bad_ID', note: 'n' }, /kebab-case/],
    ['plan_get', { plan: 'Bad_ID' }, /kebab-case/],
    ['plan_list', { plan: 'Bad_ID' }, /kebab-case/],
    ['plan', { plan: null, title: 'T', goal: 'G', detail: 'D' }, /plan must be non-empty/],
    ['plan', { plan: 'new-plan', title: ' ', goal: 'G', detail: 'D' }, /title must be non-empty/],
    ['plan', { plan: 'new-plan', title: 'T', goal: null, detail: 'D' }, /goal must be non-empty/],
    [
      'plan',
      { plan: 'new-plan', title: 'T', goal: 'G', detail: ' null ' },
      /detail must be non-empty/,
    ],
    [
      'plan_task',
      { plan: 'good-plan', title: '', goal: 'G', detail: 'D' },
      /title must be non-empty/,
    ],
    [
      'plan_task',
      { plan: 'good-plan', title: 'T', goal: 'G', detail: ' ' },
      /detail must be non-empty/,
    ],
    [
      'plan_task',
      { plan: 'good-plan', title: 'T', goal: ' null ', detail: 'D' },
      /goal must be non-empty/,
    ],
    [
      'plan_task',
      { plan: 'good-plan', title: 'T', goal: 'G', detail: 'D', notes: [{}] },
      /notes\.0: expected string/,
    ],
    [
      'plan_task',
      { plan: 'good-plan', title: 'T', goal: 'G', detail: 'D', status: 'done' },
      /status: expected one of/,
    ],
    [
      'plan_task',
      { plan: 'good-plan', title: 'T', goal: 'G', detail: 'D', status: '' },
      /status: expected one of/,
    ],
    ['plan_update', { plan: 'good-plan', task: 't1', status: 'done' }, /status: expected one of/],
    ['plan_update', { plan: 'good-plan', task: 't1', note: {} }, /note: expected string/],
    ['plan_update', { plan: 'good-plan', task: 't1', dependsOn: [{}] }, /dependsOn\.0: expected/],
    ['plan_update', { plan: 'good-plan', task: 't1' }, /needs status/],
    ['plan_update', { plan: 'good-plan', status: 'completed' }, /needs a task/],
    [
      'plan_update',
      { plan: 'good-plan', task: '', status: 'completed', dependsOn: [], note: 'n' },
      /needs a task/,
    ],
    ['plan_update', { plan: 'good-plan', task: '', dependsOn: ['t1'], note: 'n' }, /needs a task/],
    [
      'plan_task',
      { plan: 'good-plan', title: 'T', goal: 'G', detail: 'D', dependsOn: ['t9'] },
      /dependsOn t9/,
    ],
    ['plan_update', { plan: 'good-plan', task: 't1', dependsOn: ['t9'] }, /dependsOn t9/],
    ['plan_update', { plan: 'good-plan', task: 't1', dependsOn: ['t2'] }, /leads back/],
    ['plan_update', { plan: 'good-plan', task: 't1', dependsOn: ['t1'] }, /leads back/],
    ['plan_update', { plan: 'good-plan', task: 't1', notes: ['bad'] }, /notes: unknown field/],
    [
      'plan_update',
      { plan: 'good-plan', task: 't1', note: 'null', status: null, dependsOn: ['null'] },
      /needs status/,
    ],
  ] as const) {
    await unchanged(name, args, pattern);
  }
  assert.deepEqual(
    readdirSync(join(project, '.slopq', 'plans')).filter((name) => name.endsWith('.json')),
    ['good-plan.json'],
  );
  await runTool(tools, 'plan_update', { plan: 'good-plan', task: 't1', note: 'one' });
  await runTool(tools, 'plan_update', { plan: 'good-plan', task: 't1', note: 'two' });
  const saved = JSON.parse(snapshot());
  assert.deepEqual(saved.tasks[0].notes, ['one', 'two']);
  assert.equal(
    await runTool(tools, 'plan_update', { plan: 'good-plan', task: 't1', dependsOn: [] }),
    't1 [pending] First\ngood-plan 0/2',
  );
  assert.equal(
    await runTool(tools, 'plan_update', {
      plan: 'good-plan',
      task: '',
      dependsOn: [],
      note: 'plan note',
    }),
    'note: plan note\ngood-plan Good plan 0/2',
  );
  assert.equal(
    await runTool(tools, 'plan_update', {
      plan: 'good-plan',
      task: '',
      dependsOn: [],
      status: '',
      title: 'Renamed plan',
    }),
    'good-plan Renamed plan 0/2',
  );
  assert.equal(
    await runTool(tools, 'plan_update', {
      plan: 'good-plan',
      task: 't2',
      dependsOn: [],
      status: '',
    }),
    't2 [pending] Second\ngood-plan 0/2',
  );
  await unchanged('plan_update', { plan: 'good-plan', task: 't1', status: '' }, /needs status/);
  const updated = JSON.parse(snapshot());
  assert.equal(updated.title, 'Renamed plan');
  assert.deepEqual(updated.notes, ['plan note']);
  assert.deepEqual(updated.tasks[1].dependsOn, []);
  assert.equal(updated.tasks[1].status, 'pending');
});

test('concurrent writers serialize task ids and atomic writes across processes', async (t) => {
  const { project, tools, env } = await planTools(t);
  assert.equal(
    await runTool(tools, 'plan', {
      plan: 'race-plan',
      title: 'Race plan',
      goal: 'Goal',
      detail: 'Detail',
    }),
    'race-plan Race plan 0/0',
  );
  const extensionUrl = new URL('../extensions/plan.ts', import.meta.url).href;
  const ready = join(env.HOME, 'race-ready');
  function script(index: number) {
    return `
    import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { fauxToolCall, validateToolArguments } from ${JSON.stringify(import.meta.resolve('@earendil-works/pi-ai'))};
    const tools = new Map();
    const { default: register } = await import(${JSON.stringify(extensionUrl)});
    register({ registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {} });
    const tool = tools.get('plan_task');
    const call = fauxToolCall(tool.name, {
      plan: 'race-plan',
      title: process.env.TITLE,
      goal: 'Goal',
      detail: 'Detail',
    });
    const args = validateToolArguments(tool, call);
    ${barrierScript(index, writers, ready)}
    await tool.execute(call.id, args, undefined, undefined, { cwd: process.cwd() });
  `;
  }
  const writers = 12;
  await Promise.all(
    Array.from({ length: writers }, (_, index) =>
      runChild({ ...env, TITLE: `task-${index}` }, script(index), project),
    ),
  );
  const dir = join(project, '.slopq', 'plans');
  const plan = JSON.parse(readFileSync(join(dir, 'race-plan.json'), 'utf8'));
  const ids = plan.tasks.map((task: { id: string }) => task.id);
  assert.deepEqual(
    [...ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))),
    Array.from({ length: writers }, (_, index) => `t${index + 1}`),
  );
  assert.deepEqual(
    plan.tasks.map((task: { title: string }) => task.title).sort(),
    Array.from({ length: writers }, (_, index) => `task-${index}`).sort(),
  );
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

test('plan_get in an isolated worker copy reads the main tree plans and a worktrees folder elsewhere does not redirect', async (t) => {
  const h = localHome(t);
  const main = join(h.env.HOME, 'main');
  mkdirSync(main);
  assert.equal(spawnSync('git', ['init', '-q', main]).status, 0);
  writePlan(main, { ...emptyPlan, id: 'main-plan', title: 'Main plan' });
  const copy = join(main, '.slopq', 'worktrees', 'copy-1');
  mkdirSync(join(copy, 'sub'), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', copy]).status, 0);
  const expected = [
    '# Plan main-plan: Main plan (0/0 closed)',
    '',
    '## Goal',
    'Goal',
    '',
    '## Detail',
    'Detail',
  ].join('\n');
  for (const cwd of [copy, join(copy, 'sub')]) {
    const tools = await directTools(
      await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd }),
    );
    assert.equal(await runTool(tools, 'plan_get', { plan: 'main-plan' }), expected);
  }

  const normal = join(h.env.HOME, 'normal');
  mkdirSync(join(normal, 'nested'), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', normal]).status, 0);
  writePlan(normal, { ...emptyPlan, id: 'normal-plan', title: 'Normal plan' });
  const normalTools = await directTools(
    await sessionConfig({
      model: 'faux/faux-1',
      agent: 'orchestrator',
      cwd: join(normal, 'nested'),
    }),
  );
  assert.equal(
    await runTool(normalTools, 'plan_get', { plan: 'normal-plan' }),
    expected.replace('main-plan', 'normal-plan').replace('Main plan', 'Normal plan'),
  );

  const other = join(h.env.HOME, 'worktrees', 'repo');
  mkdirSync(other, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', other]).status, 0);
  writePlan(other, { ...emptyPlan, id: 'other-plan', title: 'Other plan' });
  const otherTools = await directTools(
    await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: other }),
  );
  assert.equal(
    await runTool(otherTools, 'plan_get', { plan: 'other-plan' }),
    expected.replace('main-plan', 'other-plan').replace('Main plan', 'Other plan'),
  );
});

test('plan_get links worker, reviewer and top-level sessions once and shows their state', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const planner = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: project,
  });
  const worker = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd: project },
    planner,
  );
  const reviewer = await createSession(
    { agent: 'reviewer', model: 'faux/faux-1', cwd: project },
    planner,
  );
  const solo = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: project,
  });
  const plannerTools = await directTools(planner);
  assert.equal(
    await runTool(plannerTools, 'plan', {
      plan: 'linked-plan',
      title: 'Linked plan',
      goal: 'Goal',
      detail: 'Detail',
    }),
    'linked-plan Linked plan 0/0',
  );
  assert.equal(
    await runTool(plannerTools, 'plan_task', {
      plan: 'linked-plan',
      title: 'Task one',
      goal: 'Goal one',
      detail: 'Detail one',
    }),
    't1 [pending] Task one\nlinked-plan 0/1',
  );
  const file = join(project, '.slopq', 'plans', 'linked-plan.json');
  let saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(saved.session, { id: planner.id, agent: 'orchestrator' });
  for (const session of [worker, reviewer, solo])
    await runTool(await directTools(session), 'plan_get', { plan: 'linked-plan', task: 't1' });
  saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(saved.tasks[0].sessions, [
    { id: worker.id, agent: 'worker' },
    { id: reviewer.id, agent: 'reviewer' },
    { id: solo.id, agent: 'orchestrator' },
  ]);
  const before = readFileSync(file, 'utf8');
  const text = await runTool(await directTools(worker), 'plan_get', {
    plan: 'linked-plan',
    task: 't1',
  });
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(
    text,
    [
      '# Plan linked-plan: Linked plan (0/1 closed)',
      `Created by: orchestrator ${planner.id} idle`,
      '',
      '## Task t1 [pending]: Task one',
      'Sessions:',
      `- worker ${worker.id} idle`,
      `- reviewer ${reviewer.id} idle`,
      `- orchestrator ${solo.id} idle`,
      '',
      '### Goal',
      'Goal one',
      '',
      '### Detail',
      'Detail one',
    ].join('\n'),
  );
});

test('overview, plan_list and the plans command add no session links', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const planner = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: project,
  });
  const worker = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd: project },
    planner,
  );
  const plannerTools = await directTools(planner);
  await runTool(plannerTools, 'plan', {
    plan: 'read-only-plan',
    title: 'Read-only plan',
    goal: 'Goal',
    detail: 'Detail',
  });
  await runTool(plannerTools, 'plan_task', {
    plan: 'read-only-plan',
    title: 'Task one',
    goal: 'Goal one',
    detail: 'Detail one',
  });
  const file = join(project, '.slopq', 'plans', 'read-only-plan.json');
  const before = readFileSync(file, 'utf8');
  const workerTools = await directTools(worker);
  assert.equal(
    await runTool(workerTools, 'plan_get', { plan: 'read-only-plan' }),
    [
      '# Plan read-only-plan: Read-only plan (0/1 closed)',
      `Created by: orchestrator ${planner.id} idle`,
      '',
      '## Goal',
      'Goal',
      '',
      '## Detail',
      'Detail',
      '',
      '## Tasks',
      't1 [pending] Task one',
    ].join('\n'),
  );
  await runTool(workerTools, 'plan_list', {});
  await runTool(workerTools, 'plan_list', { plan: 'read-only-plan' });
  h.ok(['plans']);
  h.ok(['plans', 'read-only-plan']);
  h.ok(['plans', 'read-only-plan', 't1']);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal('sessions' in JSON.parse(readFileSync(file, 'utf8')).tasks[0], false);
});

test('plan overview shows sessions under open tasks without duplicating them in plans', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const planner = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: project,
  });
  const worker = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd: project },
    planner,
  );
  const reviewer = await createSession(
    { agent: 'reviewer', model: 'faux/faux-1', cwd: project },
    planner,
  );
  writePlan(project, {
    ...emptyPlan,
    id: 'overview-plan',
    title: 'Overview plan',
    session: { id: planner.id, agent: 'orchestrator' },
    tasks: [
      {
        id: 't1',
        title: 'First task',
        goal: 'Do first',
        detail: 'Where: one:1',
        dependsOn: [],
        status: 'pending',
        notes: [],
        sessions: [{ id: worker.id, agent: 'worker' }],
      },
      {
        id: 't2',
        title: 'Second task',
        goal: 'Do second',
        detail: 'Where: two:2',
        dependsOn: [],
        status: 'completed',
        notes: [],
        sessions: [{ id: reviewer.id, agent: 'reviewer' }],
      },
    ],
  });
  const tools = await directTools(planner);
  assert.equal(
    await runTool(tools, 'plan_get', { plan: 'overview-plan' }),
    [
      '# Plan overview-plan: Overview plan (1/2 closed)',
      `Created by: orchestrator ${planner.id} idle`,
      '',
      '## Goal',
      'Goal',
      '',
      '## Detail',
      'Detail',
      '',
      '## Tasks',
      't1 [pending] First task',
      `  - worker ${worker.id} idle`,
      't2 [completed] Second task',
    ].join('\n'),
  );
  assert.equal(
    h.ok(['plans', 'overview-plan']),
    `${[
      '# Plan overview-plan: Overview plan (1/2 closed)',
      `Created by: orchestrator ${planner.id} idle`,
      '',
      '## Goal',
      'Goal',
      '',
      '## Detail',
      'Detail',
      '',
      '## Tasks',
      't1 [pending] First task',
      't2 [completed] Second task',
      '',
      '## Task t1 [pending]: First task',
      'Sessions:',
      `- worker ${worker.id} idle`,
      '',
      '### Goal',
      'Do first',
      '',
      '### Detail',
      'Where: one:1',
      '',
      '## Task t2 [completed]: Second task',
      'Sessions:',
      `- reviewer ${reviewer.id} idle`,
      '',
      '### Goal',
      'Do second',
      '',
      '### Detail',
      'Where: two:2',
    ].join('\n')}\n`,
  );
});

test('concurrent plan_get calls keep both session links', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const planner = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: project,
  });
  const first = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd: project },
    planner,
  );
  const second = await createSession(
    { agent: 'reviewer', model: 'faux/faux-1', cwd: project },
    planner,
  );
  const plannerTools = await directTools(planner);
  await runTool(plannerTools, 'plan', {
    plan: 'race-link',
    title: 'Race link',
    goal: 'Goal',
    detail: 'Detail',
  });
  await runTool(plannerTools, 'plan_task', {
    plan: 'race-link',
    title: 'Task one',
    goal: 'Goal one',
    detail: 'Detail one',
  });
  const file = join(project, '.slopq', 'plans', 'race-link.json');
  const firstTools = await directTools(first);
  const secondTools = await directTools(second);
  const release = holdRunnerLock(t, join(project, '.slopq', 'plans', '.lock'));
  const calls = [
    runTool(firstTools, 'plan_get', { plan: 'race-link', task: 't1' }),
    runTool(secondTools, 'plan_get', { plan: 'race-link', task: 't1' }),
  ];
  await sleep(100);
  release();
  await Promise.all(calls);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(
    saved.tasks[0].sessions.map((link: { id: string }) => link.id).sort(),
    [first.id, second.id].sort(),
  );
});

test('a deleted linked session does not break plan_get', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const planner = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: project,
  });
  const worker = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd: project },
    planner,
  );
  const plannerTools = await directTools(planner);
  await runTool(plannerTools, 'plan', {
    plan: 'gone-plan',
    title: 'Gone plan',
    goal: 'Goal',
    detail: 'Detail',
  });
  await runTool(plannerTools, 'plan_task', {
    plan: 'gone-plan',
    title: 'Task one',
    goal: 'Goal one',
    detail: 'Detail one',
  });
  await runTool(await directTools(worker), 'plan_get', { plan: 'gone-plan', task: 't1' });
  await slopq.rm([worker.id]);
  await slopq.rm([planner.id]);
  const tools = await directTools(
    await sessionConfig({ agent: 'orchestrator', model: 'faux/faux-1', cwd: project }),
  );
  assert.equal(
    await runTool(tools, 'plan_get', { plan: 'gone-plan', task: 't1' }),
    [
      '# Plan gone-plan: Gone plan (0/1 closed)',
      `Created by: orchestrator ${planner.id} unknown`,
      '',
      '## Task t1 [pending]: Task one',
      'Sessions:',
      `- worker ${worker.id} unknown`,
      '',
      '### Goal',
      'Goal one',
      '',
      '### Detail',
      'Detail one',
    ].join('\n'),
  );
});

test('plan_get still returns the task when saving the link fails', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const worker = await createSession({
    agent: 'worker',
    model: 'faux/faux-1',
    cwd: project,
  });
  writePlan(project, {
    ...emptyPlan,
    id: 'locked-plan',
    title: 'Locked plan',
    tasks: [
      {
        id: 't1',
        title: 'Task one',
        goal: 'Goal one',
        detail: 'Detail one',
        dependsOn: [],
        status: 'pending',
        notes: [],
      },
    ],
  });
  const plansDir = join(project, '.slopq', 'plans');
  mkdirSync(join(plansDir, '.lock'));
  assert.equal(
    await runTool(await directTools(worker), 'plan_get', { plan: 'locked-plan', task: 't1' }),
    [
      '# Plan locked-plan: Locked plan (0/1 closed)',
      '',
      '## Task t1 [pending]: Task one',
      '',
      '### Goal',
      'Goal one',
      '',
      '### Detail',
      'Detail one',
    ].join('\n'),
  );
});
