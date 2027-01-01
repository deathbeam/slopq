import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import {
  type AgentInfo,
  type ExtensionAPI,
  readAgent,
  type SessionSummary,
  sessionSubject,
  slopq,
  withFileLock,
} from '@slopq/cli';
import type { ExtensionContext } from '@slopq/cli';

const workerPrompt =
  "The orchestrator wrote your task. You cannot see its conversation or ask it questions, so treat the task as the user's whole request. Stay within its scope and fill its gaps with your tools; if you are still blocked, stop and report what you tried and the exact blocker. The orchestrator sees only your final message, none of your tool calls, so make your report self-contained. List every file you changed, including through shell commands, formatters or generators; list each verification command with its result; and name what remains unverified.";

const execFileAsync = promisify(execFile);

const gitConfig =
  '-c user.name=slopq -c user.email=s -c core.hooksPath=/dev/null -c commit.gpgsign=false -c gc.auto=0'.split(
    ' ',
  );

const mainRef = 'refs/slopq/main';
const copyConfig = '-c remote.origin.pushurl=disabled -c commit.gpgsign=false'.split(' ');
const revListArgs = '-n1 --exclude=refs/remotes/* --exclude=refs/tags/* --all --not'.split(' ');

const idParameters = {
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
  additionalProperties: false,
};

interface WorkerArgs {
  task: string;
  description: string;
  agent?: string;
  id?: string;
  model?: string;
  cwd?: string;
  isolated?: boolean;
}

type GitOptions = {
  cwd?: string;
  gitDir?: string;
  input?: string;
  indexFile?: string;
  allowCode?: number;
};

function prepareWorkerArgs(args: unknown): WorkerArgs {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args as WorkerArgs;
  const params = { ...(args as Record<string, unknown>) };
  if (typeof params.description !== 'string') params.description = '';
  return params as unknown as WorkerArgs;
}

function describeAgents(agent: string, agents: readonly AgentInfo[]) {
  const available = agents.filter((entry) => entry.id !== agent && entry.description);
  if (!available.length) return '';
  return [
    'Agents the worker tool can start:',
    [
      '<available_agents>',
      ...available.flatMap(({ id, description, tools }) => [
        '<agent>',
        `<name>${id}</name>`,
        `<description>${description}</description>`,
        ...(tools.length ? [`<tools>${tools.join(', ')}</tools>`] : []),
        '</agent>',
      ]),
      '</available_agents>',
    ].join('\n'),
  ].join('\n\n');
}

async function git(
  args: string[],
  { cwd, gitDir, input, indexFile, allowCode }: GitOptions = {},
): Promise<string> {
  const command = [...(gitDir ? ['--git-dir', gitDir] : []), ...gitConfig, ...args];
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  env.GIT_OPTIONAL_LOCKS = '0';
  if (indexFile) env.GIT_INDEX_FILE = indexFile;
  const pending = execFileAsync('git', command, {
    cwd,
    encoding: 'utf8',
    // Binary patches of real repositories exceed execFile's 1 MiB default.
    maxBuffer: 1024 ** 3,
    env,
  });
  pending.child.stdin?.on('error', () => {}).end(input);
  try {
    return (await pending).stdout;
  } catch (error) {
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    if (allowCode === failure.code) return failure.stdout ?? '';
    const detail = failure.stderr?.trim() || failure.stdout?.trim() || failure.message;
    throw new Error(`git ${args[0]} failed: ${detail}`, { cause: error });
  }
}

async function findCopy(path: string) {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    if (basename(dirname(dir)) === 'worktrees' && basename(dirname(dirname(dir))) === '.slopq')
      try {
        const gitDir = join(dir, '.git');
        if (
          (await lstat(dir)).isDirectory() &&
          (await lstat(gitDir)).isDirectory() &&
          (await git(['rev-parse', '--verify', '--quiet', `${mainRef}^{commit}`], { gitDir }))
        )
          return dir;
      } catch {}
    if (dirname(dir) === dir) return undefined;
  }
}

async function treeRoot(path: string) {
  const cwd = await realpath(path).catch(() => resolve(path));
  try {
    const root = (await git(['rev-parse', '--show-toplevel'], { cwd })).trim();
    return await realpath(root).catch(() => root);
  } catch {
    return cwd;
  }
}

async function activeSessionsInTree(cwd: string, sessionId?: string, signal?: AbortSignal) {
  const rows = await Array.fromAsync(slopq.ls({ state: ['running', 'pending'], signal }));
  const active =
    sessionId === undefined
      ? rows
      : rows.filter((row) => row.id !== sessionId && row.parentId !== sessionId);
  if (!active.length) return [];
  const root = await treeRoot(cwd);
  const shared: (SessionSummary & { readOnly: boolean })[] = [];
  for (const row of active) {
    if ((await treeRoot(row.cwd)) !== root) continue;
    let readOnly = false;
    try {
      readOnly = readAgent(row.agent, row.cwd).agent.readOnly === true;
    } catch {
      // An unreadable agent cannot prove the session is read-only, so treat it as writing.
    }
    shared.push({ ...row, readOnly });
  }
  return shared;
}

function sharedTreeText(rows: readonly SessionSummary[]) {
  return [
    'Other sessions are active in this tree:',
    ...rows.map(
      ({ agent, state, title, prompt }) =>
        `- ${agent} ${state} ${JSON.stringify(sessionSubject(title ?? prompt))}`,
    ),
  ].join('\n');
}

async function withCopy<T>(
  ctx: ExtensionContext,
  id: string,
  signal: AbortSignal | undefined,
  fn: (copy: string) => Promise<T>,
) {
  const worker = (await Array.fromAsync(ctx.slopq.ls({ signal }))).find((row) => row.id === id);
  if (!worker) throw new Error(`Not a worker of this session: ${id}`);
  const copy = await findCopy(worker.cwd);
  if (!copy) throw new Error(`Worker ${id} is not isolated.`);
  return withFileLock(
    join(dirname(copy), '.lock'),
    async () => {
      if ((await findCopy(copy)) !== copy) throw new Error(`Not an isolated worker clone: ${copy}`);
      const sessions = (await Array.fromAsync(slopq.ls({ signal }))).filter(
        (row) => row.cwd === copy || row.cwd.startsWith(`${copy}${sep}`),
      );
      const run = sessions.toReversed().reduce(
        (next, { id }) =>
          () =>
            slopq.withSession(id, next, { signal }),
        () => fn(copy),
      );
      return run();
    },
    { signal },
  );
}

async function snapshotCommit(gitDir: string, workTree: string, parent: string) {
  const indexFile = join(gitDir, `slopq-index-${randomUUID()}`);
  try {
    await git(['read-tree', parent], { gitDir, indexFile });
    await git(['add', '-A'], { cwd: workTree, gitDir, indexFile });
    const tree = (await git(['write-tree'], { gitDir, indexFile })).trim();
    return (await git(['commit-tree', tree, '-p', parent, '-m', 'snapshot'], { gitDir })).trim();
  } finally {
    await rm(indexFile, { force: true });
  }
}

async function createCopy(cwd: string, signal?: AbortSignal) {
  cwd = await realpath(cwd);
  if (await findCopy(cwd)) throw new Error('Already inside an isolated clone.');
  const rev = await git(['rev-parse', '--show-toplevel', 'HEAD^{commit}'], { cwd }).catch(() => '');
  const [root, head] = rev.trim().split('\n');
  if (!root || !head)
    throw new Error('isolated: true requires a git repository with at least one commit.');
  const worktrees = join(root, '.slopq', 'worktrees');
  await mkdir(worktrees, { recursive: true });
  await writeFile(join(worktrees, '.gitignore'), '*\n');
  return withFileLock(
    join(worktrees, '.lock'),
    async () => {
      const copy = join(worktrees, randomUUID());
      try {
        await git(['clone', '--quiet', ...copyConfig, root, copy], { cwd: root });
        const gitDir = join(copy, '.git');
        const excludeFile = await git(['rev-parse', '--git-path', 'info/exclude'], { cwd: root });
        await mkdir(join(gitDir, 'info'), { recursive: true });
        await copyFile(resolve(root, excludeFile.trim()), join(gitDir, 'info', 'exclude')).catch(
          () => {},
        );
        const snapshot = await snapshotCommit(gitDir, root, head);
        await git(['reset', '--hard', '--quiet', snapshot], { cwd: copy, gitDir });
        await git(['update-ref', mainRef, snapshot], { gitDir });
        const mapped = join(copy, relative(root, cwd));
        await mkdir(mapped, { recursive: true });
        return { copy, cwd: mapped };
      } catch (error) {
        await rm(copy, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    },
    { signal },
  );
}

async function applyCopy(copy: string): Promise<{ text: string } | { conflict: string }> {
  const root = dirname(dirname(dirname(copy)));
  const gitDir = join(copy, '.git');
  const opts = { cwd: copy, gitDir };
  if (
    (await git(['ls-files', '-u'], opts)).trim() ||
    existsSync(join(gitDir, 'rebase-merge')) ||
    existsSync(join(gitDir, 'rebase-apply'))
  )
    return { conflict: 'The clone has an unfinished merge or rebase.' };
  await git(['add', '-A'], opts);
  await git(['commit', '--quiet', '-m', 'worker changes'], { ...opts, allowCode: 1 });
  const main = await snapshotCommit(gitDir, root, mainRef);
  const merged = await git(['merge-tree', '--write-tree', '--name-only', main, 'HEAD'], {
    ...opts,
    allowCode: 1,
  });
  const [mergedTree = '', ...rest] = merged.split('\n');
  const conflict = rest.join('\n').trim();
  if (conflict) {
    await git(['update-ref', mainRef, main], { gitDir });
    return { conflict };
  }
  const submodules = (await git(['diff-tree', '-r', '--raw', main, mergedTree], { gitDir }))
    .split('\n')
    .filter((line) => /^:(160000 \d{6}|\d{6} 160000) /.test(line))
    .map((line) => line.split('\t')[1]!);
  if (submodules.length)
    throw new Error(`Refusing to apply changes to submodules: ${submodules.join(', ')}.`);
  const patch = await git(['diff-tree', '-r', '-p', '--binary', main, mergedTree], { gitDir });
  // shortcut: a worker that changes .gitattributes filters (Git LFS) can write wrong contents here; fix if git apply handles --attr-source.
  if (patch) await git(['apply', '--whitespace=nowarn', '-'], { cwd: root, gitDir, input: patch });
  await git(['update-ref', mainRef, 'HEAD'], { gitDir });
  return { text: patch ? 'Applied changes to the main tree.' : 'Nothing to apply.' };
}

async function discardCopy(copy: string, force: boolean | undefined) {
  const gitDir = join(copy, '.git');
  if (!force) {
    const opts = { cwd: copy, gitDir };
    const dirty = await git(['status', '--porcelain', '--untracked-files=normal'], opts);
    const ahead = await git(['rev-list', ...revListArgs, mainRef], opts);
    if (dirty || ahead)
      throw new Error(
        'The clone has unapplied work. Call worker_apply first. If it finds nothing to apply, the work is in a stash or on another branch: ask the worker to move it to its current branch. Setting force deletes it.',
      );
  }
  await rm(copy, { recursive: true, force: true });
}

export default function register(api: ExtensionAPI) {
  api.on('buildSystemPrompt', async ({ agent, cwd, parentId }) => {
    const update: Record<string, string> = {};
    if (agent.tools.includes('worker')) {
      const text = describeAgents(agent.id, await slopq.agents({ cwd }));
      if (text) update.agents = text;
    }
    if (parentId) {
      const copy = await findCopy(cwd);
      if (copy) {
        const mainPath = dirname(dirname(dirname(copy)));
        update.worker = `${workerPrompt}\n\nYou work in a clone of ${mainPath} at ${copy}. A path under ${mainPath} in the task means the same path in your clone.`;
      } else {
        update.worker = workerPrompt;
      }
    }
    return update;
  });

  api.registerTool<WorkerArgs>({
    name: 'worker',
    label: 'Worker',
    description:
      'Start a new worker for a task, or pass the id of an earlier worker to continue it or steer it while it runs. Its final report will arrive later. The agent defaults to worker. On creation, model takes provider/model[:thinking] or combo/name[:thinking]; without a suffix, thinking is off. cwd sets the working directory, with relative paths resolved from this session.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', pattern: '\\S' },
        description: {
          type: 'string',
          description: "Say what the job is in 3 to 8 plain words, in the user's language.",
        },
        agent: { type: 'string' },
        id: { type: 'string' },
        model: { type: 'string' },
        cwd: { type: 'string', minLength: 1 },
        isolated: {
          type: 'boolean',
          description:
            'Give the worker its own clone, with uncommitted changes but without ignored files. Use for parallel edits to the same files, or tests that need a stable tree. When another writing session is active in the same tree, starting a writing worker without isolated fails. Pass isolated: false to share the tree.',
        },
      },
      required: ['task', 'description'],
      additionalProperties: false,
    },
    prepareArguments: prepareWorkerArgs,
    async execute(
      _toolCallId,
      { task, description, agent, id: workerId, model, cwd: requestedCwd, isolated },
      signal,
      _onUpdate,
      ctx,
    ) {
      if (ctx.session.parentId) throw new Error('Workers cannot delegate');
      if (workerId) {
        if (agent || model || requestedCwd !== undefined || isolated)
          throw new Error('Cannot use agent, model, cwd or isolated with id');
        await ctx.slopq.send(workerId, task);
        return { content: [{ type: 'text', text: workerId }] };
      }
      const cwd = requestedCwd === undefined ? ctx.cwd : resolve(ctx.cwd, requestedCwd);
      const target = agent || 'worker';
      const candidate = (await ctx.slopq.agents({ cwd })).find((entry) => entry.id === target);
      if (
        !candidate ||
        candidate.id === ctx.session.agent ||
        (!candidate.description && candidate.id !== 'worker')
      )
        throw new Error(`Agent not available for delegation: ${target}`);
      const shared =
        isolated !== true ? await activeSessionsInTree(cwd, ctx.session.id, signal) : [];
      const blocking = candidate.readOnly ? [] : shared.filter((row) => !row.readOnly);
      if (blocking.length && isolated === undefined)
        throw new Error(
          `${sharedTreeText(blocking)}\n\nPass isolated: true for a separate clone or isolated: false to share the tree.`,
        );
      const copy = isolated ? await createCopy(cwd, signal) : undefined;
      let id: string;
      try {
        signal?.throwIfAborted();
        id = await ctx.slopq.new({
          agent: target,
          model: model || undefined,
          cwd: copy?.cwd ?? cwd,
          ...(description.trim() ? { title: description } : {}),
        });
      } catch (error) {
        if (copy) await rm(copy.copy, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      await ctx.slopq.send(id, task);
      const text = [id];
      if (copy) text.push(`clone: ${copy.copy}`);
      if (shared.length) text.push(sharedTreeText(shared));
      return { content: [{ type: 'text', text: text.join('\n') }] };
    },
  });

  api.registerTool<{ id: string }>({
    name: 'worker_apply',
    label: 'Apply worker',
    description:
      "Merge an isolated worker's changes into the main tree, uncommitted. The worker resolves conflicts.",
    parameters: idParameters,
    async execute(_toolCallId, { id }, signal, _onUpdate, ctx) {
      const outcome = await withCopy(ctx, id, signal, applyCopy);
      if ('conflict' in outcome) {
        await ctx.slopq.send(
          id,
          `Your clone could not be merged into the main tree. In your clone:

1. Finish any merge or rebase in progress.
2. Run \`git rebase slopq/main\` and resolve the conflicts. \`slopq/main\` is a local ref that holds the main tree, including its uncommitted changes. This step is done when \`git merge-base --is-ancestor slopq/main HEAD\` succeeds.
3. Rerun your checks and report.

Reason:
${outcome.conflict}`,
        );
        const summary = `${outcome.conflict}\nThe main tree is unchanged. The worker is resolving this; call worker_apply again after its report.`;
        throw new Error(summary);
      }
      return { content: [{ type: 'text', text: outcome.text }] };
    },
  });

  api.registerTool<{ id: string; force?: boolean }>({
    name: 'worker_discard',
    label: 'Discard worker',
    description:
      "Delete an isolated worker's clone once its work is applied and no follow-up is planned.",
    parameters: {
      ...idParameters,
      properties: {
        ...idParameters.properties,
        force: { type: 'boolean', description: 'Also delete unapplied work.' },
      },
    },
    async execute(_toolCallId, { id, force }, signal, _onUpdate, ctx) {
      await withCopy(ctx, id, signal, (copy) => discardCopy(copy, force));
      return { content: [{ type: 'text', text: `Discarded ${id}` }] };
    },
  });

  api.registerTool({
    name: 'worker_list',
    label: 'List workers',
    description: "List this session's direct workers as compact id, agent, state and title rows.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _args, signal, _onUpdate, ctx) {
      const rows = await Array.fromAsync(ctx.slopq.ls({ signal }));
      const text = (
        await Promise.all(
          rows.map(async ({ id, agent, state, title, prompt, cwd }) =>
            [
              id,
              agent,
              state,
              ...((await findCopy(cwd)) ? ['isolated'] : []),
              JSON.stringify(sessionSubject(title ?? prompt)),
            ].join('\t'),
          ),
        )
      ).join('\n');
      return { content: [{ type: 'text', text }] };
    },
  });

  api.registerTool<{ id: string }>({
    name: 'worker_cancel',
    label: 'Cancel worker',
    description: "Cancel a direct worker's active run without dropping its queued messages.",
    parameters: idParameters,
    async execute(_toolCallId, { id }, _signal, _onUpdate, ctx) {
      ctx.slopq.cancel(id);
      return { content: [{ type: 'text', text: id }] };
    },
  });
}
