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

import { type ExtensionAPI, isMissing, table, withCompletion, withFileLock } from '@slopq/cli';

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
}

interface PlanGetArgs {
  plan: string;
  task?: string;
}

interface PlanListArgs {
  plan?: string;
}

type PlanTask = {
  id: string;
  title: string;
  goal: string;
  detail: string;
  dependsOn: string[];
  status: PlanStatus;
  notes: string[];
};

type Plan = {
  id: string;
  title: string;
  goal: string;
  detail: string;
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
      !plan.tasks.every(
        (task) =>
          task !== null &&
          typeof task === 'object' &&
          typeof task.id === 'string' &&
          typeof task.title === 'string' &&
          typeof task.goal === 'string' &&
          typeof task.detail === 'string' &&
          STATUSES.includes(task.status) &&
          isStringArray(task.dependsOn) &&
          isStringArray(task.notes),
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

function noteItem(note: string): string[] {
  const [first = '', ...rest] = note.split('\n');
  return [`- ${first}`, ...rest.map((line) => `  ${line}`)];
}

function planHeading(plan: Plan): string {
  return `# Plan ${plan.id}: ${plan.title} (${planCount(plan)} closed)`;
}

function planOverview(plan: Plan): string {
  return [
    planHeading(plan),
    '',
    '## Goal',
    plan.goal,
    '',
    '## Detail',
    plan.detail,
    ...(plan.notes.length ? ['', '## Notes', ...plan.notes.flatMap(noteItem)] : []),
    ...(plan.tasks.length ? ['', '## Tasks', ...plan.tasks.map(taskLine)] : []),
  ].join('\n');
}

function taskBody(task: PlanTask): string {
  return [
    `## Task ${task.id} [${task.status}]: ${task.title}`,
    ...(task.dependsOn.length ? [`Depends on: ${task.dependsOn.join(', ')}`] : []),
    '',
    '### Goal',
    task.goal,
    '',
    '### Detail',
    task.detail,
    ...(task.notes.length ? ['', '### Notes', ...task.notes.flatMap(noteItem)] : []),
  ].join('\n');
}

function taskText(plan: Plan, task: PlanTask): string {
  return `${planHeading(plan)}\n\n${taskBody(task)}`;
}

function planDocument(plan: Plan): string {
  return [planOverview(plan), ...plan.tasks.map(taskBody)].join('\n\n');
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

async function createPlan(root: string, input: PlanArgs, signal?: AbortSignal): Promise<Plan> {
  for (const field of ['plan', 'title', 'goal', 'detail'] as const)
    if (!argText(input[field])) throw new Error(`plan: ${field} must be non-empty text.`);
  const { plan: id, title, goal, detail } = input;
  const file = planPath(root, id);
  return locked(root, signal, () => {
    if (lstatSync(file, { throwIfNoEntry: false }))
      throw new Error(`Plan ${id} already exists; use plan_update or plan_get.`);
    const plan: Plan = { id, title, goal, detail, notes: [], tasks: [] };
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
  return locked(root, signal, () => {
    const plan = readPlan(root, input.plan);
    const { dependsOn, status } = input;
    const title = argText(input.title);
    const goal = argText(input.goal);
    const detail = argText(input.detail);
    const note = input.note?.trim() ? input.note : undefined;
    if (!input.task) {
      if (status || dependsOn?.length)
        throw new Error('plan_update needs a task to change its status or dependsOn.');
      if (!note && !title && !goal && !detail)
        throw new Error('plan_update needs a task, or a note, title, goal or detail for the plan.');
      if (title) plan.title = title;
      if (goal) plan.goal = goal;
      if (detail) plan.detail = detail;
      if (note) plan.notes.push(note);
      writePlan(root, plan);
      return { plan, ...(note ? { note } : {}) };
    }
    if (!status && !note && !title && !goal && !detail && !dependsOn)
      throw new Error('plan_update needs status, note, title, goal, detail or dependsOn.');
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
    if (status) task.status = status;
    if (note) task.notes.push(note);
    writePlan(root, plan);
    return { plan, task, ...(note ? { note } : {}) };
  });
}

function getPlan(root: string, args: PlanGetArgs) {
  const plan = readPlan(root, args.plan);
  const task = args.task ? plan.tasks.find((item) => item.id === args.task) : undefined;
  if (args.task && !task) throw new Error(`Plan ${plan.id} has no task ${args.task}.`);
  return { text: task ? taskText(plan, task) : planOverview(plan) };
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
      .action((id: string | undefined, task: string | undefined) => {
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
        if (task !== undefined) return ctx.print(getPlan(root, { plan: id, task }).text);
        ctx.print(planDocument(readPlan(root, id)));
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
          description: 'The observable outcome and the check that proves it.',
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
      const plan = await createPlan(repoRoot(ctx.cwd), raw, signal);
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
          description:
            'Observable result and its proof, with the command to run and expected output.',
        },
        detail: {
          type: 'string',
          description:
            'Approach, interfaces to match, pitfalls, and a Where: line citing path:line.',
        },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ids of tasks this task waits on, such as t1.',
        },
        status: {
          type: 'string',
          enum: [...STATUSES],
          description: 'Initial status; defaults to pending.',
        },
        notes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Initial notes or log lines for this task.',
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
    description: 'Edit the plan or one of its tasks. status and dependsOn need a task.',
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
            "Set in_progress when work starts. Mark completed only after the goal's check passes and put the result in note. Use blocked for stalled or unverified work and note what remains. Use cancelled for dropped tasks and note why. Use an empty string when a value is required but no status change is intended.",
        },
        note: { type: 'string', description: 'The note to append.' },
        title: { type: 'string', description: 'New title.' },
        goal: { type: 'string', description: 'New goal and the check that proves it.' },
        detail: { type: 'string', description: 'New detail markdown.' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description:
            'New blockers, replacing the old ones; every id must exist and form no cycle.',
        },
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
    description: 'Read a plan overview with one row per task, or fetch one task in full.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Plan id.' },
        task: {
          type: 'string',
          description:
            "Task id; returns the plan heading and that task's status, dependsOn, goal, detail and notes.",
        },
      },
      required: ['plan'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_toolCallId, raw, _signal, _onUpdate, ctx) {
      const { text } = getPlan(repoRoot(ctx.cwd), raw);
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
