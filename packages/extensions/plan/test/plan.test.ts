import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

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
  until,
  wrapFlock,
} from '../../../../test/support/home.ts';
import { emptyPlan, planTools, writePlan } from '../../../../test/support/plan-fixture.ts';
import { directTools, runTool } from '../../../../test/support/tool-helpers.ts';
import { createSession, type Session, sessionConfig } from '../../../cli/src/session.ts';

function newSession(agent: string, cwd: string, parent?: Session) {
  return createSession({ agent, model: 'faux/faux-1', cwd }, parent);
}

function writeBashRuns(
  messagesPath: string,
  runs: { command: string; at: number; failed?: boolean; blocked?: boolean }[],
) {
  const records: unknown[] = [];
  for (const [index, run] of runs.entries()) {
    const callId = `call-${index}`;
    records.push(
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: callId, name: 'bash', arguments: { command: run.command } },
        ],
        timestamp: run.at,
      },
      {
        role: 'toolResult',
        toolCallId: callId,
        toolName: 'bash',
        content: [{ type: 'text', text: run.failed ? 'Bash exited with 1' : 'ok' }],
        isError: run.failed === true,
        ...(run.blocked ? {} : { durationMs: 1 }),
        timestamp: run.at,
      },
    );
  }
  writeFileSync(messagesPath, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
}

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
    ['plan_list', {}],
    ['plan_list', { plan: 'demo-plan' }],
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
    'demo-plan Demo plan 1/2',
    't1 [completed] First task\nt2 [pending] Second task — dependsOn t1',
  ]);
  const plan = {
    id: 'demo-plan',
    title: 'Demo plan',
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
      'non-string-task-check': { ...planFields, tasks: [{ ...taskFields, check: 1 }] },
      'invalid-task-status': { ...planFields, tasks: [{ ...taskFields, status: 'unknown' }] },
      'invalid-plan-session': { ...planFields, session: { id: 1, agent: 'worker' }, tasks: [] },
      'invalid-task-sessions': {
        ...planFields,
        tasks: [{ ...taskFields, sessions: [{ id: 'session', agent: 1 }] }],
      },
      'non-array-task-sessions': { ...planFields, tasks: [{ ...taskFields, sessions: {} }] },
    };
    for (const [id, shape] of Object.entries(malformed)) {
      const file = join(dir, `${id}.json`);
      const before = `${JSON.stringify(shape, null, 2)}\n`;
      writeFileSync(file, before);
      await assert.rejects(runTool(tools, 'plan_get', { plan: id }), rejectsUnreadable(id), id);
      await assert.rejects(
        runTool(tools, 'plan_update', { plan: id, note: 'n' }),
        rejectsUnreadable(id),
        id,
      );
      assert.equal(readFileSync(file, 'utf8'), before, id);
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
    ['plan_update', { plan: 'good-plan', task: 't1', status: 'done' }, /status: expected one of/],
    ['plan_update', { plan: 'good-plan', task: 't1', note: {} }, /note: expected string/],
    ['plan_update', { plan: 'good-plan', task: 't1', dependsOn: [{}] }, /dependsOn\.0: expected/],
    ['plan_update', { plan: 'good-plan', task: 't1' }, /needs status/],
    ['plan_update', { plan: 'good-plan', status: 'completed' }, /needs a task/],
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

test('plan tasks store, trim and show checks and refuse adding a checked task as completed', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const tools = await directTools(
    await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: project }),
  );
  const file = join(project, '.slopq', 'plans', 'checked-plan.json');
  await runTool(tools, 'plan', {
    plan: 'checked-plan',
    title: 'Checked plan',
    goal: 'Goal',
    detail: 'Detail',
  });
  const before = readFileSync(file, 'utf8');
  await assert.rejects(
    runTool(tools, 'plan_task', {
      plan: 'checked-plan',
      title: 'Done already',
      goal: 'Goal',
      detail: 'Detail',
      check: '  npm test ',
      status: 'completed',
    }),
    /cannot add a task as completed: its check "npm test" has no linked session run yet/,
  );
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(
    await runTool(tools, 'plan_task', {
      plan: 'checked-plan',
      title: 'Run tests',
      goal: 'Goal',
      detail: 'Detail',
      check: '  npm test  ',
    }),
    't1 [pending] Run tests\nchecked-plan 0/1',
  );
  assert.equal(
    await runTool(tools, 'plan_task', {
      plan: 'checked-plan',
      title: 'Research',
      goal: 'Goal',
      detail: 'Detail',
      check: '   ',
    }),
    't2 [pending] Research\nchecked-plan 0/2',
  );
  let saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.tasks[0].check, 'npm test');
  assert.equal('check' in saved.tasks[1], false);
  assert.match(
    await runTool(tools, 'plan_get', { plan: 'checked-plan', task: 't1' }),
    /^Check: npm test$/m,
  );
  assert.doesNotMatch(
    await runTool(tools, 'plan_get', { plan: 'checked-plan', task: 't2' }),
    /^Check:/m,
  );
  assert.equal(
    await runTool(tools, 'plan_update', {
      plan: 'checked-plan',
      task: 't1',
      check: '   ',
      note: 'kept',
    }),
    't1 [pending] Run tests\nchecked-plan 0/2',
  );
  saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.tasks[0].check, 'npm test');
  assert.equal(
    await runTool(tools, 'plan_update', {
      plan: 'checked-plan',
      task: 't1',
      check: '  npm run lint  ',
    }),
    't1 [pending] Run tests\nchecked-plan 0/2',
  );
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks[0].check, 'npm run lint');
  await assert.rejects(
    runTool(tools, 'plan_update', { plan: 'checked-plan', check: 'npm test' }),
    /needs a task/,
  );
  assert.equal(
    await runTool(tools, 'plan_task', {
      plan: 'checked-plan',
      title: 'Dropped',
      goal: 'Goal',
      detail: 'Detail',
      check: 'npm run gone',
      status: 'cancelled',
    }),
    't3 [cancelled] Dropped\nchecked-plan 1/3',
  );
  const snapshot = readFileSync(file, 'utf8');
  const document = h.ok(['plans', 'checked-plan']);
  assert.match(document, /^Check: npm run lint$/m);
  assert.match(document, /^Check: npm run gone$/m);
  assert.match(h.ok(['plans', 'checked-plan', 't1']), /^Check: npm run lint$/m);
  assert.equal(readFileSync(file, 'utf8'), snapshot);
});

test('plan_update completes a checked task only after the latest linked bash run passes', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const tools = await directTools(
    await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: project }),
  );
  const plan = 'gated-plan';
  const file = join(project, '.slopq', 'plans', `${plan}.json`);
  await runTool(tools, 'plan', {
    plan,
    title: 'Gated plan',
    goal: 'Gate',
    detail: 'Detail',
  });
  for (const [title, check] of [
    ['No run', 'npm test'],
    ['Passed then failed', 'npm run lint'],
    ['Failed then passed', 'old check'],
    ['Across sessions', 'npm run typecheck'],
    ['Unreadable', 'npm run check'],
  ] as const)
    await runTool(tools, 'plan_task', {
      plan,
      title,
      goal: `${title} goal`,
      detail: `${title} detail`,
      check,
    });
  async function link(task: string) {
    const session = await newSession('worker', project);
    await runTool(await directTools(session), 'plan_get', { plan, task });
    return session;
  }
  async function refused(task: string, pattern: RegExp) {
    const before = readFileSync(file, 'utf8');
    await assert.rejects(
      runTool(tools, 'plan_update', { plan, task, status: 'completed' }),
      pattern,
    );
    assert.equal(readFileSync(file, 'utf8'), before);
  }

  const noRun = await link('t1');
  writeBashRuns(h.path(noRun.id, 'messages.jsonl'), [{ command: 'npm test | tail', at: 10 }]);
  const unlinked = await newSession('worker', project);
  writeBashRuns(h.path(unlinked.id, 'messages.jsonl'), [{ command: 'npm test', at: 20 }]);
  await refused(
    't1',
    /no linked session that can write ran check "npm test"\. A worker whose agent is not read-only must run it exactly as written.*call plan_get with plan gated-plan and task t1 to link/,
  );

  const failed = await link('t2');
  writeBashRuns(h.path(failed.id, 'messages.jsonl'), [
    { command: 'npm run lint', at: 10 },
    { command: 'npm run lint', at: 20, failed: true },
  ]);
  await refused(
    't2',
    new RegExp(`latest linked run of check "npm run lint" failed in session ${failed.id}`),
  );

  const passed = await link('t3');
  writeBashRuns(h.path(passed.id, 'messages.jsonl'), [
    { command: 'npm run build', at: 10, failed: true },
    { command: 'npm run build', at: 20 },
  ]);
  assert.equal(
    await runTool(tools, 'plan_update', {
      plan,
      task: 't3',
      check: '  npm run build  ',
      status: 'completed',
    }),
    't3 [completed] Failed then passed\ngated-plan 1/5',
  );
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.tasks[2].check, 'npm run build');
  assert.equal(saved.tasks[2].status, 'completed');

  const passing = await link('t4');
  writeBashRuns(h.path(passing.id, 'messages.jsonl'), [{ command: 'npm run typecheck', at: 10 }]);
  const failing = await link('t4');
  writeBashRuns(h.path(failing.id, 'messages.jsonl'), [
    { command: 'npm run typecheck', at: 20, failed: true },
  ]);
  await refused(
    't4',
    new RegExp(`latest linked run of check "npm run typecheck" failed in session ${failing.id}`),
  );

  const corrupt = await link('t5');
  writeFileSync(
    h.path(corrupt.id, 'messages.jsonl'),
    [
      JSON.stringify({
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'call-0',
            name: 'bash',
            arguments: { command: 'npm run check' },
          },
        ],
      }),
      JSON.stringify({
        role: 'toolResult',
        toolCallId: 'call-0',
        toolName: 'bash',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        durationMs: 1,
        timestamp: 10,
      }),
      'not json',
    ].join('\n') + '\n',
  );
  const deleted = await link('t5');
  rmSync(h.path(deleted.id), { recursive: true, force: true });
  await refused('t5', /no linked session that can write ran check "npm run check"/);

  assert.equal(
    await runTool(tools, 'plan_update', { plan, task: 't1', status: 'cancelled' }),
    't1 [cancelled] No run\ngated-plan 2/5',
  );
  assert.equal(
    await runTool(tools, 'plan_update', { plan, task: 't2', status: 'blocked' }),
    't2 [blocked] Passed then failed\ngated-plan 2/5',
  );
});

test('plan_update resolves readOnly from the session directory and treats a missing agent as writable', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const sub = join(project, 'sub');
  mkdirSync(sub, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const agentDir = join(sub, '.agents', 'agents');
  mkdirSync(agentDir, { recursive: true });
  const agentFile = join(agentDir, 'local.md');
  writeFileSync(agentFile, '---\ntools: [bash, plan_get]\n---\nLocal worker.');
  writeFileSync(
    join(agentDir, 'local-readonly.md'),
    '---\ntools: [bash, plan_get]\nreadOnly: true\n---\nLocal reviewer.',
  );
  const tools = await directTools(
    await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: project }),
  );
  const plan = 'local-agent-plan';
  const file = join(project, '.slopq', 'plans', `${plan}.json`);
  await runTool(tools, 'plan', {
    plan,
    title: 'Local agent plan',
    goal: 'Gate',
    detail: 'Detail',
  });
  await runTool(tools, 'plan_task', {
    plan,
    title: 'Local task',
    goal: 'Goal',
    detail: 'Detail',
    check: 'npm test',
  });
  await runTool(tools, 'plan_task', {
    plan,
    title: 'Read-only local task',
    goal: 'Goal',
    detail: 'Detail',
    check: 'npm run readonly',
  });
  const session = await newSession('local', sub);
  await runTool(await directTools(session), 'plan_get', { plan, task: 't1' });
  writeBashRuns(h.path(session.id, 'messages.jsonl'), [{ command: 'npm test', at: 10 }]);
  rmSync(agentFile);
  assert.equal(
    await runTool(tools, 'plan_update', { plan, task: 't1', status: 'completed' }),
    't1 [completed] Local task\nlocal-agent-plan 1/2',
  );
  const reviewer = await newSession('local-readonly', sub);
  await runTool(await directTools(reviewer), 'plan_get', { plan, task: 't2' });
  writeBashRuns(h.path(reviewer.id, 'messages.jsonl'), [{ command: 'npm run readonly', at: 10 }]);
  const before = readFileSync(file, 'utf8');
  await assert.rejects(
    runTool(tools, 'plan_update', { plan, task: 't2', status: 'completed' }),
    /no linked session that can write ran check "npm run readonly"/,
  );
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('plan_update ignores read-only agent runs and calls that never executed', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const tools = await directTools(
    await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: project }),
  );
  const plan = 'ignored-runs-plan';
  const file = join(project, '.slopq', 'plans', `${plan}.json`);
  await runTool(tools, 'plan', {
    plan,
    title: 'Ignored runs plan',
    goal: 'Gate',
    detail: 'Detail',
  });
  for (const [title, check] of [
    ['Read-only failure after pass', 'npm run readonly-pass'],
    ['Read-only pass only', 'npm run readonly-only'],
    ['Blocked after pass', 'npm run blocked'],
  ] as const)
    await runTool(tools, 'plan_task', {
      plan,
      title,
      goal: `${title} goal`,
      detail: `${title} detail`,
      check,
    });
  async function link(task: string, agent = 'worker') {
    const session = await newSession(agent, project);
    await runTool(await directTools(session), 'plan_get', { plan, task });
    return session;
  }

  const workerPass = await link('t1');
  writeBashRuns(h.path(workerPass.id, 'messages.jsonl'), [
    { command: 'npm run readonly-pass', at: 10 },
  ]);
  const reviewerFail = await link('t1', 'reviewer');
  writeBashRuns(h.path(reviewerFail.id, 'messages.jsonl'), [
    { command: 'npm run readonly-pass', at: 20, failed: true },
  ]);
  assert.equal(
    await runTool(tools, 'plan_update', { plan, task: 't1', status: 'completed' }),
    't1 [completed] Read-only failure after pass\nignored-runs-plan 1/3',
  );

  const reviewerPass = await link('t2', 'reviewer');
  writeBashRuns(h.path(reviewerPass.id, 'messages.jsonl'), [
    { command: 'npm run readonly-only', at: 10 },
  ]);
  const before = readFileSync(file, 'utf8');
  await assert.rejects(
    runTool(tools, 'plan_update', { plan, task: 't2', status: 'completed' }),
    /no linked session that can write ran check "npm run readonly-only".*worker whose agent is not read-only must run it exactly as written.*call plan_get with plan ignored-runs-plan and task t2 to link it/,
  );
  assert.equal(readFileSync(file, 'utf8'), before);

  const blockedPass = await link('t3');
  writeBashRuns(h.path(blockedPass.id, 'messages.jsonl'), [
    { command: 'npm run blocked', at: 10 },
    { command: 'npm run blocked', at: 20, failed: true, blocked: true },
  ]);
  assert.equal(
    await runTool(tools, 'plan_update', { plan, task: 't3', status: 'completed' }),
    't3 [completed] Blocked after pass\nignored-runs-plan 2/3',
  );
});

test('aborting during the check scan rejects and leaves the plan unchanged', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const tools = await directTools(
    await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: project }),
  );
  const plan = 'abort-plan';
  const file = join(project, '.slopq', 'plans', `${plan}.json`);
  await runTool(tools, 'plan', {
    plan,
    title: 'Abort plan',
    goal: 'Gate',
    detail: 'Detail',
  });
  await runTool(tools, 'plan_task', {
    plan,
    title: 'Test',
    goal: 'Goal',
    detail: 'Detail',
    check: 'npm test',
  });
  const session = await newSession('worker', project);
  await runTool(await directTools(session), 'plan_get', { plan, task: 't1' });
  writeBashRuns(h.path(session.id, 'messages.jsonl'), [
    { command: 'npm test', at: 10 },
    { command: 'npm test', at: 20, failed: true },
  ]);
  const controller = new AbortController();
  const abortReason = new Error('scan aborted');
  const realLogs = slopq.logs;
  let seen = 0;
  async function* fakeLogs(id: string, options: Parameters<typeof slopq.logs>[1]) {
    for await (const update of realLogs.call(slopq, id, options)) {
      yield update;
      if (++seen === 2) {
        controller.abort(abortReason);
        return;
      }
    }
  }
  slopq.logs = fakeLogs as unknown as typeof slopq.logs;
  t.after(() => {
    slopq.logs = realLogs;
  });
  const before = readFileSync(file, 'utf8');
  await assert.rejects(
    runTool(tools, 'plan_update', { plan, task: 't1', status: 'completed' }, controller.signal),
    (error: unknown) => error === abortReason,
  );
  assert.equal(readFileSync(file, 'utf8'), before);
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
  async function readAt(cwd: string, plan: string) {
    const tools = await directTools(
      await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd }),
    );
    return runTool(tools, 'plan_get', { plan });
  }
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
  for (const cwd of [copy, join(copy, 'sub')])
    assert.equal(await readAt(cwd, 'main-plan'), expected);

  const normal = join(h.env.HOME, 'normal');
  mkdirSync(join(normal, 'nested'), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', normal]).status, 0);
  writePlan(normal, { ...emptyPlan, id: 'normal-plan', title: 'Normal plan' });
  assert.equal(
    await readAt(join(normal, 'nested'), 'normal-plan'),
    expected.replace('main-plan', 'normal-plan').replace('Main plan', 'Normal plan'),
  );

  const other = join(h.env.HOME, 'worktrees', 'repo');
  mkdirSync(other, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', other]).status, 0);
  writePlan(other, { ...emptyPlan, id: 'other-plan', title: 'Other plan' });
  assert.equal(
    await readAt(other, 'other-plan'),
    expected.replace('main-plan', 'other-plan').replace('Main plan', 'Other plan'),
  );
});

test('plan_get links worker, reviewer and top-level sessions once and shows their state', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const planner = await newSession('orchestrator', project);
  const worker = await newSession('worker', project, planner);
  const reviewer = await newSession('reviewer', project, planner);
  const solo = await newSession('orchestrator', project);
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

test('plan reads add no session links and overviews show open-task sessions once', async (t) => {
  const h = localHome(t);
  const project = h.env.HOME;
  const planner = await newSession('orchestrator', project);
  const worker = await newSession('worker', project, planner);
  const reviewer = await newSession('reviewer', project, planner);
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
  assert.equal(
    await runTool(plannerTools, 'plan_get', { plan: 'overview-plan' }),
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
  const planner = await newSession('orchestrator', project);
  const first = await newSession('worker', project, planner);
  const second = await newSession('reviewer', project, planner);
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
  const lock = join(project, '.slopq', 'plans', '.lock');
  const release = holdRunnerLock(t, lock);
  const waiting = join(h.env.HOME, 'plan-waiting');
  wrapFlock(
    h,
    'plan-race',
    `if test "$1" = "-x" && test "$(readlink /proc/self/fd/3)" = ${JSON.stringify(lock)}; then echo $$ >> ${JSON.stringify(waiting)}; fi`,
  );
  const calls = [
    runTool(firstTools, 'plan_get', { plan: 'race-link', task: 't1' }),
    runTool(secondTools, 'plan_get', { plan: 'race-link', task: 't1' }),
  ];
  await until(
    () => existsSync(waiting) && readFileSync(waiting, 'utf8').trim().split('\n').length === 2,
  );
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
  const planner = await newSession('orchestrator', project);
  const worker = await newSession('worker', project, planner);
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
  const worker = await newSession('worker', project);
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
