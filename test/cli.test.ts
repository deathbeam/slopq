import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxText, fauxThinking } from '@earendil-works/pi-ai';
import { slopq } from 'slopq';
import { sessionConfig } from '../src/session.ts';
import { bin, home, scriptSync, withEnv } from './home.ts';

test('CLI and API reject missing models even with old selection env vars and write no state', async (t) => {
  const { env, cli } = home(t);
  withEnv(t, env);
  env.SLOPQ_MODEL = 'faux/faux-1';
  env.SLOPQ_THINKING = 'high';
  const guidance = /Select a model with --model provider\/model or configure the agent/;
  for (const args of [['new'], ['run', 'hello']]) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, guidance);
  }
  assert.throws(() => slopq.new(), guidance);
  assert.throws(() => sessionConfig(), guidance);
  await assert.rejects(slopq.run('hello'), guidance);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('invalid model and thinking settings fail before creating state', (t) => {
  const { env, agentDir, cli } = home(t);
  writeFileSync(join(agentDir, 'bad.md'), '---\nmodel: faux/faux-1\nthinking: false\n---\nTest');
  writeFileSync(join(agentDir, 'bad-model.md'), '---\nmodel: missing-provider\n---\nTest');
  for (const [args, message] of [
    [['new', '--agent', 'bad', '--model', 'faux/faux-1'], /Expected thinking level/],
    [['new', '--agent', 'bad-model'], /Expected model as provider\/model/],
    [['new', '--thinking', 'none', '--model', 'faux/faux-1'], /Expected thinking level/],
    [['new', '--model', 'missing-provider'], /Expected model as provider\/model/],
    [['run', '--thinking', 'huge', '--model', 'faux/faux-1', 'text'], /Expected thinking level/],
  ] as const) {
    const result = cli([...args]);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
  // @ts-expect-error Exercise malformed JS model options.
  assert.throws(() => sessionConfig({ model: 1 }), /Expected model as provider\/model/);
  assert.throws(
    () =>
      // @ts-expect-error Exercise malformed JS thinking options.
      sessionConfig({ model: 'faux/faux-1', thinking: 'none' }),
    /Expected thinking level/,
  );
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('run rejects invalid thinking without waiting for open stdin', async (t) => {
  const { env } = home(t);
  const child = spawn(
    process.execPath,
    [bin, 'run', '--thinking', 'huge', '--model', 'faux/faux-1', 'text'],
    { env },
  );
  t.after(() => child.kill());
  const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(10000) });
  assert.equal(code, 1);
});

test('invalid paths, agents, models and unknown sessions fail without creating sessions', (t) => {
  const { cli, ok, agentDir } = home(t);
  writeFileSync(join(agentDir, 'bad.md'), '---\ntools: bash\n---\nTest');
  for (const args of [
    ['new', '--agent', '../bad', '--model', 'faux/faux-1'],
    ['new', '--agent', 'bad', '--model', 'faux/faux-1'],
    ['new', '--agent', 'missing', '--model', 'faux/faux-1'],
    ['new', '--cwd', 'missing', '--model', 'faux/faux-1'],
    ['new', '--dir', join(agentDir, 'bad.md'), '--model', 'faux/faux-1'],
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
  const id = ok(['new', '--cwd', cwd, '--model', 'faux/faux-1']).trim();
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
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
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
  assert.equal(
    ok(['run', '--model', 'faux/faux-1', '--thinking', 'minimal', 'argv text']),
    'argv text\n',
  );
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
    const result = cli(args, ' \n');
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Expected prompt text or piped stdin/);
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
  const failed = cli(['run', '--model', 'faux/faux-1', 'question']);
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
    ok(['run', 'question', '--agent', 'local-agent', '--cwd', project, '--model', 'faux/faux-1']),
    `local-agent:${project}\n`,
  );
  assert.equal(
    ok(['run', 'question', '--cwd', project, '--model', 'faux/faux-1']),
    `default:${project}\n`,
  );
  const unknown = cli(['run', 'question', '--agent', 'missing', '--model', 'faux/faux-1']);
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /Unknown agent: missing/);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test('new rejects positionals', (t) => {
  const { env, cli, ok } = home(t);
  for (const args of [
    ['new', 'worker', '--model', 'faux/faux-1'],
    ['new', '--agent', 'worker', 'extra', '--model', 'faux/faux-1'],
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
    assert.doesNotMatch(result.stdout, /SLOPQ_(MODEL|THINKING)/, args.join(' '));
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
