import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';

import { contentText, fauxAssistantMessage, fauxText, fauxThinking } from '@earendil-works/pi-ai';
import { resolvePath, table } from '@slopq/cli';

import {
  bin,
  holdRunnerLock,
  home,
  localHome,
  runChild,
  scriptSync,
  until,
  writeAgent,
} from './support/home.ts';
import { installExtensionPackages } from './support/packages.ts';
import { call, toolHome } from './support/tool-helpers.ts';

test('run sends text, piped input, or both and prints only the final answer, without state', async (t) => {
  const { env, agentDir, fake, ok, fail } = home(t);
  writeFileSync(join(agentDir, 'writer.md'), '---\nmodel: faux/faux-1\n---\nWrite.');
  writeFileSync(join(agentDir, 'prompt-name.md'), '---\nmodel: missing/model\n---\nPrompt name.');
  fake();
  assert.equal(ok(['run', '--model', 'faux/faux-1:minimal', 'argv text']), 'argv text\n');
  assert.equal(ok(['run', '--model', 'faux/faux-1'], 'piped text'), 'piped text\n');
  assert.equal(
    ok(['run', '--model', 'faux/faux-1', 'argv text'], 'piped text'),
    'argv text\n\npiped text\n',
  );
  assert.equal(ok(['run', '--model', 'faux/faux-1', 'argv text'], ' \n\t'), 'argv text\n');
  for (const args of [
    ['run', '--model', 'faux/faux-1'],
    ['run', '--model', 'faux/faux-1', '  '],
  ]) {
    assert.match(fail(args, ' \n'), /Expected prompt text or piped stdin/);
  }
  assert.equal(ok(['run', '--model', 'faux/faux-1', 'prompt-name']), 'prompt-name\n');
  assert.equal(
    ok(['run', '--model', 'faux/faux-1', 'prompt-name'], 'more'),
    'prompt-name\n\nmore\n',
  );
  assert.equal(ok(['run', '--agent', 'writer'], 'piped text'), 'piped text\n');
  fake([fauxAssistantMessage([fauxThinking('hidden'), fauxText('final')])]);
  assert.equal(ok(['run', 'question', '--agent', 'writer']), 'final\n');
  fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: 'failed' })]);
  assert.match(fail(['run', '--model', 'faux/faux-1', 'question']), /failed/);
  assert.equal(ok(['ls']), '');
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('send combines text with piped stdin and queues both', async (t) => {
  const { fake, ok, idle, messages } = home(t);
  fake();
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  ok(['send', id, 'review this'], 'the diff\n');
  await idle(id);
  const user = messages(id).find((message) => message.role === 'user');
  assert.ok(user);
  assert.equal(contentText(user.content), 'review this\n\nthe diff\n');
});

test('PTY send with text queues without waiting for terminal EOF', async (t) => {
  const h = home(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const release = holdRunnerLock(t, h.path(id, 'lock'));
  const child = spawn('script', ['-qec', 'exec "$NODE" "$BIN" send "$ID" hello', '/dev/null'], {
    env: { ...h.env, NODE: process.execPath, BIN: bin, ID: id },
    cwd: h.env.HOME,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  const [code, signal] = await once(child, 'close', { signal: AbortSignal.timeout(10000) });
  assert.equal(signal, null, output);
  assert.equal(code, 0, output);
  assert.deepEqual(h.pending(id), [output.replace(/\r?\n/g, '')]);
  release();
  h.ok(['send', id, 'wake']);
  await h.idle(id);
  const user = h.messages(id).find((message) => message.role === 'user');
  assert.ok(user);
  assert.equal(contentText(user.content), 'hello');
});

test('resolvePath resolves home and relative paths from cwd', (t) => {
  const h = localHome(t);
  const cwd = join(h.env.HOME, 'project');
  mkdirSync(cwd);
  assert.equal(resolvePath(cwd, ''), '');
  assert.equal(resolvePath(cwd, '~'), h.env.HOME);
  assert.equal(resolvePath(cwd, '~/sub'), join(h.env.HOME, 'sub'));
  assert.equal(resolvePath(cwd, 'sub/dir'), join(cwd, 'sub/dir'));
  const absolute = join(h.env.HOME, 'elsewhere');
  assert.equal(resolvePath(cwd, absolute), absolute);
});

test('table renders aligned headers on a TTY, tabs when piped and nothing for no rows', () => {
  const columns = ['Name', 'Value'];
  const rows = [
    ['a', '1'],
    ['long', '2'],
  ];
  const original = process.stdout.isTTY;
  function withTTY<T>(value: boolean, fn: () => T): T {
    Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
    try {
      return fn();
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: original, configurable: true });
    }
  }
  assert.deepEqual(
    withTTY(false, () => table(columns, rows)),
    ['a\t1', 'long\t2'],
  );
  assert.deepEqual(
    withTTY(true, () => table(columns, rows)),
    ['name  value', 'a     1', 'long  2'],
  );
  assert.deepEqual(
    withTTY(false, () => table(columns, [])),
    [],
  );
  assert.deepEqual(
    withTTY(true, () => table(columns, [])),
    [],
  );
});

test('run selects a local project agent with --agent and rejects unknown agents', async (t) => {
  const { env, fake, ok, fail, extension } = home(t);
  fake();
  const project = join(env.HOME, 'project');
  writeAgent(project, 'local-agent', '---\nmodel: faux/faux-1\n---\nLocal.');
  extension(
    'who.mjs',
    `export default api => api.on('beforeModelCall', ({ context }, ctx) => ({ ...context, messages: context.messages.map((m) =>
      m.role === 'user' ? { ...m, content: [{ type: 'text', text: ctx.session.agent + ':' + ctx.session.cwd }] } : m) }));`,
  );
  assert.equal(
    ok(['run', 'question', '--agent', 'local-agent', '--cwd', project, '--model', 'faux/faux-1']),
    `local-agent:${project}\n`,
  );
  assert.equal(
    ok(['run', 'question', '--cwd', project, '--model', 'faux/faux-1']),
    `default:${project}\n`,
  );
  assert.match(
    fail(['run', 'question', '--agent', 'missing', '--model', 'faux/faux-1']),
    /Unknown agent: missing/,
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('new rejects positionals', async (t) => {
  const { env, fail, ok } = home(t);
  for (const args of [
    ['new', 'worker', '--model', 'faux/faux-1'],
    ['new', '--agent', 'worker', 'extra', '--model', 'faux/faux-1'],
  ]) {
    assert.match(fail(args), /^error: too many arguments/);
  }
  assert.equal(ok(['ls']), '');
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('CLI help creates no state and no command prints usage on stderr', async (t) => {
  const { env, fail, ok } = home(t);
  const commands = [
    'new',
    'ls',
    'usage',
    'agents',
    'skills',
    'instructions',
    'prompt',
    'models',
    'providers',
    'run',
    'send',
    'wait',
    'result',
    'logs',
    'attach',
    'cancel',
    'clear',
    'rm',
    'settle',
    'get',
    'set',
    'compact',
    'login',
    'logout',
    'install',
    'uninstall',
  ];
  const helpCommands = ['new', 'send', 'compact'];
  const captured = new Map<string, string>();
  function helpText(args: readonly string[]) {
    const key = args.join(' ');
    let text = captured.get(key);
    if (text === undefined) {
      text = ok(args);
      captured.set(key, text);
    }
    return text;
  }
  for (const args of [
    ['--help'],
    ['-h'],
    ['help'],
    ...commands.map((command) => [command, '--help']),
    ...helpCommands.map((command) => ['help', command]),
  ]) {
    const help = helpText(args);
    for (const name of ['agents', 'skills', 'instructions', 'prompt']) {
      if (args[0] === '--help') assert.match(help, new RegExp(`^\\s+${name}\\b`, 'm'));
      if (args[0] === name) assert.match(help, /--cwd <path>/);
    }
    assert.match(help, /Usage: slopq/, args.join(' '));
    const rootHelp = args.length === 1 && ['--help', '-h', 'help'].includes(args[0]);
    if (!rootHelp) assert.doesNotMatch(help, /\nExamples:\n/, args.join(' '));
    assert.doesNotMatch(help, /SLOPQ_(MODEL|THINKING)/, args.join(' '));
    if (args.length === 2) {
      const command = args[0] === 'help' ? args[1] : args[0];
      assert.match(help, new RegExp(`Usage: slopq ${command}`), args.join(' '));
    }
  }
  for (const command of ['new', 'run']) {
    const help = helpText([command, '--help']);
    assert.match(help, /--model <provider\/model\[:thinking\]>/);
    assert.doesNotMatch(help, /--thinking/);
  }
  for (const command of ['run', 'send']) {
    const help = helpText([command, '--help']);
    assert.match(help, /--image <path>/);
    assert.doesNotMatch(help, /default: \[\]/);
    assert.match(help.replace(/\s+/g, ' '), /Piped stdin is appended to the text/);
  }
  assert.match(
    helpText(['send', '--help']).replace(/\s+/g, ' '),
    /When text is omitted, read typed stdin/,
  );
  const help = helpText(['--help']);
  const extensionsAt = help.indexOf('\n\nExtensions:\n');
  const commandsAt = help.indexOf('\n\nCommands:\n');
  const environmentAt = help.indexOf('\n\nEnvironment:\n');
  const examplesAt = help.indexOf('\n\nExamples:\n');
  assert.ok(extensionsAt > 0 && commandsAt > extensionsAt, help);
  assert.ok(environmentAt > commandsAt && examplesAt > environmentAt, help);
  const builtins = help.slice(0, extensionsAt);
  const extensions = help.slice(extensionsAt, commandsAt);
  const commandsHelp = help.slice(commandsAt, environmentAt);
  const sessionsAt = builtins.indexOf('\nSessions:\n');
  const agentsAt = builtins.indexOf('\nAgents and models:\n');
  const packagesAt = builtins.indexOf('\nPackages:\n');
  assert.ok(sessionsAt >= 0 && agentsAt > sessionsAt && packagesAt > agentsAt, help);
  assert.doesNotMatch(builtins, /^Commands:$/m);
  function names(text: string) {
    return text
      .split('\n')
      .filter((line) => /^  \S/.test(line))
      .map((line) => line.trim().split(/\s+/)[0]);
  }
  assert.deepEqual(names(builtins.slice(sessionsAt + '\nSessions:\n'.length, agentsAt)), [
    'run',
    'new',
    'fork',
    'send',
    'wait',
    'result',
    'ls',
    'search',
    'cancel',
    'clear',
    'rm',
    'settle',
    'get',
    'set',
    'logs',
  ]);
  assert.deepEqual(names(builtins.slice(agentsAt + '\nAgents and models:\n'.length, packagesAt)), [
    'agents',
    'prompt',
    'models',
    'providers',
    'login',
    'logout',
  ]);
  assert.deepEqual(names(builtins.slice(packagesAt + '\nPackages:\n'.length)), [
    'install',
    'uninstall',
  ]);
  assert.deepEqual(names(extensions), [
    'compact',
    'gui',
    'instructions',
    'plans',
    'skills',
    'attach',
    'usage',
  ]);
  assert.match(extensions, /^\s+attach \[id\]\s+Attach to a session$/m);
  assert.match(extensions, /^\s+compact <id>\s+Compact session history$/m);
  assert.match(extensions, /^\s+plans \[id\] \[task\]\s+List and read plans$/m);
  assert.match(extensions, /^\s+usage \[options\]\s+Show usage and estimated cost$/m);
  assert.deepEqual(names(commandsHelp), ['help']);
  assert.match(commandsHelp, /^\s+help \[command\]\s+display help for command$/m);
  assert.equal(
    help.slice(examplesAt),
    '\n\nExamples:\n  slopq run "Explain this project"           Ask once\n  git diff | slopq run "Review this change"  Ask about piped input\n  slopq send <id> "Fix the failing tests"    Send work to a session\n  slopq wait <id> && slopq result <id>       Wait and print the answer\n  slopq ls --active                          See active sessions\n  slopq logs "$id" --type message            Print only messages as NDJSON\n  slopq gui                                  Open the GUI on the newest session\n  slopq gui "$id"                            Open the GUI on a session\n  slopq attach "$(slopq new)"                Start a chat\n  slopq attach                               Continue the last chat here\n',
  );
  assert.doesNotMatch(helpText(['run', '--help']), /Examples:|slopq ls --active/);
  const flat = help.replace(/\s+/g, ' ');
  assert.match(flat, /attach \[id\] Attach to a session /);
  assert.match(flat, /run \[options\] \[text\] Print one answer without saving a session /);
  assert.match(flat, /send \[options\] <id> \[text\] Send a prompt to a session /);
  assert.doesNotMatch(help, /piped stdin|typed stdin/);
  const noArgs = fail([]);
  assert.match(noArgs, /^Usage: slopq /);
  assert.match(noArgs, /Sessions:/);
  assert.equal(ok(['ls']), '');
  assert.ok(!existsSync(env.XDG_STATE_HOME));
  for (const args of [['--help'], ['run', '--help']]) {
    const child = spawn(process.execPath, [bin, ...args], {
      env,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    t.after(() => child.kill());
    const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(10000) });
    assert.equal(code, 0, args.join(' '));
  }
});

test('--help and runner imports do not load pi-tui', async (t) => {
  const { env, ok, preload } = home(t);
  preload(`import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({ load(url, context, nextLoad) { if (url.includes('@earendil-works/pi-tui')) loaded.push(url); return nextLoad(url, context); } });
    process.on('exit', () => { if (loaded.length) { console.error('loaded pi-tui: ' + loaded.length); process.exitCode = 1; } });`);
  ok(['--help']);
  await runChild(
    env,
    `await import(${JSON.stringify(new URL('../packages/cli/src/runner.ts', import.meta.url).href)});
     const { getRuntime } = await import(${JSON.stringify(new URL('../packages/cli/src/extensions.ts', import.meta.url).href)});
     await getRuntime();`,
  );
});

test('only human-facing terminal output strips control characters', async (t) => {
  const { env, fake, ok, cli, path, markUsed } = home(t);
  function tty(command: string, status = 0, extra: NodeJS.ProcessEnv = {}) {
    const child = scriptSync(
      `exec "$NODE" "$BIN" ${command}`,
      { ...env, NODE: process.execPath, BIN: bin, ...extra },
      env.HOME,
    );
    if (child.error) throw child.error;
    assert.equal(child.status, status, child.stderr || child.stdout);
    return child.stdout;
  }

  const raw = '\x1b[31mhello\x1b[0m\x07\u202e';
  const cwd = join(env.HOME, raw);
  mkdirSync(cwd);
  const id = ok(['new', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
  markUsed(id);
  assert.equal(ok(['ls']).replace(/\t\d+s\t/, '\t'), `${id}\tdefault\tidle\t${cwd}\t\n`);
  assert.match(
    tty('ls').replace(/ {2}\d+s {2}/, '  AGE  '),
    new RegExp(`^id +agent +state +age +cwd +title\r\n${id} +default +idle +AGE +~/hello\r\n$`),
  );
  const event = { seq: 1, type: 'user', text: raw };
  writeFileSync(path(id, 'events.jsonl'), `${JSON.stringify(event)}\n`);
  assert.equal(
    tty(`logs ${id} --type event`),
    `${JSON.stringify({ type: 'event', event }).replace('\u202e', '')}\r\n`,
  );
  const history = path(id, 'messages.jsonl');
  const message = fauxAssistantMessage(raw);
  writeFileSync(history, `${JSON.stringify(message)}\n`);
  assert.equal(
    tty(`logs ${id} --json --type message`),
    `${JSON.stringify({ type: 'message', message }).replace('\u202e', '')}\r\n`,
  );
  assert.equal(ok(['result', id]), `${raw}\n`);
  assert.equal(tty(`result ${id}`), 'hello\r\n');
  writeFileSync(
    history,
    JSON.stringify(fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: raw })) +
      '\n',
  );
  assert.equal(tty(`wait ${id}`, 1), 'slopq: hello\r\n');

  fake([fauxAssistantMessage(raw)]);
  assert.equal(ok(['run', '--model', 'faux/faux-1', 'question']), `${raw}\n`);
  assert.equal(tty('run question --model faux/faux-1'), 'hello\r\n');
  fake([fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: raw })]);
  assert.equal(cli(['run', '--model', 'faux/faux-1', 'question']).stderr, `slopq: ${raw}\n`);
  assert.equal(tty('run question --model faux/faux-1 >/dev/null', 1), 'slopq: hello\r\n');
  const bad = tty('"$BAD"', 1, { BAD: raw });
  assert.match(bad, /^error: unknown command 'hello'/);
  assert.ok(!bad.includes('\x1b'));
  assert.ok(!bad.includes('\x07'));
  assert.ok(!bad.includes('\u202e'));
});

function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`run terminates on ${signal} during extension registration`, async (t) => {
    const { env, fake, extension } = home(t);
    fake();
    extension(
      'slow.mjs',
      `export default async () => {
      console.log('registering');
      await new Promise(resolve => process.stdin.once('data', resolve));
    }`,
    );
    const cli = spawn(
      process.execPath,
      [bin, 'run', 'hello', '--agent', 'worker', '--model', 'faux/faux-1'],
      {
        cwd: env.HOME,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
    );
    const closed = once(cli, 'close');
    const stdout = text(cli.stdout);
    cli.stdout.once('data', () => cli.kill(signal));
    await closed;
    assert.equal(await stdout, 'registering\n');
    assert.equal(cli.signalCode, signal);
  });

  test(`run worker cancels the detached bash group on ${signal}`, async (t) => {
    const { env } = toolHome(t);
    const command = `trap '' INT TERM; sleep 20 & echo "$$ $!" > pids; wait`;
    const prompt = call('bash', { command });
    const cli = spawn(
      process.execPath,
      [bin, 'run', prompt, '--agent', 'worker', '--model', 'faux/faux-1'],
      {
        cwd: env.HOME,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
        killSignal: 'SIGKILL',
      },
    );
    const closed = once(cli, 'close');
    const stdout = text(cli.stdout);
    const stderr = text(cli.stderr);
    const file = join(env.HOME, 'pids');
    await until(() => {
      assert.ok(
        cli.exitCode === null && cli.signalCode === null,
        'worker exited before bash started',
      );
      return existsSync(file) && readFileSync(file, 'utf8').includes('\n');
    });
    const [shell, child] = readFileSync(file, 'utf8').trim().split(' ').map(Number);
    try {
      cli.kill(signal);
      await closed;
      assert.ok(!existsSync(`/proc/${shell}`), 'bash survived the worker');
      await until(() => !existsSync(`/proc/${child}`), 1000);
      assert.equal(cli.signalCode, null);
      assert.ok(cli.exitCode !== null && cli.exitCode !== 0);
      assert.equal(await stdout, '');
      assert.match(await stderr, new RegExp(signal));
    } finally {
      killGroup(shell);
    }
  });
}

test('compact CLI prints results and preserves state when a summary fails', async (t) => {
  const h = home(t, { packages: false });
  const { env, agentDir, ok, fail, path, fake, settings } = h;
  installExtensionPackages(env, ['compaction']);
  writeFileSync(join(agentDir, 'sample.md'), '---\ntools: []\n---\nSample prompt.');
  settings({ retry: { maxRetries: 0 } });
  const id = ok(['new', '--agent', 'sample', '--model', 'faux/faux-1']).trim();
  const history = [
    { role: 'user', content: [{ type: 'text', text: 'old goal' }], timestamp: 1 },
    fauxAssistantMessage('old answer', { timestamp: 2 }),
    { role: 'user', content: [{ type: 'text', text: 'latest question' }], timestamp: 3 },
    fauxAssistantMessage('latest answer', { timestamp: 4 }),
  ];
  writeFileSync(
    path(id, 'messages.jsonl'),
    history.map((message) => `${JSON.stringify(message)}\n`).join(''),
  );
  fake([fauxAssistantMessage('cli summary')]);
  assert.equal(ok(['compact', id]), `Compacted ${id}: ~19 to ~29 tokens\n`);
  const cachePath = path(id, 'extension-data/compaction.json');
  assert.equal(JSON.parse(readFileSync(cachePath, 'utf8')).summary, 'cli summary');
  assert.equal(ok(['compact', id]), `Nothing to compact in ${id}\n`);

  appendFileSync(
    path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'new goal' }], timestamp: 3 })}\n`,
  );
  appendFileSync(
    path(id, 'messages.jsonl'),
    `${JSON.stringify(fauxAssistantMessage('new answer', { timestamp: 4 }))}\n`,
  );
  const paths = [
    'messages.jsonl',
    'extension-data/compaction.json',
    'events.jsonl',
    'status.json',
  ].map((name) => path(id, name));
  const before = paths.map((file) => readFileSync(file));
  fake([fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'cli summary broken' })]);
  assert.match(fail(['compact', id]), /cli summary broken/);
  assert.deepEqual(
    paths.map((file) => readFileSync(file)),
    before,
  );
  assert.equal(h.json(id, 'status').state, 'idle');
  assert.equal(h.unlocked(id), true);
});

test('compact CLI cancels on SIGINT and hands off a queued message', async (t) => {
  const h = home(t);
  const { env, ok, path, settings } = h;
  settings({ retry: { maxRetries: 0 } });
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(
    path(id, 'messages.jsonl'),
    [
      { role: 'user', content: [{ type: 'text', text: 'old goal' }], timestamp: 1 },
      fauxAssistantMessage('old answer', { timestamp: 2 }),
      { role: 'user', content: [{ type: 'text', text: 'latest question' }], timestamp: 3 },
      fauxAssistantMessage('latest answer', { timestamp: 4 }),
    ]
      .map((message) => `${JSON.stringify(message)}\n`)
      .join(''),
  );
  h.fake();
  const started = join(env.HOME, 'summary-started');
  env.SUMMARY_STARTED = started;
  h.preload(`import { writeFileSync } from 'node:fs';
    import { faux } from ${JSON.stringify(new URL('./support/faux.ts', import.meta.url).href)};
    import { fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve('@earendil-works/pi-ai'))};
    faux.setResponses([(_context, options) => {
      if (options?.toolChoice !== 'none') {
        return fauxAssistantMessage('answer');
      }
      writeFileSync(process.env.SUMMARY_STARTED, '');
      return new Promise((resolve, reject) => {
        const keepAlive = setInterval(() => {}, 1000);
        const cancel = () => {
          clearInterval(keepAlive);
          reject(options.signal.reason);
        };
        if (options.signal.aborted) cancel();
        else options.signal.addEventListener('abort', cancel, { once: true });
      });
    }]);`);
  const paths = ['messages.jsonl', 'events.jsonl', 'status.json'].map((name) => path(id, name));
  const before = paths.map((file) => readFileSync(file));
  const child = spawn(process.execPath, [bin, 'compact', id], {
    cwd: env.HOME,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  const closed = once(child, 'close', { signal: AbortSignal.timeout(10000) });
  const stderr = text(child.stderr);
  await until(() => existsSync(started));
  const request = ok(['send', id, 'after cancel']).trim();
  assert.ok(request);
  assert.deepEqual(h.pending(id), [request]);
  child.kill('SIGINT');
  const [code, signal] = await closed;
  const error = await stderr;
  assert.equal(code, 1, `${signal}: ${error}`);
  assert.equal(signal, null, error);
  assert.match(error, /Interrupted by SIGINT/);
  await h.idle(id);
  const messages = readFileSync(path(id, 'messages.jsonl'));
  assert.ok(messages.subarray(0, before[0].length).equals(before[0]));
  assert.ok(
    h
      .messages(id)
      .some(
        (message) => message.role === 'user' && contentText(message.content) === 'after cancel',
      ),
  );
  const events = readFileSync(path(id, 'events.jsonl'));
  assert.ok(events.subarray(0, before[1].length).equals(before[1]));
  assert.equal(
    h.events(id).some((event) => event.type === 'error'),
    false,
  );
  assert.equal(existsSync(path(id, 'extension-data/compaction.json')), false);
  assert.deepEqual(h.json(id, 'status'), JSON.parse(before[2].toString()));
  assert.equal(h.unlocked(id), true);
});
