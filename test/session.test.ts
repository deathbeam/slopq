import assert from 'node:assert/strict';
import cp, { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type ThinkingLevel,
} from '@earendil-works/pi-ai';
import { type ListOptions, slopq } from 'slopq';
import { createAgent } from '../src/agent.ts';
import { listAgents } from '../src/context.ts';
import { listSessions } from '../src/runner.ts';
import {
  createSession,
  eventLog,
  lastRecord,
  loadSession,
  type SessionMeta,
  sessionConfig,
} from '../src/session.ts';
import { createSlopq } from '../src/slopq.ts';
import { faux } from './faux.ts';
import { bin, home } from './home.ts';

function withEnv(t: TestContext, env: NodeJS.ProcessEnv) {
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
}

function writeAgent(root: string, id: string, source: string) {
  const dir = join(root, '.agents', 'agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.md`), source);
}

test('new creates independent private sessions, not keyed by cwd', (t) => {
  const { env, agentDir, ok, path } = home(t);
  env.UNRELATED = 'do not persist';
  const first = ok(['new']).trim();
  const second = ok(['new', '--dir', 'config', '--dir', agentDir, '--model', 'faux/a/b']).trim();
  assert.notEqual(first, second);
  const then = Date.now() / 1000 - 9000;
  for (const id of [first, second]) {
    for (const name of ['status.json', 'events.jsonl']) utimesSync(path(id, name), then, then);
  }
  assert.equal(
    ok(['ls']),
    [first, second]
      .sort()
      .map((id) => `${id}\tdefault\tidle\t2h\t${env.HOME}\t\n`)
      .join(''),
  );
  assert.equal(statSync(path(second)).mode & 0o777, 0o700);
  const meta = readFileSync(path(second, 'meta.json'), 'utf8');
  assert.ok(!meta.includes(env.UNRELATED));
  const session: SessionMeta = JSON.parse(meta);
  assert.deepEqual(session.dirs, [env.XDG_CONFIG_HOME, agentDir]);
  assert.deepEqual(session.tools, []);
  assert.equal(session.model, 'faux/a/b');
  assert.equal(session.agent, 'default');
  assert.ok(!('role' in session));
});

test('ls orders status and event activity, shows one line of the first committed prompt and resets on clear', (t) => {
  const { env, ok, path } = home(t);
  const cwd = join(env.HOME, 'a\tb\nc');
  mkdirSync(cwd);
  const first = ok(['new', '--agent', 'worker', '--cwd', cwd]).trim();
  const second = ok(['new']).trim();
  const history = path(first, 'messages.jsonl');
  assert.deepEqual(lastRecord(history), { record: undefined, end: 0, torn: false });
  const user = (text: string) =>
    JSON.stringify({ role: 'user', content: [{ type: 'text', text }] });
  const torn = Buffer.from(`${user('not yet committed')}😀`).subarray(0, -1);
  writeFileSync(history, torn);
  assert.deepEqual(lastRecord(history), { record: undefined, end: 0, torn: true });
  const now = Date.now() / 1000;
  utimesSync(path(first, 'status.json'), now, now - 9000);
  utimesSync(path(first, 'events.jsonl'), now, now - 720);
  utimesSync(path(second, 'status.json'), now, now - 360);
  utimesSync(path(second, 'events.jsonl'), now, now - 9000);
  const worker = `${first}\tworker\tidle\t12m\t${env.HOME}/a b c\t`;
  const other = `${second}\tdefault\tidle\t6m\t${env.HOME}\t\n`;
  assert.equal(ok(['ls']), `${other}${worker}\n`);
  assert.deepEqual(readFileSync(history), torn);
  const prompt = ` \x1b[31mHello\x1b[0m\x07\u202e\n\r\t  world\u2028${'😀'.repeat(90)}`;
  writeFileSync(history, `${user(prompt)}\n${user('later')}\n`);
  assert.equal(ok(['ls']), `${other}${worker}Hello world ${'😀'.repeat(68)}\n`);
  ok(['clear', first]);
  const cleared = ok(['ls']).split('\n')[0].split('\t');
  assert.equal(cleared[0], first);
  assert.match(cleared[3], /^\d+s$/);
  assert.equal(cleared[5], '');
});

test('listing, tail lookup and event recovery read only edge blocks, including oversized and torn records', (t) => {
  const { env, ok, path } = home(t);
  const id = ok(['new']).trim();
  const history = path(id, 'messages.jsonl');
  const events = path(id, 'events.jsonl');
  const text = '👋'.repeat(33000);
  const first = JSON.stringify({ role: 'user', content: text });
  const middle = JSON.stringify({ data: 'x'.repeat(4 * 1024 * 1024) });
  const last = { role: 'assistant', content: text, seq: 42 };
  const committed = Buffer.from(`${first}\n${middle}\n${JSON.stringify(last)}\n`);
  const torn = Buffer.from(`{"text":"${text}`).subarray(0, -1);
  const data = Buffer.concat([committed, torn]);
  writeFileSync(history, data);
  writeFileSync(events, data);

  const previous = process.env;
  process.env = env;
  const reads = t.mock.method(fs, 'readSync');
  const files = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    assert.equal(listSessions()[0].prompt, text);
    assert.deepEqual(lastRecord(history), { record: last, end: committed.length, torn: true });
    eventLog(path(id))('clear');
    let bytes = 0;
    for (const { result } of [...reads.mock.calls, ...files.mock.calls]) {
      assert.ok(result !== undefined);
      bytes += typeof result === 'number' ? result : Buffer.byteLength(result);
    }
    assert.ok(bytes >= 3 * Buffer.byteLength(text) && bytes < 1024 * 1024, `read ${bytes} bytes`);
  } finally {
    process.env = previous;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readFileSync(history), data);
  const repaired = Buffer.concat([committed, Buffer.from('{"seq":43,"type":"clear"}\n')]);
  assert.deepEqual(readFileSync(events), repaired);
  assert.deepEqual(lastRecord(events), {
    record: { seq: 43, type: 'clear' },
    end: repaired.length,
    torn: false,
  });
});

test('ls reads workers before parents at every depth and computes waiting before scoping', (t) => {
  const { env, path } = home(t);
  withEnv(t, env);
  const parent = createSession();
  const child = createSession({}, loadSession(parent.id));
  const worker = createSession({}, loadSession(child.id));
  const order: string[] = [];
  const readFile = readFileSync;
  const readDir = fs.readdirSync;
  const sessions = join(env.XDG_STATE_HOME, 'slopq', 'sessions');
  const labels = new Map([
    [path(parent.id, 'status.json'), 'parent'],
    [path(child.id, 'status.json'), 'child'],
    [path(worker.id, 'status.json'), 'worker'],
  ]);
  t.mock.method(fs, 'readFileSync', ((file: unknown, options?: unknown) => {
    if (typeof file === 'string') {
      const label = labels.get(file);
      if (label) order.push(label);
    }
    return (readFile as (...args: unknown[]) => unknown)(file, options);
  }) as typeof fs.readFileSync);
  t.mock.method(fs, 'readdirSync', ((dir: string) =>
    dir === sessions ? [parent.id, child.id, worker.id] : readDir(dir)) as typeof fs.readdirSync);
  syncBuiltinESMExports();
  try {
    assert.equal(listSessions().length, 3);
    assert.deepEqual(order, ['worker', 'child', 'parent']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  writeFileSync(path(worker.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  assert.deepEqual(
    listSessions(parent.id).map(({ id, state }) => [id, state]),
    [[child.id, 'waiting']],
  );
});

test('ls leaves session files unchanged and starts no flock when no session claims to be running', (t) => {
  const { env, ok, path } = home(t);
  withEnv(t, env);
  const idle = createSession();
  const pending = createSession();
  writeFileSync(path(pending.id, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const errored = createSession();
  writeFileSync(
    path(errored.id, 'status.json'),
    JSON.stringify({ state: 'error', message: 'failed' }),
  );
  const root = join(env.XDG_STATE_HOME, 'slopq', 'sessions');
  const snapshot = () => {
    const result: Record<string, string> = {};
    const walk = (dir: string, rel: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        const key = rel ? `${rel}/${entry.name}` : entry.name;
        const info = statSync(file);
        result[key] = entry.isDirectory()
          ? `dir:${info.mode}:${info.mtimeMs}`
          : `file:${info.mode}:${info.mtimeMs}:${readFileSync(file).toString('base64')}`;
        if (entry.isDirectory()) walk(file, key);
      }
    };
    walk(root, '');
    return result;
  };
  const before = snapshot();
  const listing = ok(['ls']);
  assert.match(listing, /\tidle\t/);
  assert.match(listing, /\tpending\t/);
  assert.match(listing, /\terror\t/);
  assert.deepEqual(snapshot(), before);
  const spawnSyncMock = t.mock.method(cp, 'spawnSync');
  syncBuiltinESMExports();
  try {
    const rows = listSessions().map(({ id, state }) => `${id}\t${state}`);
    assert.equal(spawnSyncMock.mock.callCount(), 0);
    assert.deepEqual(
      rows.sort(),
      [`${idle.id}\tidle`, `${pending.id}\tpending`, `${errored.id}\terror`].sort(),
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(snapshot(), before);
});

test('ls shows error for a running status with no lock and does not create the lock', (t) => {
  const { env, path } = home(t);
  withEnv(t, env);
  const id = createSession().id;
  writeFileSync(
    path(id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'stale', pid: 999999 }),
  );
  assert.equal(listSessions().find((row) => row.id === id)?.state, 'error');
  assert.ok(!existsSync(path(id, 'lock')));
});

test('ls filters by cwd and state for API and CLI and validates before listing', (t) => {
  const { env, cli, ok, path } = home(t);
  withEnv(t, env);
  const root = env.HOME;
  const validate = /Expected session state: running, pending, waiting, idle, error/;
  // @ts-expect-error An unknown state fails at runtime before listing.
  assert.throws(() => slopq.ls({ state: ['bogus'] }), validate);
  // @ts-expect-error A state list must be an array.
  assert.throws(() => slopq.ls({ state: 'idle' }), TypeError);
  for (const cwd of ['', null, 1]) {
    // @ts-expect-error cwd must be a nonempty string.
    assert.throws(() => slopq.ls({ cwd }), {
      name: 'TypeError',
      message: 'Expected a directory path',
    });
  }
  writeFileSync(join(root, 'file'), '');
  assert.throws(() => slopq.ls({ cwd: join(root, 'file') }), /Not a directory/);

  const dir = join(root, 'work');
  const nested = join(dir, 'nested');
  mkdirSync(nested, { recursive: true });
  const link = join(root, 'work-link');
  symlinkSync(dir, link);
  const rootIdle = createSession({ cwd: root }).id;
  const dirIdle = createSession({ cwd: dir }).id;
  const dirPending = createSession({ cwd: dir }).id;
  writeFileSync(path(dirPending, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const dirWaiting = createSession({ cwd: dir }).id;
  const nestedPending = createSession({ cwd: nested }, loadSession(dirWaiting)).id;
  writeFileSync(path(nestedPending, 'inbox/queued'), JSON.stringify({ text: 'queued' }));
  const sorted = (...values: string[]) => [...values].sort();
  const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id).sort();
  const cliIds = (text: string) =>
    text
      ? text
          .trimEnd()
          .split('\n')
          .map((line) => line.split('\t')[0])
          .sort()
      : [];
  const all = sorted(rootIdle, dirIdle, dirPending, dirWaiting, nestedPending);
  const inDir = sorted(dirIdle, dirPending, dirWaiting);

  assert.deepEqual(ids(slopq.ls()), all);
  assert.deepEqual(ids(slopq.ls({ cwd: root })), [rootIdle]);
  assert.deepEqual(ids(slopq.ls({ cwd: link })), inDir);
  const filter: ListOptions = { cwd: dir, state: ['idle', 'waiting'] };
  assert.deepEqual(ids(slopq.ls(filter)), sorted(dirIdle, dirWaiting));
  assert.deepEqual(
    ids(slopq.ls({ state: ['idle', 'pending'] })),
    sorted(rootIdle, dirIdle, dirPending, nestedPending),
  );
  assert.deepEqual(ids(slopq.ls({ state: [] })), []);
  assert.deepEqual(ids(createSlopq(loadSession(dirWaiting)).ls()), [nestedPending]);
  assert.deepEqual(ids(createSlopq(loadSession(dirWaiting)).ls({ cwd: dir })), []);

  assert.deepEqual(cliIds(ok(['ls'])), all);
  assert.deepEqual(cliIds(ok(['ls', '--cwd', '.'])), [rootIdle]);
  assert.deepEqual(cliIds(ok(['ls', '--cwd', link])), inDir);
  assert.deepEqual(
    cliIds(ok(['ls', '--state', 'idle', '--state', 'pending'])),
    sorted(rootIdle, dirIdle, dirPending, nestedPending),
  );
  assert.deepEqual(
    cliIds(ok(['ls', '--cwd', dir, '--state', 'idle', '--state', 'waiting'])),
    sorted(dirIdle, dirWaiting),
  );
  assert.equal(ok(['ls', '--cwd', join(root, 'missing')]), '');
  assert.equal(ok(['ls', '--state', 'running']), '');
  const badState = cli(['ls', '--state', 'bogus']);
  assert.equal(badState.status, 1);
  assert.equal(badState.stdout, '');
  assert.match(badState.stderr, validate);
  for (const args of [
    ['ls', 'extra'],
    ['ls', '--bogus'],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: /);
  }

  const gone = join(root, 'gone');
  mkdirSync(gone);
  const goneId = createSession({ cwd: gone }).id;
  rmSync(gone, { recursive: true });
  assert.deepEqual(ids(slopq.ls({ cwd: gone })), [goneId]);
  assert.deepEqual(cliIds(ok(['ls', '--cwd', gone])), [goneId]);
});

test('ls filters direct workers by parent and intersects with the bound scope', (t) => {
  const { env, cli, ok, path } = home(t);
  withEnv(t, env);
  const dir = join(env.HOME, 'dir');
  const other = join(env.HOME, 'other');
  mkdirSync(dir);
  mkdirSync(other);
  const rootA = createSession({ cwd: dir }).id;
  const childA = createSession({ cwd: dir }, loadSession(rootA)).id;
  const grandA = createSession({ cwd: other }, loadSession(childA)).id;
  const rootB = createSession({ cwd: dir }).id;
  const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);
  const cliIds = (text: string) =>
    text
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t')[0]);
  assert.deepEqual(ids(slopq.ls({ parentId: rootA })), [childA]);
  assert.deepEqual(ids(slopq.ls({ parentId: rootA, cwd: dir })), [childA]);
  assert.deepEqual(ids(slopq.ls({ parentId: rootA, cwd: other })), []);
  assert.deepEqual(ids(slopq.ls({ parentId: rootA, state: ['idle'] })), [childA]);
  assert.deepEqual(ids(slopq.ls({ parentId: rootA, state: ['pending'] })), []);
  assert.deepEqual(ids(slopq.ls({ parentId: grandA })), []);
  assert.deepEqual(ids(slopq.ls({ parentId: 'unknown' })), []);
  assert.deepEqual(cliIds(ok(['ls', '--parent', rootA])), [childA]);
  assert.deepEqual(cliIds(ok(['ls', '--parent', rootA, '--cwd', dir])), [childA]);
  assert.deepEqual(cliIds(ok(['ls', '--parent', rootA, '--state', 'idle'])), [childA]);
  assert.equal(ok(['ls', '--parent', 'unknown']), '');
  const bound = createSlopq(loadSession(rootA));
  assert.deepEqual(ids(bound.ls()), [childA]);
  assert.deepEqual(ids(bound.ls({ parentId: rootA })), [childA]);
  assert.deepEqual(ids(bound.ls({ parentId: rootB })), []);
  assert.deepEqual(ids(bound.ls({ parentId: rootA, cwd: other })), []);
  rmSync(path(rootA), { recursive: true });
  assert.deepEqual(ids(slopq.ls({ parentId: rootA })), [childA]);
  // @ts-expect-error JS callers cannot pass a non-string parent ID.
  assert.throws(() => slopq.ls({ parentId: 1 }), {
    name: 'TypeError',
    message: 'Expected parent ID',
  });
  const bad = cli(['ls', '--parent']);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^error: option '--parent <id>' argument missing/);
});

test('ls renders a terminal tree ordered by newest subtree activity and keeps pipes flat', (t) => {
  const { env, ok, path } = home(t);
  withEnv(t, env);
  const dir = join(env.HOME, 'dir');
  const other = join(env.HOME, 'other');
  mkdirSync(dir);
  mkdirSync(other);
  const P = createSession({ cwd: dir }).id;
  const C1 = createSession({ cwd: dir }, loadSession(P)).id;
  const G1 = createSession({ cwd: dir }, loadSession(C1)).id;
  const C2 = createSession({ cwd: dir }, loadSession(P)).id;
  const Q = createSession({ cwd: dir }).id;
  const H = createSession({ cwd: other }).id;
  const V = createSession({ cwd: dir }, loadSession(H)).id;
  const D = createSession({ cwd: dir }).id;
  const M = createSession({ cwd: dir }, loadSession(D)).id;
  rmSync(path(D), { recursive: true });
  const now = Date.now() / 1000;
  const at = (id: string, seconds: number) => {
    const time = now - seconds;
    for (const name of ['status.json', 'events.jsonl']) utimesSync(path(id, name), time, time);
  };
  at(P, 90);
  at(C1, 50);
  at(G1, 10);
  at(C2, 70);
  at(Q, 20);
  at(H, 5);
  at(V, 40);
  at(M, 25);
  const labels = new Map([
    [P, 'P'],
    [C1, 'C1'],
    [G1, 'G1'],
    [C2, 'C2'],
    [Q, 'Q'],
    [H, 'H'],
    [V, 'V'],
    [M, 'M'],
  ]);
  const shape = (text: string) =>
    text.split('\n').map((line) => {
      const match = /^([│├└─ ]*)([0-9a-f-]{36})\s/.exec(line);
      assert.ok(match, line);
      const label = labels.get(match[2]);
      assert.ok(label, line);
      return `${match[1]}${label}`;
    });
  const tty = (command: string, extra: NodeJS.ProcessEnv = {}) => {
    const child = spawnSync('script', ['-qec', `exec "$NODE" "$BIN" ${command}`, '/dev/null'], {
      env: { ...env, ...extra, NODE: process.execPath, BIN: bin },
      cwd: env.HOME,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr || child.stdout);
    return child.stdout.replace(/\r\n/g, '\n').replace(/\n$/, '');
  };
  const flat = ok(['ls']).split('\n').slice(0, -1);
  assert.deepEqual(
    flat.map((line) => line.split('\t')[0]),
    [H, G1, Q, M, V, C1, C2, P],
  );
  assert.ok(flat.every((line) => line.split('\t').length === 6));
  assert.ok(!flat.some((line) => /[├└│─]/.test(line)));
  const tree = tty('ls --cwd "$DIR"', { DIR: dir });
  assert.ok(!tree.includes('\t'));
  assert.ok(tree.includes('  '));
  assert.deepEqual(shape(tree), ['P', '├─ C1', '│  └─ G1', '└─ C2', 'Q', 'M', 'V']);
  const workers = tty('ls --parent "$P"', { P });
  assert.deepEqual(shape(workers), ['C1', 'C2']);
});

test('new snapshots CLI, agent and environment defaults for Pi streams, including off and old sessions', async (t) => {
  const { env, agentDir, ok, json } = home(t);
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  env.SLOPQ_MODEL = 'faux/faux-1';
  const old = ok(['new']).trim();
  assert.ok(!('thinking' in json(old, 'meta')));
  env.SLOPQ_THINKING = 'low';
  const inherited = ok(['new']).trim();
  const agentFile = join(agentDir, 'writer.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-2\nthinking: max\n---\nWrite.');
  const writer = ok(['new', '--agent', 'writer']).trim();
  const override = ok([
    'new',
    '--agent',
    'writer',
    '--model',
    'faux/faux-1',
    '--thinking',
    'off',
  ]).trim();
  writeFileSync(agentFile, 'Changed');
  env.SLOPQ_THINKING = 'medium';

  for (const [id, model, thinking] of [
    [old, 'faux-1', undefined],
    [inherited, 'faux-1', 'low'],
    [writer, 'faux-2', 'max'],
    [override, 'faux-1', 'off'],
  ] as const) {
    const session = loadSession(id);
    assert.equal(session.thinking, thinking);
    let request: [string, string, ThinkingLevel | undefined] | undefined;
    faux.setResponses([
      (_, options, _state, actual) => {
        assert.ok(options?.sessionId);
        request = [actual.id, options.sessionId, options.reasoning];
        return fauxAssistantMessage('answer');
      },
    ]);
    await (await createAgent(session, undefined)).prompt('question');
    assert.deepEqual(request, [model, id, thinking === 'off' ? undefined : thinking]);
  }
});

test('invalid thinking fails before creating state', (t) => {
  const { env, agentDir, cli } = home(t);
  writeFileSync(join(agentDir, 'bad.md'), '---\nthinking: false\n---\nTest');
  for (const args of [
    ['new', '--agent', 'bad'],
    ['new', '--thinking', 'none'],
    ['run', '--thinking', 'huge', 'text'],
  ]) {
    assert.match(cli(args).stderr, /Expected thinking level/);
  }
  env.SLOPQ_THINKING = 'invalid';
  assert.match(cli(['new']).stderr, /Expected thinking level/);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('run rejects invalid thinking without waiting for open stdin', async (t) => {
  const { env } = home(t);
  const child = spawn(process.execPath, [bin, 'run', '--thinking', 'huge', 'text'], { env });
  t.after(() => child.kill());
  const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(10000) });
  assert.equal(code, 1);
});

test('agent metadata validates optional matching name and nonempty description without storing it', (t) => {
  const { cli, ok, agentDir, json } = home(t);
  writeFileSync(join(agentDir, 'good.md'), '---\nname: good\ndescription: Good agent\n---\nPrompt');
  const id = ok(['new', '--agent', 'good']).trim();
  const meta = json(id, 'meta');
  assert.deepEqual(meta.tools, []);
  assert.equal(meta.systemPrompt, 'Prompt');
  assert.ok(!('name' in meta));
  assert.ok(!('description' in meta));
  for (const [agent, source, message] of [
    ['mismatch', '---\nname: other\ndescription: Good\n---\nPrompt', /name must match/],
    ['empty', '---\ndescription: ""\n---\nPrompt', /description must be nonempty/],
    ['blank', '---\ndescription: "  "\n---\nPrompt', /description must be nonempty/],
    ['null', '---\ndescription:\n---\nPrompt', /description must be nonempty/],
    ['list', '---\ndescription: [a]\n---\nPrompt', /description must be nonempty/],
  ] as const) {
    writeFileSync(join(agentDir, `${agent}.md`), source);
    const result = cli(['new', '--agent', agent]);
    assert.equal(result.status, 1, agent);
    assert.match(result.stderr, message);
  }
});

test('agent discovery uses shared overrides, skips malformed agents and never falls back to bundled', (t) => {
  const { env, agentDir } = home(t);
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  writeFileSync(
    join(agentDir, 'alpha.md'),
    '---\nname: alpha\ndescription: Alpha agent\n---\nSecret alpha prompt',
  );
  writeFileSync(join(agentDir, 'plain.md'), '---\ntools: [bash]\n---\nSecret plain prompt');
  writeFileSync(join(agentDir, 'broken.md'), '---\nname: wrong\ndescription: Broken\n---\nSecret');
  writeFileSync(join(agentDir, 'empty.md'), '---\ndescription: " "\n---\nSecret');
  writeFileSync(join(agentDir, 'worker.md'), '---\nname: wrong\ndescription: Broken\n---\nSecret');
  writeFileSync(
    join(agentDir, 'orchestrator.md'),
    '---\ndescription: Override\ntools: [bash]\n---\nSecret override prompt',
  );
  const found = listAgents(env.HOME);
  assert.deepEqual(
    found.find((agent) => agent.id === 'alpha'),
    {
      id: 'alpha',
      description: 'Alpha agent',
      tools: [],
      path: join(agentDir, 'alpha.md'),
    },
  );
  assert.deepEqual(
    found.find((agent) => agent.id === 'orchestrator'),
    {
      id: 'orchestrator',
      description: 'Override',
      tools: ['bash'],
      path: join(agentDir, 'orchestrator.md'),
    },
  );
  assert.equal(found.find((agent) => agent.id === 'plain')?.description, undefined);
  assert.equal(
    found.find((agent) => agent.id === 'worker'),
    undefined,
  );
  assert.equal(
    found.find((agent) => agent.id === 'broken'),
    undefined,
  );
  assert.equal(
    found.find((agent) => agent.id === 'empty'),
    undefined,
  );
});

test('agent lookup uses the Git root through cwd for .git directories and files', (t) => {
  const { env } = home(t);
  withEnv(t, env);
  const outer = join(env.HOME, 'outer');
  const repo = join(outer, 'repo');
  const nested = join(repo, 'a', 'b');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeAgent(outer, 'outside', 'Outside prompt');
  writeAgent(repo, 'root-agent', 'Root prompt');
  writeAgent(join(repo, 'a'), 'middle-agent', 'Middle prompt');
  writeAgent(nested, 'leaf-agent', 'Leaf prompt');
  for (const [id, prompt] of [
    ['root-agent', 'Root prompt'],
    ['middle-agent', 'Middle prompt'],
    ['leaf-agent', 'Leaf prompt'],
  ] as const) {
    assert.equal(sessionConfig({ agent: id, cwd: nested }).systemPrompt, prompt);
  }
  assert.throws(() => sessionConfig({ agent: 'outside', cwd: nested }), /Unknown agent/);
  const listed = listAgents(nested).map((agent) => agent.id);
  assert.ok(listed.includes('root-agent'));
  assert.ok(listed.includes('middle-agent'));
  assert.ok(listed.includes('leaf-agent'));
  assert.ok(!listed.includes('outside'));

  const worktree = join(outer, 'worktree');
  const worktreeNested = join(worktree, 'x', 'y');
  mkdirSync(worktreeNested, { recursive: true });
  writeFileSync(join(worktree, '.git'), 'gitdir: /somewhere\n');
  writeAgent(outer, 'file-outside', 'File outside');
  writeAgent(worktree, 'file-root', 'File root prompt');
  writeAgent(worktreeNested, 'file-leaf', 'File leaf prompt');
  assert.equal(
    sessionConfig({ agent: 'file-root', cwd: worktreeNested }).systemPrompt,
    'File root prompt',
  );
  assert.equal(
    sessionConfig({ agent: 'file-leaf', cwd: worktreeNested }).systemPrompt,
    'File leaf prompt',
  );
  assert.throws(
    () => sessionConfig({ agent: 'file-outside', cwd: worktreeNested }),
    /Unknown agent/,
  );
  assert.ok(listAgents(worktreeNested).some((agent) => agent.id === 'file-root'));
  assert.ok(!listAgents(worktreeNested).some((agent) => agent.id === 'file-outside'));
});

test('agent lookup without Git uses only cwd and ignores parent .agents', (t) => {
  const { env } = home(t);
  withEnv(t, env);
  const parent = join(env.HOME, 'plain', 'parent');
  const child = join(parent, 'child');
  mkdirSync(child, { recursive: true });
  writeAgent(parent, 'parent-only', 'Parent prompt');
  writeAgent(child, 'child-only', 'Child prompt');
  assert.throws(() => sessionConfig({ agent: 'parent-only', cwd: child }), /Unknown agent/);
  assert.equal(sessionConfig({ agent: 'child-only', cwd: child }).systemPrompt, 'Child prompt');
  const listed = listAgents(child).map((agent) => agent.id);
  assert.ok(listed.includes('child-only'));
  assert.ok(!listed.includes('parent-only'));
});

test('agent lookup precedence is nearest local, parent project, global, then bundled', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const prompt = (cwd: string) => sessionConfig({ agent: 'worker', cwd }).systemPrompt;
  assert.match(prompt(nested), /Complete the assigned task/);
  writeFileSync(join(agentDir, 'worker.md'), '---\ndescription: Global worker\n---\nGlobal prompt');
  assert.equal(prompt(nested), 'Global prompt');
  writeAgent(project, 'worker', '---\ndescription: Root worker\n---\nRoot prompt');
  assert.equal(prompt(nested), 'Root prompt');
  writeAgent(nested, 'worker', '---\ndescription: Leaf worker\n---\nLeaf prompt');
  assert.equal(prompt(nested), 'Leaf prompt');
  assert.equal(
    listAgents(nested).find((agent) => agent.id === 'worker')?.description,
    'Leaf worker',
  );
});

test('malformed nearer agents mask lower-priority copies for selection and listing', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(agentDir, 'worker.md'), '---\ndescription: Global worker\n---\nGlobal prompt');
  writeAgent(project, 'worker', '---\nname: wrong\n---\nBroken');
  assert.throws(() => sessionConfig({ agent: 'worker', cwd: nested }), /name must match/);
  assert.equal(
    listAgents(nested).find((agent) => agent.id === 'worker'),
    undefined,
  );
  writeFileSync(join(agentDir, 'orchestrator.md'), '---\nname: wrong\n---\nBroken');
  assert.throws(() => sessionConfig({ agent: 'orchestrator', cwd: nested }), /name must match/);
  assert.equal(
    listAgents(nested).find((agent) => agent.id === 'orchestrator'),
    undefined,
  );
});

test('old XDG agent directory is ignored', (t) => {
  const { env } = home(t);
  withEnv(t, env);
  const legacy = join(env.XDG_CONFIG_HOME, 'slopq', 'agents');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'legacy.md'), 'Legacy prompt');
  writeFileSync(
    join(legacy, 'worker.md'),
    '---\ndescription: Legacy worker\n---\nLegacy worker prompt',
  );
  assert.throws(() => sessionConfig({ agent: 'legacy', cwd: env.HOME }), /Unknown agent/);
  assert.ok(!listAgents(env.HOME).some((agent) => agent.id === 'legacy'));
  assert.match(
    sessionConfig({ agent: 'worker', cwd: env.HOME }).systemPrompt,
    /Complete the assigned task/,
  );
});

test('regular .agents files do not break agent discovery', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  writeFileSync(join(agentDir, 'shared.md'), 'Shared prompt');
  const agentsFile = join(env.HOME, 'agents-file');
  const agentsDirFile = join(env.HOME, 'agents-dir-file');
  mkdirSync(agentsFile);
  mkdirSync(join(agentsDirFile, '.agents'), { recursive: true });
  writeFileSync(join(agentsFile, '.agents'), 'not a directory');
  writeFileSync(join(agentsDirFile, '.agents', 'agents'), 'not a directory');
  for (const cwd of [agentsFile, agentsDirFile]) {
    assert.equal(sessionConfig({ agent: 'shared', cwd }).systemPrompt, 'Shared prompt');
    assert.match(
      sessionConfig({ agent: 'worker', cwd }).systemPrompt,
      /Complete the assigned task/,
    );
    assert.ok(listAgents(cwd).some((agent) => agent.id === 'shared'));
  }
});

test('non-file agent entries fail directly, are omitted from listings and mask lower copies', (t) => {
  const { env, agentDir } = home(t);
  withEnv(t, env);
  for (const id of ['fifo-agent', 'link-agent', 'device-agent']) {
    writeFileSync(join(agentDir, `${id}.md`), `Lower ${id} prompt`);
  }
  writeFileSync(join(agentDir, 'lower-agent.md'), 'Lower prompt');
  const project = join(env.HOME, 'project');
  const localAgents = join(project, '.agents', 'agents');
  mkdirSync(localAgents, { recursive: true });
  const fifo = join(localAgents, 'fifo-agent.md');
  const fifoTarget = join(env.HOME, 'target-fifo');
  for (const path of [fifo, fifoTarget]) {
    const made = spawnSync('mkfifo', [path], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
  }
  symlinkSync(fifoTarget, join(localAgents, 'link-agent.md'));
  symlinkSync('/dev/null', join(localAgents, 'device-agent.md'));
  const source = new URL('../src/session.ts', import.meta.url).href;
  const contextSource = new URL('../src/context.ts', import.meta.url).href;
  const script = `
    import { listAgents } from ${JSON.stringify(contextSource)};
    import { sessionConfig } from ${JSON.stringify(source)};
    const cwd = process.env.SLOPQ_TEST_CWD;
    const errors = [];
    for (const agent of ['fifo-agent', 'link-agent', 'device-agent']) {
      try { sessionConfig({ agent, cwd }); } catch (error) { errors.push(error.message); }
    }
    const listed = listAgents(cwd).map((agent) => agent.id);
    const bundled = sessionConfig({ agent: 'worker', cwd }).systemPrompt;
    console.log(JSON.stringify({ errors, listed, bundled }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...env, SLOPQ_TEST_CWD: project },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.errors.length, 3);
  for (const error of result.errors) assert.match(error, /not a file/);
  for (const id of ['fifo-agent', 'link-agent', 'device-agent']) {
    assert.ok(!result.listed.includes(id));
  }
  assert.ok(result.listed.includes('lower-agent'));
  assert.match(result.bundled, /Complete the assigned task/);
});

test('--cwd selects local agents and child sessions inherit the parent cwd but default to default agent', (t) => {
  const { env, cli, ok, json } = home(t);
  withEnv(t, env);
  const project = join(env.HOME, 'project');
  const nested = join(project, 'nested');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeAgent(nested, 'local-agent', 'Local prompt');
  assert.match(cli(['new', '--agent', 'local-agent']).stderr, /Unknown agent: local-agent/);
  const parent = ok(['new', '--agent', 'worker', '--cwd', nested]).trim();
  const direct = ok(['new', '--agent', 'local-agent', '--cwd', nested]).trim();
  assert.equal(json(direct, 'meta').systemPrompt, 'Local prompt');
  assert.equal(json(direct, 'meta').cwd, json(parent, 'meta').cwd);
  const child = createSession({ agent: 'local-agent' }, loadSession(parent));
  assert.equal(child.agent, 'local-agent');
  assert.equal(child.systemPrompt, 'Local prompt');
  assert.equal(child.cwd, json(parent, 'meta').cwd);
  assert.equal(createSession({}, loadSession(parent)).agent, 'default');
});

test('invalid paths, agents, models and unknown sessions fail without creating sessions', (t) => {
  const { cli, ok, agentDir } = home(t);
  writeFileSync(join(agentDir, 'bad.md'), '---\ntools: bash\n---\nTest');
  for (const args of [
    ['new', '--agent', '../bad'],
    ['new', '--agent', 'bad'],
    ['new', '--agent', 'missing'],
    ['new', '--cwd', 'missing'],
    ['new', '--dir', join(agentDir, 'bad.md')],
    ['new', '--model', 'missing-provider'],
    ['exec', '../bad', '--', 'true'],
    ['exec', '00000000-0000-0000-0000-000000000000', '--', 'true'],
    ['wait', '00000000-0000-0000-0000-000000000000'],
    ['last', '00000000-0000-0000-0000-000000000000'],
    ['run', 'no model'],
  ]) {
    const child = cli(args);
    assert.equal(child.status, 1, args.join(' '));
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /^slopq: /);
  }
  assert.equal(ok(['ls']), '');
});

test('exec inherits cwd, stdin, stdout, stderr and status, with literal arguments', (t) => {
  const { env, cli, ok } = home(t);
  const cwd = join(env.HOME, 'work dir');
  mkdirSync(cwd);
  const id = ok(['new', '--cwd', cwd]).trim();
  const script = `console.log(process.cwd(), process.argv[1], require('node:fs').readFileSync(0, 'utf8'));
    console.error(process.env.HOME); process.exitCode = 17`;
  const child = cli(['exec', id, '--', process.execPath, '-e', script, '$HOME; *'], 'input');
  assert.equal(child.stdout, `${cwd} $HOME; * input\n`);
  assert.equal(child.stderr, `${env.HOME}\n`);
  assert.equal(child.status, 17);
  assert.equal(cli(['exec', id, '--', 'sh', '-c', 'kill -PIPE $$']).status, 141);
});

test('exec requires a literal -- and passes --help and -- through unchanged', (t) => {
  const { env, cli, ok } = home(t);
  const id = ok(['new']).trim();
  const marker = join(env.HOME, 'ran');
  for (const args of [
    ['exec', id, 'touch', marker],
    ['exec', id, '--help'],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^slopq: Expected -- before command/);
  }
  const noCommand = cli(['exec', id]);
  assert.equal(noCommand.status, 1);
  assert.equal(noCommand.stdout, '');
  assert.match(noCommand.stderr, /^error: missing required argument 'command'/);
  const missing = cli(['exec', id, '--']);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /^slopq: Expected command after --/);
  assert.ok(!existsSync(marker));
  const child = cli([
    'exec',
    id,
    '--',
    'sh',
    '-c',
    'printf "%s\\n" "$@"',
    'sh',
    '--help',
    '--',
    '-x',
  ]);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.equal(child.stdout, '--help\n--\n-x\n');
});

test('run sends text, piped input, or both and prints only the final answer, without state', (t) => {
  const { env, agentDir, fake, ok, cli } = home(t);
  writeFileSync(join(agentDir, 'writer.md'), '---\nmodel: faux/faux-1\n---\nWrite.');
  writeFileSync(join(agentDir, 'prompt-name.md'), '---\nmodel: missing/model\n---\nPrompt name.');
  fake();
  assert.equal(ok(['run', '--thinking', 'minimal', 'argv text']), 'argv text\n');
  assert.equal(ok(['run'], 'piped text'), 'piped text\n');
  assert.equal(ok(['run', 'argv text'], 'piped text'), 'argv text\n\npiped text\n');
  assert.equal(ok(['run', 'argv text'], ' \n\t'), 'argv text\n');
  for (const args of [['run'], ['run', '  ']]) {
    const result = cli(args, ' \n');
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Expected prompt text or piped stdin/);
  }
  assert.equal(ok(['run', 'prompt-name']), 'prompt-name\n');
  assert.equal(ok(['run', 'prompt-name'], 'more'), 'prompt-name\n\nmore\n');
  delete env.SLOPQ_MODEL;
  assert.equal(ok(['run', '--agent', 'writer'], 'piped text'), 'piped text\n');
  fake([fauxAssistantMessage([fauxThinking('hidden'), fauxText('final')])]);
  assert.equal(ok(['run', 'question', '--agent', 'writer']), 'final\n');
  fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: 'failed' })]);
  const failed = cli(['run', 'question']);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /failed/);
  assert.equal(ok(['ls']), '');
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('run selects a local project agent with --agent and rejects unknown agents', (t) => {
  const { env, fake, ok, cli } = home(t);
  fake();
  const project = join(env.HOME, 'project');
  const localAgents = join(project, '.agents', 'agents');
  mkdirSync(localAgents, { recursive: true });
  writeFileSync(join(localAgents, 'local-agent.md'), '---\nmodel: faux/faux-1\n---\nLocal.');
  const extensions = join(env.XDG_CONFIG_HOME, 'slopq/extensions');
  mkdirSync(extensions, { recursive: true });
  writeFileSync(
    join(extensions, 'who.mjs'),
    `export default api => api.on('transformContext', (messages, ctx) => messages.map((m) =>
      m.role === 'user' ? { ...m, content: [{ type: 'text', text: ctx.session.agent + ':' + ctx.session.cwd }] } : m));`,
  );
  assert.equal(
    ok(['run', 'question', '--agent', 'local-agent', '--cwd', project]),
    `local-agent:${project}\n`,
  );
  assert.equal(ok(['run', 'question', '--cwd', project]), `default:${project}\n`);
  const unknown = cli(['run', 'question', '--agent', 'missing']);
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /Unknown agent: missing/);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('new rejects positionals', (t) => {
  const { env, cli, ok } = home(t);
  for (const args of [
    ['new', 'worker'],
    ['new', '--agent', 'worker', 'extra'],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: too many arguments/);
  }
  assert.equal(ok(['ls']), '');
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('CLI help is side-effect free and no command prints usage on stderr', async (t) => {
  const { env, cli, ok } = home(t);
  const commands = [
    'new',
    'ls',
    'agents',
    'skills',
    'instructions',
    'exec',
    'run',
    'send',
    'wait',
    'last',
    'events',
    'attach',
    'interrupt',
    'clear',
    'rm',
  ];
  for (const args of [
    ['--help'],
    ['-h'],
    ['help'],
    ...commands.flatMap((command) => [
      [command, '--help'],
      ['help', command],
    ]),
  ]) {
    const result = cli(args);
    assert.equal(result.status, 0, args.join(' '));
    assert.equal(result.stderr, '', args.join(' '));
    assert.match(result.stdout, /Usage: slopq/, args.join(' '));
    if (args.length === 2) {
      const command = args[0] === 'help' ? args[1] : args[0];
      assert.match(result.stdout, new RegExp(`Usage: slopq ${command}`), args.join(' '));
    }
  }
  const noArgs = cli([]);
  assert.equal(noArgs.status, 1);
  assert.equal(noArgs.stdout, '');
  assert.match(noArgs.stderr, /^Usage: slopq /);
  assert.match(noArgs.stderr, /Commands:/);
  assert.equal(ok(['ls']), '');
  assert.ok(!existsSync(env.XDG_STATE_HOME));
  for (const args of [['--help'], ['run', '--help'], ['exec', '--help']]) {
    const child = spawn(process.execPath, [bin, ...args], {
      env,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    t.after(() => child.kill());
    const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(10000) });
    assert.equal(code, 0, args.join(' '));
  }
});

test('only human-facing terminal output strips control characters', (t) => {
  const { env, fake, ok, cli, path } = home(t);
  function tty(command: string, status = 0, extra: NodeJS.ProcessEnv = {}) {
    const child = spawnSync('script', ['-qec', `exec "$NODE" "$BIN" ${command}`, '/dev/null'], {
      env: { ...env, NODE: process.execPath, BIN: bin, ...extra },
      cwd: env.HOME,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, status, child.stderr || child.stdout);
    return child.stdout;
  }

  const raw = '\x1b[31mhello\x1b[0m\x07\u202e';
  const cwd = join(env.HOME, raw);
  mkdirSync(cwd);
  const id = ok(['new', '--cwd', cwd]).trim();
  assert.equal(ok(['ls']).replace(/\t\d+s\t/, '\t'), `${id}\tdefault\tidle\t${cwd}\t\n`);
  assert.equal(
    tty('ls').replace(/ {2}\d+s {2}/, '  AGE  '),
    `${id}  default  idle  AGE  ${env.HOME}/hello\r\n`,
  );
  assert.equal(tty(`exec ${id} -- pwd`), `${cwd}\r\n`);
  const event = JSON.stringify({ seq: 1, type: 'user', text: raw });
  writeFileSync(path(id, 'events.jsonl'), `${event}\n`);
  assert.equal(tty(`events ${id}`), `${event}\r\n`);
  const history = path(id, 'messages.jsonl');
  writeFileSync(history, `${JSON.stringify(fauxAssistantMessage(raw))}\n`);
  assert.equal(ok(['last', id]), `${raw}\n`);
  assert.equal(tty(`last ${id}`), 'hello\r\n');
  writeFileSync(
    history,
    JSON.stringify(fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: raw })) +
      '\n',
  );
  assert.equal(tty(`wait ${id}`, 1), 'slopq: hello\r\n');

  fake([fauxAssistantMessage(raw)]);
  assert.equal(ok(['run', 'question']), `${raw}\n`);
  assert.equal(tty('run question'), 'hello\r\n');
  fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: raw })]);
  assert.equal(cli(['run', 'question']).stderr, `slopq: ${raw}\n`);
  assert.equal(tty('run question >/dev/null', 1), 'slopq: hello\r\n');
  const bad = tty('"$BAD"', 1, { BAD: raw });
  assert.match(bad, /^error: unknown command 'hello'/);
  assert.ok(!bad.includes('\x1b'));
  assert.ok(!bad.includes('\x07'));
  assert.ok(!bad.includes('\u202e'));
});

test('message_end commits full tool data and replays under a single role baseline', async (t) => {
  const { env, agentDir, ok, messages } = home(t);
  const previous = process.env;
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  const agentFile = join(agentDir, 'tester.md');
  writeFileSync(agentFile, '---\nmodel: faux/faux-1\ntools: [echo]\n---\nOriginal prompt');
  const id = ok(['new', '--agent', 'tester']).trim();
  writeFileSync(agentFile, 'Changed prompt');
  const extensions = join(env.XDG_CONFIG_HOME, 'slopq/extensions');
  mkdirSync(extensions);
  writeFileSync(
    join(extensions, 'echo.mjs'),
    `export default api => api.registerTool({
    name: 'echo', label: 'Echo', description: 'Return text',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async (_, args) => ({ content: [{type: 'text', text: args.text}], details: { done: true } }),
  })`,
  );
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('echo', { text: 'result' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('answer'),
  ]);
  const agent = await createAgent(loadSession(id), undefined);
  await agent.prompt('question');
  const saved = messages(id);
  assert.deepEqual(
    saved.map((m) => m.role),
    ['user', 'assistant', 'toolResult', 'assistant'],
  );
  assert.equal(saved[1].role, 'assistant');
  const call = saved[1].content[0];
  assert.equal(call.type, 'toolCall');
  assert.deepEqual(call.arguments, { text: 'result' });
  assert.equal(saved[2].role, 'toolResult');
  assert.deepEqual(saved[2].details, { done: true });
  const restored = await createAgent(loadSession(id), undefined);
  assert.equal(restored.state.systemPrompt, loadSession(id).systemPrompt);
  assert.ok(restored.state.systemPrompt.startsWith('Original prompt'));
  assert.deepEqual(restored.state.messages, [agent.state.messages[0], ...saved]);
});
