import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  holdRunnerLock,
  localHome,
  until,
  withEnvironment,
} from '../../../../test/support/home.ts';
import { directTools, runTool } from '../../../../test/support/tool-helpers.ts';
import { readAgent } from '../../../cli/src/agents.ts';
import { createSlopq } from '../../../cli/src/api.ts';
import '../../../../test/support/faux.ts';
import { createSession, loadSession, sessionConfig } from '../../../cli/src/session.ts';

const gitBin = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

const testGit = [
  '-c',
  'user.name=Test',
  '-c',
  'user.email=test@example.com',
  '-c',
  'core.editor=true',
  '-c',
  'maintenance.auto=false',
  '-c',
  'gc.auto=0',
];

type Setup = Awaited<ReturnType<typeof setup>>;

function gitEnv() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  return { ...env, GIT_CONFIG_NOSYSTEM: '1' };
}

function git(cwd: string, args: string[]) {
  return execFileSync(gitBin, [...testGit, ...args], {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitShim(
  h: Setup['h'],
  match: string,
  mode: 'pause' | 'after',
  { cwd, message = 'simulated git failure' }: { cwd?: string; message?: string } = {},
) {
  const dir = join(h.env.HOME, 'shim-bin');
  mkdirSync(dir, { recursive: true });
  const guard = cwd ? `[ "$PWD" = ${JSON.stringify(cwd)} ] || exec "$REAL_GIT" "$@"\n` : '';
  const action =
    mode === 'pause'
      ? `: > "$SLOPQ_READY"
i=0
while [ ! -e "$SLOPQ_RELEASE" ] && [ "$i" -lt 500 ]; do sleep 0.02; i=$((i + 1)); done
[ -e "$SLOPQ_RELEASE" ] || exit 1`
      : `"$REAL_GIT" "$@"
echo ${JSON.stringify(message)} >&2
exit 128`;
  writeFileSync(
    join(dir, 'git'),
    `#!/bin/sh
REAL_GIT=${JSON.stringify(gitBin)}
case " $* " in
  ${match})
    ${guard}${action}
    ;;
esac
exec "$REAL_GIT" "$@"
`,
    { mode: 0o755 },
  );
  h.env.PATH = `${dir}:${h.env.PATH}`;
}

function initRepo(dir: string) {
  git(dir, ['init', '-q', '-b', 'main']);
}

function commitAll(dir: string, message: string) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', message]);
}

async function rejectionMessage(promise: Promise<unknown>) {
  let message = '';
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error);
    message = error.message;
    return true;
  });
  return message;
}

function read(cwd: string, path: string) {
  return readFileSync(join(cwd, path), 'utf8');
}

function bytes(cwd: string, path: string) {
  return [...readFileSync(join(cwd, path))];
}

function hashDir(dir: string, skip?: string) {
  const hash = createHash('sha256');
  function walk(path: string) {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      if (full === skip) continue;
      const stat = statSync(full);
      hash.update(`${full.slice(dir.length)}\0${stat.mode}\0`);
      if (stat.isDirectory()) walk(full);
      else hash.update(readFileSync(full));
    }
  }
  walk(dir);
  return hash.digest('hex');
}

function hashMain(project: string) {
  return hashDir(project, join(project, '.slopq'));
}

function worktrees(project: string) {
  const dir = join(project, '.slopq', 'worktrees');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !name.startsWith('.'));
}

async function setup(t: TestContext, files: Record<string, string> = {}) {
  const h = localHome(t);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected network request');
  });
  const project = join(h.env.HOME, 'project');
  mkdirSync(join(project, 'sub'), { recursive: true });
  initRepo(project);
  writeFileSync(join(project, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  writeFileSync(join(project, 'sub', 'nested.txt'), 'nested\n');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(project, path, '..'), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  commitAll(project, 'init');
  const parent = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: project,
  });
  const slopq = createSlopq(loadSession(parent.id));
  const realSend = slopq.send.bind(slopq);
  const sends: { id: string; text: string }[] = [];
  slopq.send = async (id, text) => {
    sends.push({ id, text });
    h.markUsed(id);
    return undefined;
  };
  const tools = await directTools(loadSession(parent.id), slopq);
  return { h, project, parent, slopq, realSend, sends, tools };
}

async function isolated(s: Setup, args: Record<string, unknown> = {}) {
  const output = await runTool(s.tools, 'worker', {
    task: 'work',
    isolated: true,
    model: 'faux/faux-1',
    ...args,
  });
  const [id = ''] = output.split('\n');
  const cwd = loadSession(id).cwd;
  const copy = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  assert.ok(output.includes(copy));
  s.sends.length = 0;
  return { id, copy, cwd, output };
}

function markActive(t: TestContext, s: Setup, id: string, state: 'running' | 'pending') {
  if (state === 'pending') {
    writeFileSync(s.h.path(id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
    return;
  }
  writeFileSync(
    s.h.path(id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'test', pid: process.pid }),
  );
  holdRunnerLock(t, s.h.path(id, 'lock'));
}

function writePrompt(s: Setup, id: string, text: string) {
  writeFileSync(
    s.h.path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 })}\n`,
  );
}

function refOf(copy: string) {
  return git(copy, ['rev-parse', 'refs/slopq/main']).trim();
}

test('isolated worker prompt names the clone paths and normal worker prompt has none', async (t) => {
  const s = await setup(t);
  const agentPrompt = readAgent('worker', s.project).systemPrompt;
  const normal = await runTool(s.tools, 'worker', { task: 'work', model: 'faux/faux-1' });
  const normalPrompt = loadSession(normal).systemPrompt;
  assert.ok(normalPrompt.startsWith(withEnvironment(agentPrompt, s.project)));
  const environmentEnd = '</environment>';
  const normalEnd = normalPrompt.indexOf(environmentEnd);
  assert.ok(normalEnd !== -1);
  const normalTail = normalPrompt.slice(normalEnd + environmentEnd.length);
  const { id, copy } = await isolated(s, { cwd: 'sub' });
  const isolatedPrompt = loadSession(id).systemPrompt;
  const isolatedEnd = isolatedPrompt.indexOf(environmentEnd);
  assert.ok(isolatedEnd !== -1);
  const isolatedTail = isolatedPrompt.slice(isolatedEnd + environmentEnd.length);
  assert.ok(isolatedTail.indexOf(s.project) < isolatedTail.indexOf(copy));
  assert.ok(isolatedTail.replaceAll(copy, '').includes(s.project));
  assert.ok(!normalTail.includes(s.project));
});

test('worker_list marks isolated workers until their copy is discarded', async (t) => {
  const s = await setup(t);
  const normal = await runTool(s.tools, 'worker', { task: 'normal work', model: 'faux/faux-1' });
  const { id, copy } = await isolated(s);
  async function row(worker: string) {
    return (await runTool(s.tools, 'worker_list', {}))
      .split('\n')
      .find((line) => line.startsWith(`${worker}\t`));
  }
  const normalRow = await row(normal);
  assert.ok(normalRow);
  const normalFields = normalRow.split('\t');
  assert.equal(normalFields.length, 4);
  const isolatedRow = await row(id);
  assert.ok(isolatedRow);
  const isolatedFields = isolatedRow.split('\t');
  assert.equal(isolatedFields.length, 5);
  assert.equal(isolatedFields[3], 'isolated');
  assert.equal(isolatedFields[4], normalFields[3]);
  await runTool(s.tools, 'worker_discard', { id });
  assert.ok(!existsSync(copy));
  const afterRow = await row(id);
  assert.ok(afterRow);
  assert.equal(afterRow.split('\t').length, 4);
  assert.doesNotMatch(afterRow, /isolated/);
});

test('isolated creation snapshots dirty main, maps cwd, carries exclude and disables signing and pushing', async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.project, 'shared.txt'), 'line1\nline2\nline3\nline4\nedited\n');
  writeFileSync(join(s.project, 'untracked.txt'), 'new\n');
  writeFileSync(join(s.project, '.git', 'info', 'exclude'), 'locally-ignored.txt\n');
  writeFileSync(join(s.project, 'locally-ignored.txt'), 'secret\n');
  const gitBefore = hashDir(join(s.project, '.git'));
  const { id, copy, cwd } = await isolated(s, { cwd: 'sub' });
  assert.equal(cwd, join(copy, 'sub'));
  assert.equal(read(copy, 'sub/nested.txt'), 'nested\n');
  assert.equal(read(copy, 'shared.txt'), 'line1\nline2\nline3\nline4\nedited\n');
  assert.equal(read(copy, 'untracked.txt'), 'new\n');
  assert.ok(!existsSync(join(copy, 'locally-ignored.txt')));
  assert.equal(git(copy, ['status', '--porcelain']), '');
  assert.equal(git(copy, ['rev-parse', 'HEAD']).trim(), refOf(copy));
  assert.match(read(copy, '.git/info/exclude'), /locally-ignored\.txt/);
  assert.ok(!existsSync(join(copy, '.slopq')));
  const ignore = join(s.project, '.slopq', 'worktrees', '.gitignore');
  assert.equal(readFileSync(ignore, 'utf8'), '*\n');
  assert.doesNotMatch(git(s.project, ['status', '--porcelain']), /\.slopq\/worktrees/);
  assert.equal(git(copy, ['config', '--local', '--get', 'commit.gpgsign']).trim(), 'false');
  assert.throws(() => git(copy, ['push', 'origin', 'HEAD:refs/heads/evil']));
  assert.equal(git(s.project, ['branch', '--list', 'evil']), '');
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);
  assert.equal(loadSession(id).parentId, s.parent.id);
  assert.equal(git(cwd, ['rev-parse', '--show-toplevel']).trim(), copy);
});

test('isolated creation rejects bad inputs, deletes failed session creates and keeps copies when send fails', async (t) => {
  const s = await setup(t);
  const existing = await isolated(s);
  await assert.rejects(
    runTool(s.tools, 'worker', { task: 'work', id: existing.id, isolated: true }),
    /Cannot use agent, model, cwd or isolated with id/,
  );
  assert.equal(
    await runTool(s.tools, 'worker', { task: 'work', id: existing.id, isolated: false }),
    existing.id,
  );
  const plain = join(s.h.env.HOME, 'plain');
  mkdirSync(plain);
  await assert.rejects(
    runTool(s.tools, 'worker', { task: 'work', isolated: true, cwd: '../plain' }),
    /git repository with at least one commit/,
  );
  const empty = join(s.h.env.HOME, 'empty');
  mkdirSync(empty);
  initRepo(empty);
  await assert.rejects(
    runTool(s.tools, 'worker', { task: 'work', isolated: true, cwd: '../empty' }),
    /git repository with at least one commit/,
  );
  await assert.rejects(
    runTool(s.tools, 'worker', { task: 'work', isolated: true, cwd: existing.copy }),
    /already inside an isolated clone/i,
  );
  const before = worktrees(s.project);
  await assert.rejects(
    runTool(s.tools, 'worker', { task: 'work', isolated: true, model: 'not-a-model' }),
    /provider\/model/,
  );
  assert.deepEqual(worktrees(s.project), before);
  const idsBefore = new Set(readdirSync(s.h.path('')));
  const realSend = s.slopq.send;
  s.slopq.send = async () => {
    throw new Error('start failed');
  };
  let failure: Error | undefined;
  try {
    await runTool(s.tools, 'worker', { task: 'work', isolated: true, model: 'faux/faux-1' });
  } catch (error) {
    failure = error as Error;
  } finally {
    s.slopq.send = realSend;
  }
  assert.ok(failure);
  assert.match(failure.message, /start failed/);
  const created = worktrees(s.project).filter((name) => !before.includes(name));
  assert.equal(created.length, 1);
  const orphanCopy = join(s.project, '.slopq', 'worktrees', created[0]!);
  assert.ok(existsSync(orphanCopy));
  const orphanId = readdirSync(s.h.path('')).find(
    (id) => !id.startsWith('.') && !idsBefore.has(id),
  );
  assert.ok(orphanId);
  assert.equal(loadSession(orphanId).cwd, orphanCopy);
});

test('aborting while the clone is created rejects, starts no worker and removes the clone', async (t) => {
  const s = await setup(t);
  const ready = join(s.h.env.HOME, 'clone-ready');
  const release = join(s.h.env.HOME, 'clone-release');
  s.h.env.SLOPQ_READY = ready;
  s.h.env.SLOPQ_RELEASE = release;
  const path = s.h.env.PATH;
  gitShim(s.h, '*" clone --quiet "*', 'pause');
  const controller = new AbortController();
  const pending = runTool(
    s.tools,
    'worker',
    { task: 'work', isolated: true, model: 'faux/faux-1' },
    controller.signal,
  );
  const sessionsBefore = readdirSync(s.h.path('')).sort();
  try {
    await until(() => existsSync(ready));
    controller.abort();
    writeFileSync(release, '');
    await assert.rejects(pending, /aborted/i);
  } finally {
    writeFileSync(release, '');
    await pending.catch(() => {});
    s.h.env.PATH = path;
  }
  assert.equal(s.sends.length, 0);
  assert.deepEqual(readdirSync(s.h.path('')).sort(), sessionsBefore);
  assert.deepEqual(worktrees(s.project), []);
});

test('isolated creation works from a linked git worktree and maps symlinked cwd', async (t) => {
  const s = await setup(t);
  const linked = join(s.h.env.HOME, 'linked');
  git(s.project, ['worktree', 'add', '-q', '-b', 'linked-branch', linked]);
  const linkedRun = await isolated(s, { cwd: '../linked' });
  assert.equal(linkedRun.cwd, linkedRun.copy);
  assert.equal(read(linkedRun.copy, 'sub/nested.txt'), 'nested\n');
  writeFileSync(join(linkedRun.copy, 'shared.txt'), 'line1\nline2\nlinked worker\nline4\nline5\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id: linkedRun.id }), /Applied/);
  assert.equal(read(linked, 'shared.txt'), 'line1\nline2\nlinked worker\nline4\nline5\n');
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  await runTool(s.tools, 'worker_discard', { id: linkedRun.id });

  const shortcut = join(s.h.env.HOME, 'shortcut');
  symlinkSync(join(s.project, 'sub'), shortcut);
  const { copy, cwd } = await isolated(s, { cwd: '../shortcut' });
  assert.equal(cwd, join(copy, 'sub'));
  assert.equal(read(cwd, 'nested.txt'), 'nested\n');

  const intoCopy = join(s.h.env.HOME, 'intocopy');
  symlinkSync(join(copy, 'sub'), intoCopy);
  await assert.rejects(
    runTool(s.tools, 'worker', {
      task: 'work',
      isolated: true,
      model: 'faux/faux-1',
      cwd: '../intocopy',
    }),
    /Already inside an isolated clone/,
  );
  assert.equal(worktrees(s.project).length, 1);
  assert.equal(s.sends.length, 0);
});

test('an isolated copy survives main history rewrite and prune', async (t) => {
  const s = await setup(t);
  const first = git(s.project, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(s.project, 'shared.txt'), 'second version\n');
  writeFileSync(join(s.project, 'second.txt'), 'second file\n');
  commitAll(s.project, 'second');
  const { id, copy } = await isolated(s);
  writeFileSync(join(copy, 'worker.txt'), 'worker\n');
  git(s.project, ['reset', '--hard', first]);
  git(s.project, ['reflog', 'expire', '--expire=now', '--all']);
  git(s.project, ['gc', '--prune=now']);
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'worker.txt'), 'worker\n');
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  assert.ok(!existsSync(join(s.project, 'second.txt')));
  assert.equal(git(copy, ['status', '--porcelain']), '');
});

test('clean apply merges edits, binary, deleted and executable files, repeats safely and leaves main .git untouched', async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.project, 'binary.dat'), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(s.project, 'removed.txt'), 'remove me\n');
  writeFileSync(join(s.project, 'script.sh'), '#!/bin/sh\necho old\n');
  chmodSync(join(s.project, 'script.sh'), 0o755);
  commitAll(s.project, 'prototype files');
  git(s.project, ['config', '--global', 'diff.noprefix', 'true']);
  git(s.project, ['config', '--global', 'diff.external', '/bin/false']);
  git(s.project, ['config', '--global', 'color.ui', 'always']);
  const gitBefore = hashDir(join(s.project, '.git'));
  s.h.env.GIT_DIR = join(s.project, '.git');
  s.h.env.GIT_INDEX_FILE = join(s.project, '.git', 'index');

  const { id, copy } = await isolated(s);
  writeFileSync(join(s.project, 'shared.txt'), 'main\nline2\nline3\nline4\nline5\n');
  writeFileSync(join(s.project, 'user-new.txt'), 'user\n');
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nworker\nline4\nline5\n');
  writeFileSync(join(copy, 'binary.dat'), Buffer.from([0, 9, 9, 9]));
  rmSync(join(copy, 'removed.txt'));
  chmodSync(join(copy, 'script.sh'), 0o644);
  writeFileSync(join(copy, 'added.txt'), 'added\n');

  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'shared.txt'), 'main\nline2\nworker\nline4\nline5\n');
  assert.deepEqual(bytes(s.project, 'binary.dat'), [0, 9, 9, 9]);
  assert.ok(!existsSync(join(s.project, 'removed.txt')));
  assert.equal(statSync(join(s.project, 'script.sh')).mode & 0o777, 0o644);
  assert.equal(read(s.project, 'added.txt'), 'added\n');
  assert.equal(read(s.project, 'user-new.txt'), 'user\n');
  assert.equal(read(copy, 'shared.txt'), 'line1\nline2\nworker\nline4\nline5\n');
  assert.equal(git(copy, ['status', '--porcelain']), '');
  assert.equal(git(copy, ['rev-parse', 'HEAD']).trim(), refOf(copy));

  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Nothing to apply/);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nworker\nline4\nagain\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'shared.txt'), 'main\nline2\nworker\nline4\nagain\n');
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);

  assert.match(await runTool(s.tools, 'worker_discard', { id }), /Discarded/);
  assert.ok(!existsSync(copy));
  assert.deepEqual(worktrees(s.project), []);
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);
});

test('apply uses the copy git context so main filters do not rewrite and global filters round-trip', async (t) => {
  function content(changes: Record<number, string> = {}) {
    return (
      Array.from({ length: 12 }, (_, index) => changes[index + 1] ?? `line${index + 1}`).join(
        '\n',
      ) + '\n'
    );
  }
  const s = await setup(t, { '.gitattributes': 'shared.txt filter=up\n' });
  writeFileSync(join(s.project, 'shared.txt'), content());
  commitAll(s.project, 'long shared');
  git(s.project, ['config', 'filter.up.smudge', 'tr a-z A-Z']);
  const gitBefore = hashDir(join(s.project, '.git'));

  const first = await isolated(s);
  writeFileSync(join(first.copy, 'shared.txt'), content({ 11: 'line11 worker' }));
  writeFileSync(join(s.project, 'shared.txt'), content({ 2: 'line2 main' }));
  assert.match(await runTool(s.tools, 'worker_apply', { id: first.id }), /Applied/);
  assert.deepEqual(
    readFileSync(join(s.project, 'shared.txt')),
    Buffer.from(content({ 2: 'line2 main', 11: 'line11 worker' })),
  );
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);
  await runTool(s.tools, 'worker_discard', { id: first.id });

  git(s.project, ['config', '--global', 'filter.flip.clean', 'tr a-z A-Z']);
  git(s.project, ['config', '--global', 'filter.flip.smudge', 'tr A-Z a-z']);
  writeFileSync(join(s.project, '.gitattributes'), 'shared.txt filter=flip\n');
  const second = await isolated(s);
  writeFileSync(
    join(second.copy, 'shared.txt'),
    content({ 2: 'line2 main', 4: 'line4 worker', 11: 'line11 worker' }),
  );
  writeFileSync(
    join(s.project, 'shared.txt'),
    content({ 2: 'line2 main', 9: 'line9 main', 11: 'line11 worker' }),
  );
  assert.match(await runTool(s.tools, 'worker_apply', { id: second.id }), /Applied/);
  assert.deepEqual(
    readFileSync(join(s.project, 'shared.txt')),
    Buffer.from(
      content({ 2: 'line2 main', 4: 'line4 worker', 9: 'line9 main', 11: 'line11 worker' }),
    ),
  );
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);
});

test('two isolated workers apply to main one after the other', async (t) => {
  const s = await setup(t);
  const first = await isolated(s);
  const second = await isolated(s);
  writeFileSync(join(s.project, 'shared.txt'), 'main\nline2\nline3\nline4\nline5\n');
  writeFileSync(join(first.copy, 'shared.txt'), 'line1\nline2\nfirst\nline4\nline5\n');
  writeFileSync(join(first.copy, 'first.txt'), 'first\n');
  writeFileSync(join(second.copy, 'shared.txt'), 'line1\nline2\nline3\nline4\nsecond\n');
  writeFileSync(join(second.copy, 'second.txt'), 'second\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id: first.id }), /Applied/);
  assert.equal(read(s.project, 'first.txt'), 'first\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id: second.id }), /Applied/);
  assert.equal(read(s.project, 'shared.txt'), 'main\nline2\nfirst\nline4\nsecond\n');
  assert.equal(read(s.project, 'first.txt'), 'first\n');
  assert.equal(read(s.project, 'second.txt'), 'second\n');
  for (const { copy } of [first, second]) {
    assert.equal(git(copy, ['status', '--porcelain']), '');
    assert.equal(git(copy, ['rev-parse', 'HEAD']).trim(), refOf(copy));
  }
});

test('worker follow-up applies after a user commit and a user revert stays reverted', async (t) => {
  const s = await setup(t);
  const { id, copy } = await isolated(s);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nworker\nline4\nline5\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  commitAll(s.project, 'user commit');
  const userHead = git(s.project, ['rev-parse', 'HEAD']).trim();
  const gitBefore = hashDir(join(s.project, '.git'));
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nworker\nline4\nfollow-up\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nworker\nline4\nfollow-up\n');
  assert.equal(git(s.project, ['rev-parse', 'HEAD']).trim(), userHead);
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);
  assert.equal(git(copy, ['status', '--porcelain']), '');

  writeFileSync(join(s.project, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Nothing to apply/);
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  writeFileSync(join(copy, 'later.txt'), 'later\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'later.txt'), 'later\n');
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  assert.equal(git(copy, ['status', '--porcelain']), '');
});

test('conflicts leave main untouched and the worker resolves text, binary and delete conflicts by rebasing', async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.project, 'binary.dat'), Buffer.from([0, 1, 2]));
  writeFileSync(join(s.project, 'gone.txt'), 'base\n');
  writeFileSync(join(s.project, 'kept.txt'), 'base\n');
  commitAll(s.project, 'conflict base');
  const { id, copy } = await isolated(s);
  const oldRef = refOf(copy);
  writeFileSync(join(copy, 'first.txt'), 'first commit\n');
  commitAll(copy, 'worker one');
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2 worker\nline3\nline4\nline5\n');
  writeFileSync(join(copy, 'binary.dat'), Buffer.from([0, 9, 9]));
  rmSync(join(copy, 'gone.txt'));
  writeFileSync(join(copy, 'kept.txt'), 'worker\n');
  commitAll(copy, 'worker two');

  writeFileSync(join(s.project, 'shared.txt'), 'line1\nline2 main\nline3\nline4\nline5\n');
  writeFileSync(join(s.project, 'binary.dat'), Buffer.from([0, 7, 7]));
  writeFileSync(join(s.project, 'gone.txt'), 'main\n');
  rmSync(join(s.project, 'kept.txt'));
  const mainBefore = hashMain(s.project);
  const gitBefore = hashDir(join(s.project, '.git'));

  const result = await rejectionMessage(runTool(s.tools, 'worker_apply', { id }));
  assert.match(result, /main tree is unchanged/);
  assert.match(result, /CONFLICT .*shared\.txt/);
  assert.match(result, /CONFLICT .*binary\.dat/);
  assert.match(result, /CONFLICT .*gone\.txt/);
  assert.match(result, /CONFLICT .*kept\.txt/);
  assert.match(result, /call worker_apply again after its report/);
  assert.equal(s.sends.length, 1);
  assert.equal(s.sends[0]!.id, id);
  const sent = s.sends[0]!.text;
  assert.match(sent, /Your clone could not be merged into the main tree\. In your clone:/);
  assert.match(sent, /CONFLICT/);
  assert.match(sent, /shared\.txt/);
  assert.match(sent, /Run `git rebase slopq\/main`/);
  assert.match(sent, /git merge-base --is-ancestor slopq\/main HEAD/);
  assert.doesNotMatch(sent, /origin\/main/);
  assert.equal(read(copy, 'shared.txt'), 'line1\nline2 worker\nline3\nline4\nline5\n');
  assert.deepEqual(bytes(copy, 'binary.dat'), [0, 9, 9]);
  assert.ok(!existsSync(join(copy, 'gone.txt')));
  assert.equal(read(copy, 'kept.txt'), 'worker\n');
  assert.equal(git(copy, ['status', '--porcelain']), '');
  assert.notEqual(refOf(copy), oldRef);
  assert.equal(hashMain(s.project), mainBefore);

  s.sends.length = 0;
  assert.match(
    await rejectionMessage(runTool(s.tools, 'worker_apply', { id })),
    /CONFLICT .*shared\.txt/,
  );
  assert.equal(s.sends.length, 1);
  assert.equal(hashMain(s.project), mainBefore);

  git(copy, ['rebase', 'origin/main']);
  assert.throws(() => git(copy, ['merge-base', '--is-ancestor', 'slopq/main', 'HEAD']));
  assert.throws(() => git(copy, ['rebase', 'slopq/main']));
  assert.ok(
    existsSync(join(copy, '.git', 'rebase-merge')) ||
      existsSync(join(copy, '.git', 'rebase-apply')),
  );
  s.sends.length = 0;
  const unfinished = await rejectionMessage(runTool(s.tools, 'worker_apply', { id }));
  assert.match(unfinished, /The clone has an unfinished merge or rebase\./);
  assert.match(unfinished, /main tree is unchanged/);
  assert.equal(s.sends.length, 1);
  assert.match(s.sends[0]!.text, /Reason:\nThe clone has an unfinished merge or rebase\./);
  assert.match(s.sends[0]!.text, /Run `git rebase slopq\/main`/);
  assert.equal(hashMain(s.project), mainBefore);

  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2 resolved\nline3\nline4\nline5\n');
  writeFileSync(join(copy, 'binary.dat'), Buffer.from([0, 9, 9]));
  git(copy, ['rm', '-q', '-f', 'gone.txt']);
  writeFileSync(join(copy, 'kept.txt'), 'worker\n');
  git(copy, ['add', 'shared.txt', 'binary.dat', 'kept.txt']);
  s.sends.length = 0;
  const rebasing = await rejectionMessage(runTool(s.tools, 'worker_apply', { id }));
  assert.match(rebasing, /The clone has an unfinished merge or rebase\./);
  assert.equal(s.sends.length, 1);
  assert.equal(hashMain(s.project), mainBefore);
  git(copy, ['rebase', '--continue']);
  assert.doesNotThrow(() => git(copy, ['merge-base', '--is-ancestor', 'slopq/main', 'HEAD']));
  assert.equal(git(copy, ['rev-list', '--count', 'refs/slopq/main..HEAD']).trim(), '2');
  assert.equal(git(copy, ['status', '--porcelain']), '');
  assert.equal(hashMain(s.project), mainBefore);

  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2 resolved\nline3\nline4\nline5\n');
  assert.deepEqual(bytes(s.project, 'binary.dat'), [0, 9, 9]);
  assert.ok(!existsSync(join(s.project, 'gone.txt')));
  assert.equal(read(s.project, 'kept.txt'), 'worker\n');
  assert.equal(read(s.project, 'first.txt'), 'first commit\n');
  assert.equal(git(copy, ['status', '--porcelain']), '');
  assert.equal(git(copy, ['rev-parse', 'HEAD']).trim(), refOf(copy));
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);
});

test('the worker can merge slopq/main instead of rebasing and later main edits stay', async (t) => {
  const s = await setup(t);
  const { id, copy } = await isolated(s);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2 worker\nline3\nline4\nline5\n');
  writeFileSync(join(s.project, 'shared.txt'), 'line1\nline2 main\nline3\nline4\nline5\n');
  assert.match(await rejectionMessage(runTool(s.tools, 'worker_apply', { id })), /CONFLICT/);
  writeFileSync(
    join(s.project, 'shared.txt'),
    'line1\nline2 main\nline3\nline4 main-late\nline5\n',
  );
  writeFileSync(join(s.project, 'late-main.txt'), 'late main\n');
  const mainLate = hashMain(s.project);

  assert.throws(() => git(copy, ['merge', 'slopq/main']));
  s.sends.length = 0;
  const merging = await rejectionMessage(runTool(s.tools, 'worker_apply', { id }));
  assert.match(merging, /The clone has an unfinished merge or rebase\./);
  assert.equal(hashMain(s.project), mainLate);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2 resolved\nline3\nline4\nline5\n');
  git(copy, ['add', 'shared.txt']);
  assert.equal(hashMain(s.project), mainLate);

  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  const parents = git(copy, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ');
  assert.equal(parents.length, 3);
  assert.equal(
    read(s.project, 'shared.txt'),
    'line1\nline2 resolved\nline3\nline4 main-late\nline5\n',
  );
  assert.equal(read(s.project, 'late-main.txt'), 'late main\n');
  assert.equal(read(copy, 'shared.txt'), 'line1\nline2 resolved\nline3\nline4\nline5\n');
  assert.equal(git(copy, ['status', '--porcelain']), '');
});

test('apply finishes a staged merge that has no content change', async (t) => {
  const s = await setup(t);
  const { id, copy } = await isolated(s);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2 worker\nline3\nline4\nline5\n');
  writeFileSync(join(s.project, 'shared.txt'), 'line1\nline2 main\nline3\nline4\nline5\n');
  assert.match(await rejectionMessage(runTool(s.tools, 'worker_apply', { id })), /CONFLICT/);
  assert.throws(() => git(copy, ['merge', 'slopq/main']));
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2 worker\nline3\nline4\nline5\n');
  git(copy, ['add', 'shared.txt']);
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  const parents = git(copy, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ');
  assert.equal(parents.length, 3);
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2 worker\nline3\nline4\nline5\n');
});

test('apply refuses an ignored file in main at a path the worker adds without changing main', async (t) => {
  const s = await setup(t, { '.gitignore': 'ignored.log\n' });
  writeFileSync(join(s.project, 'ignored.log'), 'main ignored\n');
  const gitBefore = hashDir(join(s.project, '.git'));
  const { id, copy } = await isolated(s);
  const oldRef = refOf(copy);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nline3 worker\nline4\nline5\n');
  writeFileSync(join(copy, 'ignored.log'), 'worker ignored\n');
  git(copy, ['add', '-f', 'ignored.log']);
  await assert.rejects(
    runTool(s.tools, 'worker_apply', { id }),
    /git apply failed: .*already exists/,
  );
  assert.equal(read(s.project, 'ignored.log'), 'main ignored\n');
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  assert.equal(read(copy, 'ignored.log'), 'worker ignored\n');
  assert.equal(read(copy, 'shared.txt'), 'line1\nline2\nline3 worker\nline4\nline5\n');
  assert.equal(refOf(copy), oldRef);
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);
  await assert.rejects(runTool(s.tools, 'worker_discard', { id }), /unapplied work/);
  await runTool(s.tools, 'worker_discard', { id, force: true });
  assert.ok(!existsSync(copy));
});

test('apply refuses changed submodules', async (t) => {
  const s = await setup(t);
  const subsrc = join(s.h.env.HOME, 'subsrc');
  mkdirSync(subsrc);
  initRepo(subsrc);
  writeFileSync(join(subsrc, 'f'), 'one\n');
  commitAll(subsrc, 'one');
  const first = git(subsrc, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(subsrc, 'f'), 'two\n');
  commitAll(subsrc, 'two');
  const second = git(subsrc, ['rev-parse', 'HEAD']).trim();
  git(s.project, ['update-index', '--add', '--cacheinfo', `160000,${first},submod`]);
  mkdirSync(join(s.project, 'submod'));
  commitAll(s.project, 'submodule');
  const gitBefore = hashDir(join(s.project, '.git'));
  const { id, copy } = await isolated(s);
  const oldRef = refOf(copy);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nline3 worker\nline4\nline5\n');
  git(copy, ['update-index', '--cacheinfo', `160000,${second},submod`]);
  await assert.rejects(runTool(s.tools, 'worker_apply', { id }), /submodules: submod/);
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  assert.equal(refOf(copy), oldRef);
  assert.equal(hashDir(join(s.project, '.git')), gitBefore);
});

test('apply and discard reject non-isolated workers and directories that are not verified copies', async (t) => {
  const s = await setup(t);
  const normal = await runTool(s.tools, 'worker', { task: 'work', model: 'faux/faux-1' });
  s.h.markUsed(normal);
  await assert.rejects(runTool(s.tools, 'worker_apply', { id: normal }), /not isolated/);
  await assert.rejects(runTool(s.tools, 'worker_discard', { id: normal }), /not isolated/);
  await assert.rejects(
    runTool(s.tools, 'worker_apply', { id: 'unknown' }),
    /Not a worker of this session/,
  );

  const fake = join(s.project, '.slopq', 'worktrees', 'fake');
  mkdirSync(join(fake, '.git'), { recursive: true });
  const fakeWorker = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd: fake },
    loadSession(s.parent.id),
  );
  s.h.markUsed(fakeWorker.id);
  writeFileSync(join(fake, 'keep.txt'), 'keep\n');
  await assert.rejects(
    runTool(s.tools, 'worker_discard', { id: fakeWorker.id, force: true }),
    /not isolated/,
  );
  assert.equal(read(fake, 'keep.txt'), 'keep\n');
});

test('discard refuses uncommitted work, commits on other branches and stashes, but ignores tags and remote branches', async (t) => {
  const s = await setup(t);
  const { id, copy } = await isolated(s);
  writeFileSync(join(copy, 'shared.txt'), 'dirty\n');
  await assert.rejects(runTool(s.tools, 'worker_discard', { id }), /unapplied work/);
  assert.ok(existsSync(copy));
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');

  git(copy, ['checkout', '-q', '-b', 'other']);
  writeFileSync(join(copy, 'other.txt'), 'other\n');
  commitAll(copy, 'other branch');
  git(copy, ['checkout', '-q', '-']);
  await assert.rejects(runTool(s.tools, 'worker_discard', { id }), /unapplied work/);
  git(copy, ['branch', '-D', 'other']);

  writeFileSync(join(copy, 'head.txt'), 'head\n');
  commitAll(copy, 'head commit');
  await assert.rejects(runTool(s.tools, 'worker_discard', { id }), /unapplied work/);
  git(copy, ['reset', '--hard', '-q', 'slopq/main']);

  const tree = git(copy, ['rev-parse', 'HEAD^{tree}']).trim();
  const tagged = git(copy, ['commit-tree', tree, '-p', 'HEAD', '-m', 'tagged']).trim();
  git(copy, ['tag', 'v1', tagged]);
  const remote = git(copy, ['commit-tree', tree, '-p', 'HEAD', '-m', 'remote']).trim();
  git(copy, ['update-ref', 'refs/remotes/origin/extra', remote]);

  writeFileSync(join(copy, 'shared.txt'), 'stashed\n');
  git(copy, ['stash', 'push', '-q', '-m', 'wip']);
  assert.equal(git(copy, ['status', '--porcelain']), '');
  await assert.rejects(runTool(s.tools, 'worker_discard', { id }), /unapplied work/);
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Nothing to apply\./);
  await assert.rejects(runTool(s.tools, 'worker_discard', { id }), /unapplied work/);

  git(copy, ['stash', 'pop', '-q']);
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'shared.txt'), 'stashed\n');
  assert.match(await runTool(s.tools, 'worker_discard', { id }), /Discarded/);
  assert.ok(!existsSync(copy));
});

test('discard sees untracked files with status.showUntrackedFiles=no and conflicts work under hostile global config', async (t) => {
  const s = await setup(t);
  for (const [key, value] of [
    ['status.showUntrackedFiles', 'no'],
    ['color.ui', 'always'],
    ['merge.ff', 'only'],
    ['merge.verifySignatures', 'true'],
    ['merge.conflictStyle', 'zdiff3'],
    ['diff.noprefix', 'true'],
    ['status.branch', 'true'],
    ['rerere.enabled', 'true'],
  ] as const)
    git(s.project, ['config', '--global', key, value]);
  const { id, copy } = await isolated(s);
  writeFileSync(join(copy, 'untracked.txt'), 'keep me\n');
  await assert.rejects(runTool(s.tools, 'worker_discard', { id }), /unapplied work/);
  assert.ok(existsSync(copy));
  rmSync(join(copy, 'untracked.txt'));

  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2 worker\nline3\nline4\nline5\n');
  writeFileSync(join(s.project, 'shared.txt'), 'line1\nline2 main\nline3\nline4\nline5\n');
  const mainBefore = hashMain(s.project);
  const result = await rejectionMessage(runTool(s.tools, 'worker_apply', { id }));
  assert.match(result, /CONFLICT .*shared\.txt/);
  assert.equal(hashMain(s.project), mainBefore);
  assert.throws(() => git(copy, ['rebase', 'slopq/main']));
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2 resolved\nline3\nline4\nline5\n');
  git(copy, ['add', 'shared.txt']);
  git(copy, ['rebase', '--continue']);
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2 resolved\nline3\nline4\nline5\n');
  assert.equal(git(copy, ['status', '--porcelain']), '');
});

test('a running worker blocks apply and discard and becomes applicable after it stops', async (t) => {
  const s = await setup(t);
  s.h.env.NODE_OPTIONS = `--import=${new URL('../../../../test/support/tools-fixture.ts', import.meta.url)}`;
  const { id, copy } = await isolated(s);
  await s.realSend(id, 'assigned task');
  try {
    await until(() => existsSync(join(copy, 'ready')));
    await assert.rejects(runTool(s.tools, 'worker_apply', { id }), /Session is busy/);
    await assert.rejects(
      runTool(s.tools, 'worker_discard', { id, force: true }),
      /Session is busy/,
    );
    const queued = s.h.path(id, 'inbox/queued');
    writeFileSync(queued, JSON.stringify({ text: 'queued' }));
    await assert.rejects(runTool(s.tools, 'worker_apply', { id }), /Session is busy/);
    await assert.rejects(
      runTool(s.tools, 'worker_discard', { id, force: true }),
      /Session is busy/,
    );
    assert.equal(readFileSync(queued, 'utf8'), JSON.stringify({ text: 'queued' }));
    rmSync(queued);
  } finally {
    writeFileSync(join(copy, 'release'), '');
    await s.h.idle(id);
  }
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'ready'), '');
});

test('apply and discard refuse a pending session with Session is busy', async (t) => {
  const s = await setup(t);
  const { id, copy } = await isolated(s);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nline3 worker\nline4\nline5\n');
  const queued = s.h.path(id, 'inbox/queued');
  writeFileSync(queued, JSON.stringify({ text: 'queued' }));
  await assert.rejects(runTool(s.tools, 'worker_apply', { id }), /Session is busy/);
  await assert.rejects(runTool(s.tools, 'worker_discard', { id, force: true }), /Session is busy/);
  assert.equal(readFileSync(queued, 'utf8'), JSON.stringify({ text: 'queued' }));
  assert.ok(existsSync(copy));
  rmSync(queued);
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
});

test('a message arriving during apply waits until the apply releases session ownership', async (t) => {
  const s = await setup(t);
  s.h.fake();
  const { id, copy } = await isolated(s);
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nline3 worker\nline4\nline5\n');
  const ready = join(s.h.env.HOME, 'shim-ready');
  const release = join(s.h.env.HOME, 'shim-release');
  s.h.env.SLOPQ_READY = ready;
  s.h.env.SLOPQ_RELEASE = release;
  gitShim(s.h, '*" apply --whitespace=nowarn -"*', 'pause');
  const applying = runTool(s.tools, 'worker_apply', { id });
  try {
    await until(() => existsSync(ready));
    assert.equal(s.h.unlocked(id), false);
    const request = await s.realSend(id, 'ping');
    assert.ok(request);
    assert.equal(s.h.unlocked(id), false);
    assert.deepEqual(s.h.pending(id), [request]);
    assert.equal(s.h.messages(id).length, 0);
    assert.equal(s.h.json(id, 'status').state, 'idle');
    writeFileSync(release, '');
    assert.match(await applying, /Applied/);
  } finally {
    writeFileSync(release, '');
    await applying.catch(() => {});
  }
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nline3 worker\nline4\nline5\n');
  await until(() =>
    s.h
      .messages(id)
      .some((message) => message.role === 'user' && JSON.stringify(message).includes('ping')),
  );
  await s.h.idle(id);
  assert.equal(s.h.messages(id).filter((message) => message.role === 'user').length, 1);
});

test('isolation neutralizes git hooks and commit signing config', async (t) => {
  const s = await setup(t);
  const template = join(s.h.env.HOME, 'git-template');
  const hooks = join(template, 'hooks');
  mkdirSync(hooks, { recursive: true });
  const marker = join(s.h.env.HOME, 'hook-ran');
  for (const name of [
    'post-checkout',
    'post-commit',
    'pre-commit',
    'post-merge',
    'pre-merge-commit',
    'reference-transaction',
  ]) {
    writeFileSync(join(hooks, name), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, {
      mode: 0o755,
    });
  }
  const gpgMarker = join(s.h.env.HOME, 'gpg-ran');
  const gpg = join(s.h.env.HOME, 'fake-gpg');
  writeFileSync(gpg, `#!/bin/sh\ntouch ${JSON.stringify(gpgMarker)}\nexit 1\n`, { mode: 0o755 });
  git(s.project, ['config', '--global', 'init.templateDir', template]);
  git(s.project, ['config', '--global', 'core.hooksPath', hooks]);
  git(s.project, ['config', '--global', 'commit.gpgsign', 'true']);
  git(s.project, ['config', '--global', 'gpg.program', gpg]);
  git(s.project, ['config', '--global', 'rerere.enabled', 'true']);
  const { id, copy } = await isolated(s);
  assert.ok(existsSync(join(copy, '.git', 'hooks', 'post-checkout')));
  writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nline3 worker\nline4\nline5\n');
  assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
  assert.equal(read(s.project, 'shared.txt'), 'line1\nline2\nline3 worker\nline4\nline5\n');
  await runTool(s.tools, 'worker_discard', { id });
  assert.ok(!existsSync(marker));
  assert.ok(!existsSync(gpgMarker));
});

for (const step of ['commit', 'main', 'ref'] as const) {
  test(`a failed clean apply after the ${step} step is healed by applying again`, async (t) => {
    const s = await setup(t);
    const gitBefore = hashDir(join(s.project, '.git'));
    const { id, copy } = await isolated(s);
    const oldRef = refOf(copy);
    writeFileSync(join(s.project, 'shared.txt'), 'main\nline2\nline3\nline4\nline5\n');
    writeFileSync(join(copy, 'shared.txt'), 'line1\nline2\nworker\nline4\nline5\n');
    const path = s.h.env.PATH;
    const options = { message: `simulated crash after ${step}` };
    if (step === 'commit')
      gitShim(s.h, '*" commit --quiet -m worker changes"*', 'after', { ...options, cwd: copy });
    else if (step === 'main')
      gitShim(s.h, '*" apply --whitespace=nowarn -"*', 'after', {
        ...options,
        cwd: s.project,
      });
    else gitShim(s.h, '*" update-ref refs/slopq/main HEAD"*', 'after', options);
    try {
      await assert.rejects(runTool(s.tools, 'worker_apply', { id }), /simulated crash/);
    } finally {
      s.h.env.PATH = path;
    }
    if (step === 'commit') {
      assert.equal(read(s.project, 'shared.txt'), 'main\nline2\nline3\nline4\nline5\n');
      assert.equal(refOf(copy), oldRef);
      assert.equal(git(copy, ['status', '--porcelain']), '');
      assert.match(await runTool(s.tools, 'worker_apply', { id }), /Applied/);
    } else {
      assert.equal(read(s.project, 'shared.txt'), 'main\nline2\nworker\nline4\nline5\n');
      if (step === 'main') assert.equal(refOf(copy), oldRef);
      assert.match(await runTool(s.tools, 'worker_apply', { id }), /Nothing to apply/);
    }
    assert.equal(read(s.project, 'shared.txt'), 'main\nline2\nworker\nline4\nline5\n');
    assert.equal(read(copy, 'shared.txt'), 'line1\nline2\nworker\nline4\nline5\n');
    assert.notEqual(refOf(copy), oldRef);
    assert.equal(git(copy, ['status', '--porcelain']), '');
    assert.equal(git(copy, ['rev-parse', 'HEAD']).trim(), refOf(copy));
    assert.equal(hashDir(join(s.project, '.git')), gitBefore);
  });
}

test('sending to a discarded isolated worker rejects before queueing and keeps status', async (t) => {
  const s = await setup(t);
  const { id, copy } = await isolated(s);
  await runTool(s.tools, 'worker_discard', { id });
  const status = s.h.json(id, 'status');
  await assert.rejects(s.realSend(id, 'again'), new RegExp(copy));
  assert.deepEqual(s.h.pending(id), []);
  assert.deepEqual(s.h.json(id, 'status'), status);
});

test('worker shared-tree check lists active sessions and requires an isolation choice', async (t) => {
  const s = await setup(t);
  const running = await createSession({
    agent: 'worker',
    model: 'faux/faux-1',
    cwd: s.project,
    title: 'Root running work',
  });
  markActive(t, s, running.id, 'running');
  const pending = await createSession({
    agent: 'worker',
    model: 'faux/faux-1',
    cwd: join(s.project, 'sub'),
  });
  writePrompt(s, pending.id, 'Nested pending work');
  markActive(t, s, pending.id, 'pending');
  const sessionsBefore = readdirSync(s.h.path('')).sort();
  const worktreesBefore = worktrees(s.project);
  const expected = [
    ['worker', 'running', 'Root running work'],
    ['worker', 'pending', 'Nested pending work'],
  ];
  function assertListed(text: string) {
    for (const [agent, state, subject] of expected)
      assert.ok(
        text.includes(`- ${agent} ${state} ${JSON.stringify(subject)}`),
        `missing ${agent} ${state} ${subject} in ${text}`,
      );
  }

  await assert.rejects(
    runTool(s.tools, 'worker', {
      task: 'work',
      description: 'Share work',
      model: 'faux/faux-1',
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assertListed(error.message);
      assert.match(
        error.message,
        /Pass isolated: true for a separate clone or isolated: false to share the tree\.$/,
      );
      return true;
    },
  );
  assert.deepEqual(readdirSync(s.h.path('')).sort(), sessionsBefore);
  assert.deepEqual(worktrees(s.project), worktreesBefore);
  assert.equal(s.sends.length, 0);

  const shared = await runTool(s.tools, 'worker', {
    task: 'work',
    description: 'Share work',
    model: 'faux/faux-1',
    isolated: false,
  });
  const [sharedId] = shared.split('\n');
  assert.match(sharedId ?? '', /^[0-9a-f-]{36}$/);
  assertListed(shared);
  assert.equal(loadSession(sharedId!).parentId, s.parent.id);
  assert.equal(s.sends.length, 1);

  const isolatedRun = await isolated(s);
  assert.doesNotMatch(isolatedRun.output, /Other sessions are active in this tree/);
  assert.ok(existsSync(isolatedRun.copy));
});

test('read-only sessions never block a worker and a read-only worker starts with a notice', async (t) => {
  const s = await setup(t);
  const reviewer = await createSession({
    agent: 'reviewer',
    model: 'faux/faux-1',
    cwd: s.project,
    title: 'Active reviewer',
  });
  markActive(t, s, reviewer.id, 'running');
  const writer = await runTool(s.tools, 'worker', {
    task: 'write',
    description: 'Write beside reviewer',
    model: 'faux/faux-1',
  });
  assert.match(writer, /^[0-9a-f-]{36}/);
  assert.match(writer, /Other sessions are active in this tree:/);
  assert.ok(writer.includes('- reviewer running "Active reviewer"'));

  const writerSession = await createSession({
    agent: 'worker',
    model: 'faux/faux-1',
    cwd: s.project,
    title: 'Active writer',
  });
  markActive(t, s, writerSession.id, 'running');
  const reader = await runTool(s.tools, 'worker', {
    task: 'read',
    description: 'Read beside writer',
    agent: 'reviewer',
    model: 'faux/faux-1',
  });
  assert.match(reader, /^[0-9a-f-]{36}/);
  assert.match(reader, /Other sessions are active in this tree:/);
  assert.ok(reader.includes('- worker running "Active writer"'));
});

test('worker shared-tree check treats unreadable active agents as writing', async (t) => {
  const s = await setup(t);
  for (const name of ['gone', 'broken']) {
    writeFileSync(join(s.h.agentDir, `${name}.md`), `---\ntools: []\n---\n${name}`);
  }
  const gone = await createSession({
    agent: 'gone',
    model: 'faux/faux-1',
    cwd: s.project,
    title: 'Deleted agent',
  });
  markActive(t, s, gone.id, 'running');
  rmSync(join(s.h.agentDir, 'gone.md'));
  const broken = await createSession({
    agent: 'broken',
    model: 'faux/faux-1',
    cwd: s.project,
    title: 'Broken agent',
  });
  markActive(t, s, broken.id, 'pending');
  writeFileSync(join(s.h.agentDir, 'broken.md'), '---\nname: wrong\n---\nBroken');
  await assert.rejects(
    runTool(s.tools, 'worker', {
      task: 'work',
      description: 'Work beside unreadable agents',
      model: 'faux/faux-1',
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Other sessions are active in this tree:/);
      assert.ok(error.message.includes('"Deleted agent"'));
      assert.ok(error.message.includes('"Broken agent"'));
      return true;
    },
  );
});

test('a one-off run without a session id checks active sessions in the tree', async (t) => {
  const s = await setup(t);
  const other = await createSession({
    agent: 'worker',
    model: 'faux/faux-1',
    cwd: s.project,
    title: 'One-off blocker',
  });
  markActive(t, s, other.id, 'running');
  const config = await sessionConfig({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: s.project,
  });
  const tools = await directTools({ ...config, tools: ['worker'] });
  await assert.rejects(
    runTool(tools, 'worker', {
      task: 'work',
      description: 'One-off work',
      model: 'faux/faux-1',
    }),
    /One-off blocker/,
  );
});

test('worker starts normally without isolation when no other session is active in its tree', async (t) => {
  const s = await setup(t);
  const result = await runTool(s.tools, 'worker', {
    task: 'work',
    description: 'Normal work',
    model: 'faux/faux-1',
  });
  assert.match(result, /^[0-9a-f-]{36}$/);
});

test('worker shared-tree check ignores self, own workers, idle sessions and isolated clones', async (t) => {
  const s = await setup(t);
  markActive(t, s, s.parent.id, 'running');
  const ownWorker = await createSession(
    { agent: 'worker', model: 'faux/faux-1', cwd: s.project },
    loadSession(s.parent.id),
  );
  markActive(t, s, ownWorker.id, 'running');
  await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: s.project,
    title: 'Idle other',
  });
  const { copy } = await isolated(s);
  const cloneOther = await createSession({
    agent: 'orchestrator',
    model: 'faux/faux-1',
    cwd: copy,
    title: 'Clone other',
  });
  markActive(t, s, cloneOther.id, 'running');

  const result = await runTool(s.tools, 'worker', {
    task: 'work',
    description: 'Normal work',
    model: 'faux/faux-1',
  });
  assert.match(result, /^[0-9a-f-]{36}$/);
  assert.ok(!result.includes('Idle other'));
  assert.ok(!result.includes('Clone other'));
});

test('worker shared-tree check uses the target cwd git root and plain directory', async (t) => {
  const s = await setup(t);
  const nested = await createSession({
    agent: 'worker',
    model: 'faux/faux-1',
    cwd: join(s.project, 'sub'),
    title: 'Nested other',
  });
  markActive(t, s, nested.id, 'running');
  await assert.rejects(
    runTool(s.tools, 'worker', {
      task: 'work',
      description: 'Nested work',
      model: 'faux/faux-1',
      cwd: 'sub',
    }),
    /Nested other/,
  );

  const otherRepo = join(s.h.env.HOME, 'other-repo');
  mkdirSync(otherRepo);
  initRepo(otherRepo);
  const elsewhere = await runTool(s.tools, 'worker', {
    task: 'work',
    description: 'Work elsewhere',
    model: 'faux/faux-1',
    cwd: '../other-repo',
  });
  assert.match(elsewhere, /^[0-9a-f-]{36}$/);

  const plain = join(s.h.env.HOME, 'plain');
  mkdirSync(join(plain, 'sub'), { recursive: true });
  const plainOther = await createSession({
    agent: 'worker',
    model: 'faux/faux-1',
    cwd: plain,
    title: 'Plain other',
  });
  markActive(t, s, plainOther.id, 'running');
  await assert.rejects(
    runTool(s.tools, 'worker', {
      task: 'work',
      description: 'Plain work',
      model: 'faux/faux-1',
      cwd: '../plain',
    }),
    /Plain other/,
  );
  const nestedPlain = await runTool(s.tools, 'worker', {
    task: 'work',
    description: 'Nested plain work',
    model: 'faux/faux-1',
    cwd: '../plain/sub',
  });
  assert.match(nestedPlain, /^[0-9a-f-]{36}$/);
});
