import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  type ExtensionAPI,
  isMissing,
  readAgent,
  slopq,
  table,
  withCompletion,
  withFileLock,
} from '@slopq/cli';

const STATUSES = ['pending', 'in_progress', 'completed', 'cancelled', 'blocked'] as const;

const planIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type PlanStatus = (typeof STATUSES)[number];

interface PlanArgs {
  plan: string;
  title: string;
  goal: string;
  detail: string;
}

interface PlanTaskArgs extends PlanArgs {
  dependsOn?: string[];
  status?: PlanStatus;
  notes?: string[];
  check?: string;
}

interface PlanUpdateArgs {
  plan: string;
  task?: string;
  status?: PlanStatus | '';
  note?: string;
  title?: string;
  goal?: string;
  detail?: string;
  dependsOn?: string[];
  check?: string;
}

interface PlanGetArgs {
  plan: string;
  task?: string;
}

interface PlanListArgs {
  plan?: string;
}

type SessionLink = {
  id: string;
  agent: string;
};

type PlanTask = {
  id: string;
  title: string;
  goal: string;
  detail: string;
  dependsOn: string[];
  status: PlanStatus;
  notes: string[];
  check?: string;
  sessions?: SessionLink[];
};

type Plan = {
  id: string;
  title: string;
  goal: string;
  detail: string;
  session?: SessionLink;
  notes: string[];
  tasks: PlanTask[];
};

type PlanList = {
  plans: Plan[];
  unreadable: string[];
};

/** The git toplevel; an isolated worker copy maps to its main tree; outside git, the session cwd. */
function repoRoot(cwd: string): string {
  try {
    const root =
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || cwd;
    const worktrees = dirname(root);
    const parent = dirname(worktrees);
    return basename(worktrees) === 'worktrees' && basename(parent) === '.slopq'
      ? dirname(parent)
      : root;
  } catch {
    return cwd;
  }
}

function plansDir(root: string): string {
  return join(root, '.slopq', 'plans');
}

function planPath(root: string, id: unknown): string {
  if (typeof id !== 'string' || !planIdPattern.test(id))
    throw new Error(`Plan id "${id}" must be kebab-case, for example my-plan.`);
  if (id === 'run') throw new Error('Plan id "run" is reserved. Choose another id.');
  return join(plansDir(root), `${id}.json`);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isSessionLink(value: unknown): value is SessionLink {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as SessionLink).id === 'string' &&
    typeof (value as SessionLink).agent === 'string'
  );
}

function readPlan(root: string, id: string): Plan {
  const file = planPath(root, id);
  try {
    const plan: Plan = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(plan?.tasks)) throw new Error('Expected a tasks array');
    if (
      typeof plan?.title !== 'string' ||
      typeof plan?.goal !== 'string' ||
      typeof plan?.detail !== 'string' ||
      !isStringArray(plan?.notes) ||
      !(plan.session === undefined || isSessionLink(plan.session)) ||
      !plan.tasks.every(
        (task) =>
          task !== null &&
          typeof task === 'object' &&
          typeof task.id === 'string' &&
          typeof task.title === 'string' &&
          typeof task.goal === 'string' &&
          typeof task.detail === 'string' &&
          (task.check === undefined || typeof task.check === 'string') &&
          STATUSES.includes(task.status) &&
          isStringArray(task.dependsOn) &&
          isStringArray(task.notes) &&
          (task.sessions === undefined ||
            (Array.isArray(task.sessions) && task.sessions.every(isSessionLink))),
      )
    )
      throw new Error('Expected plan fields, valid task status and string arrays');
    return { ...plan, id }; // Only the filename determines where updates go.
  } catch (error) {
    if (isMissing(error)) throw new Error(`No plan ${id} in ${plansDir(root)}.`);
    throw new Error(`Plan ${id} is unreadable.`, { cause: error });
  }
}

function writePlan(root: string, plan: Plan): void {
  const file = planPath(root, plan.id);
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' });
  renameSync(tmp, file);
}

async function locked<T>(
  root: string,
  signal: AbortSignal | undefined,
  fn: () => T | Promise<T>,
): Promise<T> {
  const dir = plansDir(root);
  mkdirSync(dir, { recursive: true });
  return withFileLock(join(dir, '.lock'), fn, { signal });
}

function sessionLink(session: { id?: string; agent: string }): SessionLink | undefined {
  return session.id ? { id: session.id, agent: session.agent } : undefined;
}

async function linkSession(
  root: string,
  planId: string,
  taskId: string,
  link: SessionLink,
  signal?: AbortSignal,
): Promise<{ plan: Plan; task: PlanTask } | undefined> {
  try {
    return await locked(root, signal, () => {
      const plan = readPlan(root, planId);
      const task = plan.tasks.find((item) => item.id === taskId);
      if (!task) return undefined;
      const sessions = task.sessions ?? [];
      if (sessions.some((item) => item.id === link.id)) return { plan, task };
      task.sessions = [...sessions, link];
      writePlan(root, plan);
      return { plan, task };
    });
  } catch {
    return undefined;
  }
}

async function sessionStates(links: (SessionLink | undefined)[]): Promise<Map<string, string>> {
  const unique = [
    ...new Map(
      links
        .filter((link): link is SessionLink => link !== undefined)
        .map((link) => [link.id, link]),
    ).values(),
  ];
  return new Map(
    await Promise.all(
      unique.map(async (link) => {
        try {
          return [link.id, (await slopq.get(link.id)).state] as const;
        } catch {
          return [link.id, 'unknown'] as const;
        }
      }),
    ),
  );
}

function isClosed(task: PlanTask): boolean {
  return task.status === 'completed' || task.status === 'cancelled';
}

function planCount(plan: Plan): string {
  return `${plan.tasks.filter(isClosed).length}/${plan.tasks.length}`;
}

function taskLine(task: PlanTask): string {
  const parts = [`${task.id} [${task.status}] ${task.title}`];
  if (task.dependsOn.length) parts.push(`dependsOn ${task.dependsOn.join(' ')}`);
  return parts.join(' — ');
}

async function latestCheckRun(
  check: string,
  sessions: SessionLink[],
  signal?: AbortSignal,
): Promise<{ sessionId: string; isError: boolean } | undefined> {
  signal?.throwIfAborted();
  let latest: { sessionId: string; isError: boolean; timestamp: number } | undefined;
  for (const link of sessions) {
    signal?.throwIfAborted();
    let session;
    try {
      session = await slopq.get(link.id);
    } catch {
      continue;
    }
    let readOnly = false;
    try {
      readOnly = readAgent(session.agent, session.cwd).agent.readOnly === true;
    } catch {
      // An unreadable agent cannot prove the session is read-only, so treat it as writing.
    }
    if (readOnly) continue;
    const matched = new Set<string>();
    let found: { isError: boolean; timestamp: number } | undefined;
    try {
      for await (const { message } of slopq.logs(link.id, { type: ['message'], signal })) {
        if (message.role === 'assistant') {
          for (const block of message.content) {
            if (
              block.type === 'toolCall' &&
              block.name === 'bash' &&
              typeof block.arguments.command === 'string' &&
              block.arguments.command.trim() === check
            )
              matched.add(block.id);
          }
        } else if (
          message.role === 'toolResult' &&
          message.toolName === 'bash' &&
          matched.has(message.toolCallId) &&
          typeof message.durationMs === 'number'
        ) {
          if (!found || message.timestamp >= found.timestamp)
            found = { isError: message.isError, timestamp: message.timestamp };
        }
      }
    } catch {
      // A deleted or unreadable linked session contributes no run.
      found = undefined;
    } finally {
      signal?.throwIfAborted();
    }
    if (found && (!latest || found.timestamp >= latest.timestamp))
      latest = { sessionId: link.id, ...found };
  }
  signal?.throwIfAborted();
  return latest;
}

function noteItem(note: string): string[] {
  const [first = '', ...rest] = note.split('\n');
  return [`- ${first}`, ...rest.map((line) => `  ${line}`)];
}

function sessionLine(link: SessionLink, states: Map<string, string>): string {
  return `${link.agent} ${link.id} ${states.get(link.id) ?? 'unknown'}`;
}

function planHeading(plan: Plan, states: Map<string, string>): string {
  const heading = `# Plan ${plan.id}: ${plan.title} (${planCount(plan)} closed)`;
  return plan.session ? `${heading}\nCreated by: ${sessionLine(plan.session, states)}` : heading;
}

function taskOverviewLines(
  task: PlanTask,
  states: Map<string, string>,
  showSessions: boolean,
): string[] {
  const sessions = showSessions && !isClosed(task) ? (task.sessions ?? []) : [];
  return [taskLine(task), ...sessions.map((link) => `  - ${sessionLine(link, states)}`)];
}

function planOverview(plan: Plan, states: Map<string, string>, showTaskSessions = true): string {
  return [
    planHeading(plan, states),
    '',
    '## Goal',
    plan.goal,
    '',
    '## Detail',
    plan.detail,
    ...(plan.notes.length ? ['', '## Notes', ...plan.notes.flatMap(noteItem)] : []),
    ...(plan.tasks.length
      ? [
          '',
          '## Tasks',
          ...plan.tasks.flatMap((task) => taskOverviewLines(task, states, showTaskSessions)),
        ]
      : []),
  ].join('\n');
}

function taskBody(task: PlanTask, states: Map<string, string>): string {
  const sessions = task.sessions ?? [];
  return [
    `## Task ${task.id} [${task.status}]: ${task.title}`,
    ...(task.dependsOn.length ? [`Depends on: ${task.dependsOn.join(', ')}`] : []),
    ...(task.check ? [`Check: ${task.check}`] : []),
    ...(sessions.length
      ? ['Sessions:', ...sessions.map((link) => `- ${sessionLine(link, states)}`)]
      : []),
    '',
    '### Goal',
    task.goal,
    '',
    '### Detail',
    task.detail,
    ...(task.notes.length ? ['', '### Notes', ...task.notes.flatMap(noteItem)] : []),
  ].join('\n');
}

function taskText(plan: Plan, task: PlanTask, states: Map<string, string>): string {
  return `${planHeading(plan, states)}\n\n${taskBody(task, states)}`;
}

function planDocument(plan: Plan, states: Map<string, string>): string {
  return [
    planOverview(plan, states, false),
    ...plan.tasks.map((task) => taskBody(task, states)),
  ].join('\n\n');
}

async function taskTextWithStates(plan: Plan, task: PlanTask): Promise<string> {
  const states = await sessionStates([plan.session, ...(task.sessions ?? [])]);
  return taskText(plan, task, states);
}

async function planOverviewText(plan: Plan): Promise<string> {
  const links = [
    plan.session,
    ...plan.tasks.filter((task) => !isClosed(task)).flatMap((task) => task.sessions ?? []),
  ];
  return planOverview(plan, await sessionStates(links));
}

async function planDocumentText(plan: Plan): Promise<string> {
  const links = [plan.session, ...plan.tasks.flatMap((task) => task.sessions ?? [])];
  return planDocument(plan, await sessionStates(links));
}

function listText(root: string, list: PlanList): string {
  if (!list.plans.length && !list.unreadable.length) return `No plans in ${plansDir(root)}.`;
  return [
    ...list.plans.map((plan) => `${plan.id} ${plan.title} ${planCount(plan)}`),
    ...list.unreadable.map((name) => `? ${name} unreadable`),
  ].join('\n');
}

function planStatus(plan: Plan): Exclude<PlanStatus, 'blocked' | 'cancelled'> {
  if (plan.tasks.length && plan.tasks.every(isClosed)) return 'completed';
  return plan.tasks.some((task) => task.status === 'in_progress') ? 'in_progress' : 'pending';
}

function listPlans(root: string): PlanList {
  let files: string[];
  try {
    files = readdirSync(plansDir(root));
  } catch (error) {
    if (isMissing(error)) return { plans: [], unreadable: [] };
    throw error;
  }
  const newest = files
    .filter((name) => name.endsWith('.json'))
    .flatMap((file) => {
      try {
        return [{ file, mtime: statSync(join(plansDir(root), file)).mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
  const plans: Plan[] = [];
  const unreadable: string[] = [];
  for (const { file } of newest) {
    const id = file.slice(0, -5);
    try {
      plans.push(readPlan(root, id));
    } catch {
      unreadable.push(id);
    }
  }
  const rank = { in_progress: 0, pending: 1, completed: 2 };
  plans.sort((a, b) => rank[planStatus(a)] - rank[planStatus(b)]);
  return { plans, unreadable };
}

function argText(value?: string): string {
  const text = value?.trim() ?? '';
  return text === 'null' ? '' : text;
}

function leadsBack(plan: Plan, id: string, target: string, seen = new Set<string>()): boolean {
  if (id === target) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  const task = plan.tasks.find((item) => item.id === id);
  return task?.dependsOn.some((next) => leadsBack(plan, next, target, seen)) ?? false;
}

function nextTaskId(plan: Plan): string {
  let index = plan.tasks.length + 1;
  while (plan.tasks.some((task) => task.id === `t${index}`)) index++;
  return `t${index}`;
}

async function createPlan(
  root: string,
  input: PlanArgs,
  session?: SessionLink,
  signal?: AbortSignal,
): Promise<Plan> {
  for (const field of ['plan', 'title', 'goal', 'detail'] as const)
    if (!argText(input[field])) throw new Error(`plan: ${field} must be non-empty text.`);
  const { plan: id, title, goal, detail } = input;
  const file = planPath(root, id);
  return locked(root, signal, () => {
    if (lstatSync(file, { throwIfNoEntry: false }))
      throw new Error(`Plan ${id} already exists; use plan_update or plan_get.`);
    const plan: Plan = {
      id,
      title,
      goal,
      detail,
      ...(session ? { session } : {}),
      notes: [],
      tasks: [],
    };
    writePlan(root, plan);
    return plan;
  });
}

async function addTask(
  root: string,
  input: PlanTaskArgs,
  signal?: AbortSignal,
): Promise<{ plan: Plan; task: PlanTask }> {
  for (const field of ['title', 'goal', 'detail'] as const)
    if (!argText(input[field])) throw new Error(`plan_task: ${field} must be non-empty text.`);
  const check = argText(input.check);
  if (check && input.status === 'completed')
    throw new Error(
      `plan_task cannot add a task as completed: its check "${check}" has no linked session run yet. Add it as pending; a linked session whose agent is not read-only must run the check before you mark it completed with plan_update.`,
    );
  return locked(root, signal, () => {
    const plan = readPlan(root, input.plan);
    const id = nextTaskId(plan);
    const dependsOn = input.dependsOn ?? [];
    for (const other of dependsOn)
      if (!plan.tasks.some((item) => item.id === other))
        throw new Error(`${id} dependsOn ${other}, a task this plan lacks.`);
    const task: PlanTask = {
      id,
      title: input.title,
      goal: input.goal,
      detail: input.detail,
      ...(check ? { check } : {}),
      dependsOn,
      status: input.status ?? 'pending',
      notes: input.notes ?? [],
    };
    plan.tasks.push(task);
    writePlan(root, plan);
    return { plan, task };
  });
}

async function updatePlan(
  root: string,
  input: PlanUpdateArgs,
  signal?: AbortSignal,
): Promise<{ plan: Plan; task?: PlanTask; note?: string }> {
  return locked(root, signal, async () => {
    const plan = readPlan(root, input.plan);
    const { dependsOn, status } = input;
    const title = argText(input.title);
    const goal = argText(input.goal);
    const detail = argText(input.detail);
    const check = argText(input.check);
    const note = input.note?.trim() ? input.note : undefined;
    if (!input.task) {
      if (status || dependsOn?.length || check)
        throw new Error('plan_update needs a task to change its status, check or dependsOn.');
      if (!note && !title && !goal && !detail)
        throw new Error('plan_update needs a task, or a note, title, goal or detail for the plan.');
      if (title) plan.title = title;
      if (goal) plan.goal = goal;
      if (detail) plan.detail = detail;
      if (note) plan.notes.push(note);
      writePlan(root, plan);
      return { plan, ...(note ? { note } : {}) };
    }
    if (!status && !note && !title && !goal && !detail && !check && !dependsOn)
      throw new Error('plan_update needs status, note, title, goal, detail, check or dependsOn.');
    const task = plan.tasks.find((item) => item.id === input.task);
    if (!task)
      throw new Error(`Plan ${plan.id} has no task ${input.task}; plan_get lists the task ids.`);
    if (dependsOn) {
      for (const id of dependsOn) {
        if (!plan.tasks.some((item) => item.id === id))
          throw new Error(`${task.id} dependsOn ${id}, a task this plan lacks.`);
        if (leadsBack(plan, id, task.id))
          throw new Error(`${task.id} cannot depend on ${id}, which leads back to it.`);
      }
      task.dependsOn = dependsOn;
    }
    if (title) task.title = title;
    if (goal) task.goal = goal;
    if (detail) task.detail = detail;
    if (check) task.check = check;
    if (status === 'completed' && task.check) {
      const run = await latestCheckRun(task.check, task.sessions ?? [], signal);
      if (!run)
        throw new Error(
          `Cannot complete ${task.id}: no linked session that can write ran check "${task.check}". A worker whose agent is not read-only must run it exactly as written in its own bash call. Such a session that already ran it but is not linked only needs to call plan_get with plan ${plan.id} and task ${task.id} to link it.`,
        );
      if (run.isError)
        throw new Error(
          `Cannot complete ${task.id}: the latest linked run of check "${task.check}" failed in session ${run.sessionId}. Run the check again in a linked session whose agent is not read-only and make it pass first.`,
        );
    }
    if (status) task.status = status;
    if (note) task.notes.push(note);
    writePlan(root, plan);
    return { plan, task, ...(note ? { note } : {}) };
  });
}

async function getPlan(
  root: string,
  args: PlanGetArgs,
  session?: SessionLink,
  signal?: AbortSignal,
) {
  let plan = readPlan(root, args.plan);
  if (!args.task) return { text: await planOverviewText(plan) };
  let task = plan.tasks.find((item) => item.id === args.task);
  if (!task) throw new Error(`Plan ${plan.id} has no task ${args.task}.`);
  if (session && !task.sessions?.some((item) => item.id === session.id)) {
    const linked = await linkSession(root, plan.id, task.id, session, signal);
    if (linked) {
      plan = linked.plan;
      task = linked.task;
    }
  }
  return { text: await taskTextWithStates(plan, task) };
}

function listPlan(root: string, args: PlanListArgs) {
  if (args.plan) {
    const plan = readPlan(root, args.plan);
    const text = plan.tasks.map(taskLine).join('\n') || `No tasks in ${plan.id} yet.`;
    return { text, details: { plan } };
  }
  const list = listPlans(root);
  return { text: listText(root, list), details: { list } };
}

export default function register(api: ExtensionAPI) {
  api.registerCommand('plans', (command, ctx) => {
    const idArgument = command.createArgument('[id]', 'plan ID');
    const taskArgument = command.createArgument('[task]', 'task ID');
    command
      .description('List and read plans')
      .addArgument(
        withCompletion(idArgument, () =>
          listPlans(repoRoot(ctx.cwd)).plans.map((plan) => ({
            value: plan.id,
            description: plan.title,
          })),
        ),
      )
      .addArgument(
        withCompletion(taskArgument, ([id]) => {
          if (!id) return [];
          const plan = readPlan(repoRoot(ctx.cwd), id);
          return plan.tasks.map((task) => ({ value: task.id, description: task.title }));
        }),
      )
      .action(async (id: string | undefined, task: string | undefined) => {
        const root = repoRoot(ctx.cwd);
        if (id === undefined) {
          const list = listPlans(root);
          const rows = [
            ...list.plans.map((plan) => [plan.id, plan.title, planCount(plan)]),
            ...list.unreadable.map((name) => ['?', name, 'unreadable']),
          ];
          if (!rows.length) return ctx.print(listText(root, list));
          for (const row of table(['plan', 'title', 'progress'], rows)) ctx.print(row);
          return;
        }
        if (task !== undefined) return ctx.print((await getPlan(root, { plan: id, task })).text);
        ctx.print(await planDocumentText(readPlan(root, id)));
      });
  });
  api.registerTool<PlanArgs>({
    name: 'plan',
    label: 'Plan',
    description:
      'Create a plan in .slopq/plans/<id>.json. In the same message, follow it with one plan_task call per verifiable step.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Plan id in kebab-case, for example my-plan.' },
        title: { type: 'string', description: 'Three to eight words naming the outcome.' },
        goal: {
          type: 'string',
          description: 'The observable outcome.',
        },
        detail: {
          type: 'string',
          description:
            'Required markdown sections: current behaviour with path:line, problem, chosen design and rejected alternatives, accepted behaviour changes, out of scope, open questions.',
        },
      },
      required: ['plan', 'title', 'goal', 'detail'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
      const plan = await createPlan(repoRoot(ctx.cwd), raw, sessionLink(ctx.session), signal);
      return {
        content: [{ type: 'text', text: `${plan.id} ${plan.title} ${planCount(plan)}` }],
        details: { plan },
      };
    },
  });

  api.registerTool<PlanTaskArgs>({
    name: 'plan_task',
    label: 'Plan task',
    description:
      'Append a task to a plan. New tasks take ids t1, t2 in order; dependsOn names only tasks already added.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Plan id.' },
        title: {
          type: 'string',
          description: 'One line naming the deliverable or behaviour.',
        },
        goal: {
          type: 'string',
          description: 'The observable result.',
        },
        detail: {
          type: 'string',
          description:
            'Approach, interfaces to match, pitfalls, and a Where: line citing path:line. Include the plan decisions this task needs, because its worker sees only the task.',
        },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ids of tasks this task waits on, such as t1.',
        },
        status: {
          type: 'string',
          enum: [...STATUSES],
          description:
            'Initial status; defaults to pending. A task with a check cannot start as completed.',
        },
        notes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Initial notes or log lines for this task.',
        },
        check: {
          type: 'string',
          description:
            'One shell command, run from the session directory, that exits 0 only when the task is done. Avoid pipes, which can hide a failing exit code. Leave it out when there is nothing to run, such as research or design.',
        },
      },
      required: ['plan', 'title', 'goal', 'detail'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
      const { plan, task } = await addTask(repoRoot(ctx.cwd), raw, signal);
      return {
        content: [{ type: 'text', text: `${taskLine(task)}\n${plan.id} ${planCount(plan)}` }],
        details: { plan, id: task.id },
      };
    },
  });

  api.registerTool<PlanUpdateArgs>({
    name: 'plan_update',
    label: 'Update plan',
    description: 'Edit the plan or one of its tasks. status, check and dependsOn need a task.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Plan id.' },
        task: {
          type: 'string',
          description:
            "Task id to change; omit to change the plan's own title, goal or detail, or to add a plan note.",
        },
        status: {
          type: 'string',
          enum: ['', ...STATUSES],
          description:
            'Set in_progress when work starts. Set completed once the outcome is verified, and put the result in note; a task with a check also needs the latest run of that exact command to have passed in a linked session, meaning one that fetched the task with plan_get, whose agent is not read-only. Use blocked for stalled or unverified work and note what remains. Use cancelled for dropped tasks and note why. Use an empty string when a value is required but no status change is intended.',
        },
        note: { type: 'string', description: 'The note to append.' },
        title: { type: 'string', description: 'New title.' },
        goal: { type: 'string', description: 'New goal.' },
        detail: { type: 'string', description: 'New detail markdown.' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description:
            'New blockers, replacing the old ones; every id must exist and form no cycle.',
        },
        check: { type: 'string', description: 'New check.' },
      },
      required: ['plan'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
      const args = raw.status === '' ? { ...raw, status: undefined } : raw;
      const result = await updatePlan(repoRoot(ctx.cwd), args, signal);
      const text = result.task
        ? `${taskLine(result.task)}\n${result.plan.id} ${planCount(result.plan)}`
        : `${result.note ? `note: ${result.note}\n` : ''}${result.plan.id} ${result.plan.title} ${planCount(result.plan)}`;
      return {
        content: [{ type: 'text', text }],
        details: {
          plan: result.plan,
          ...(result.task ? { id: result.task.id } : {}),
          ...(result.note ? { note: result.note } : {}),
        },
      };
    },
  });

  api.registerTool<PlanGetArgs>({
    name: 'plan_get',
    label: 'Get plan',
    description:
      'Read a plan overview with one row per task, or fetch one task in full and record your session on it. Shows linked sessions with their current state.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Plan id.' },
        task: {
          type: 'string',
          description:
            "Task id; returns the plan heading and that task's status, dependsOn, check, sessions, goal, detail and notes.",
        },
      },
      required: ['plan'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_toolCallId, raw, signal, _onUpdate, ctx) {
      const { text } = await getPlan(repoRoot(ctx.cwd), raw, sessionLink(ctx.session), signal);
      return { content: [{ type: 'text', text }] };
    },
  });

  api.registerTool<PlanListArgs>({
    name: 'plan_list',
    label: 'List plans',
    description:
      'List every plan in status order: in_progress, pending, completed; newest first by mtime within each status.',
    parameters: {
      type: 'object',
      properties: {
        plan: {
          type: 'string',
          description: 'Plan id; lists its tasks with ids and statuses instead.',
        },
      },
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_toolCallId, raw, _signal, _onUpdate, ctx) {
      const { text, details } = listPlan(repoRoot(ctx.cwd), raw);
      return { content: [{ type: 'text', text }], details };
    },
  });
}
