import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { Models } from '@earendil-works/pi-ai';
import {
  createCommands,
  resolvePath,
  suggestFolders,
  withCompletion,
  type CommandContext,
  type Completion,
  type CompletionItem,
  type RegisteredCommand,
} from '@slopq/cli';
import { Argument, Command, Option } from 'commander';

import type { Slopq } from '../packages/cli/src/api.ts';
import { createCompleter, tokenize } from '../packages/cli/src/commands.ts';
import type { Session, SessionSummary } from '../packages/cli/src/session.ts';

function nextTurn() {
  return new Promise<void>((resolve) => setImmediate(() => resolve()));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function option(name: string, description: string, completion?: Completion) {
  const value = new Option(name, description);
  return completion ? withCompletion(value, completion) : value;
}

function summary(cwd: string, activity: number, parentId?: string): SessionSummary {
  return {
    id: `session-${cwd}-${activity}`,
    ...(parentId === undefined ? {} : { parentId }),
    agent: 'default',
    model: 'm',
    cwd,
    activity,
    state: 'idle',
    prompt: 'prompt',
    active: false,
  };
}

function fixture(
  cwd: string,
  options: {
    sessionId?: string;
    parentId?: string;
    sessions?: SessionSummary[];
    agents?: { id: string; description?: string }[];
    providers?: { id: string; name?: string }[];
    models?: { provider: string; id: string; name: string }[];
  } = {},
) {
  const sessionId = options.sessionId ?? 'child-session';
  const session: Session = {
    id: sessionId,
    agent: 'default',
    model: 'faux/faux-1',
    tools: [],
    systemPrompt: '',
    cwd,
    ...(options.parentId === undefined ? {} : { parentId: options.parentId }),
  };
  const slopq = {
    ls: async function* () {
      yield* options.sessions ?? [];
    },
    agents: async () =>
      (options.agents ?? []).map((agent) => ({
        id: agent.id,
        description: agent.description,
        tools: [],
        path: '',
      })),
  } as unknown as Slopq;
  const context: CommandContext = {
    slopq,
    cwd,
    signal: undefined,
    session,
    commands: [],
    print() {},
    open() {},
    async login() {
      throw new Error('login is not used by completion');
    },
  };
  const registry = {
    refresh: async () => {},
    getAvailable: async () => options.models ?? [],
    getProviders: () => options.providers ?? [],
  } as unknown as Models;
  return { context, registry };
}

function menu(): Command {
  const parser = new Command('slopq');
  const demo = new Command('demo')
    .description('Demo command')
    .addOption(option('--mode <mode>', 'run mode').choices(['fast', 'slow']))
    .addOption(option('--title <title>', 'title'));
  const pick = new Command('pick')
    .description('Pick with options')
    .addOption(option('--model <provider/model>', 'model', 'model'))
    .addOption(option('--agent <name>', 'agent', 'agent'))
    .addOption(option('--cwd <path>', 'folder', 'directory'))
    .addOption(option('--provider <name>', 'provider', 'provider'))
    .addOption(option('--target <session>', 'target session', 'related-session'))
    .addArgument(
      withCompletion(new Argument('<first>', 'first'), () => [
        { value: 'alpha', description: 'Alpha value' },
        { value: 'beta', description: 'Beta value' },
      ]),
    )
    .addArgument(
      withCompletion(new Argument('[second]', 'second'), async ([first]) => {
        await Promise.resolve();
        return first === 'alpha'
          ? [{ value: 'one', description: 'Alpha one' }]
          : [{ value: 'two', description: 'Beta two' }];
      }),
    );
  const numbered = new Command('numbered').addArgument(
    withCompletion(new Argument('[target]', 'session'), 'related-session').default(
      'parent',
      'default session',
    ),
  );
  const many = new Command('many').addArgument(
    withCompletion(new Argument('[target...]', 'sessions'), 'related-session').default(
      ['parent'],
      'default session',
    ),
  );
  const dirty = new Command('dirty').addArgument(
    withCompletion(
      new Argument('[value]', 'value'),
      () =>
        [
          { value: 42, description: 'Numeric value' },
          { value: 'good', description: { bad: true } },
          { value: 'clean', description: 'Has \x1b]0;pwn\x07 control' },
          { value: 'esc\x1b]0;pwn\x07value' },
        ] as unknown as CompletionItem[],
    ),
  );
  const boom = new Command('boom').addArgument(
    withCompletion(new Argument('[value]', 'value'), () => {
      throw new Error('boom');
    }),
  );
  const ext = new Command('ext')
    .description('Extension')
    .addOption(option('--visible <value>', 'visible option'))
    .addOption(new Option('--hidden', 'hidden option').hideHelp());
  ext.addCommand(
    new Command('child')
      .description('Child command')
      .addOption(option('--child-option <value>', 'child option')),
  );
  parser
    .addCommand(demo)
    .addCommand(pick)
    .addCommand(numbered)
    .addCommand(many)
    .addCommand(dirty)
    .addCommand(boom)
    .addCommand(ext);
  return parser;
}

test('tokenize splits words and quotes', () => {
  const cases = [
    {
      input: 'one "two three"',
      values: ['one', 'two three'],
      raw: ['one', '"two three"'],
      open: false,
      inWord: true,
    },
    {
      input: 'plain  words',
      values: ['plain', 'words'],
      raw: ['plain', 'words'],
      open: false,
      inWord: true,
    },
    {
      input: '"double quoted" \'single quoted\'',
      values: ['double quoted', 'single quoted'],
      raw: ['"double quoted"', "'single quoted'"],
      open: false,
      inWord: true,
    },
    {
      input: `"it's" 'say "hi"'`,
      values: ["it's", 'say "hi"'],
      raw: [`"it's"`, `'say "hi"'`],
      open: false,
      inWord: true,
    },
    {
      input: 'pre"mid dle"post "" $HOME',
      values: ['premid dlepost', '', '$HOME'],
      raw: ['pre"mid dle"post', '""', '$HOME'],
      open: false,
      inWord: true,
    },
    { input: '"open', values: ['open'], raw: ['"open'], open: true, inWord: true },
    { input: "'open", values: ['open'], raw: ["'open"], open: true, inWord: true },
    {
      input: 'my\\ dir',
      values: ['my\\', 'dir'],
      raw: ['my\\', 'dir'],
      open: false,
      inWord: true,
    },
    { input: 'foo ', values: ['foo'], raw: ['foo'], open: false, inWord: false },
  ];
  for (const { input, values, raw, open, inWord } of cases) {
    assert.deepEqual(
      tokenize(input),
      { words: values.map((value, index) => ({ value, raw: raw[index] })), open, inWord },
      input,
    );
  }
});

test('shared completion suggests option names, choices, subcommands and fallbacks', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-completion-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { context, registry } = fixture(cwd);
  const { complete } = createCompleter(context, registry);
  const commands = menu().commands;
  function completeText(text: string) {
    return complete(text, commands);
  }

  const options = await completeText('/demo --');
  assert.ok(options && options !== 'fallback');
  const optionValues = options.items.map((item) => item.value);
  assert.ok(optionValues.includes('--mode'));
  assert.ok(optionValues.includes('--title'));
  assert.ok(optionValues.includes('--help'));
  const shortOptions = await completeText('/demo -');
  assert.ok(shortOptions && shortOptions !== 'fallback');
  assert.ok(shortOptions.items.some((item) => item.value === '-h'));

  assert.deepEqual(await completeText('/demo --m'), {
    items: [{ value: '--mode', label: '--mode', description: 'run mode' }],
    prefix: '--m',
  });
  assert.deepEqual(await completeText('/demo --mode '), {
    items: [
      { value: 'fast', label: 'fast' },
      { value: 'slow', label: 'slow' },
    ],
    prefix: '',
  });
  assert.deepEqual(await completeText('/demo --mode f'), {
    items: [{ value: 'fast', label: 'fast' }],
    prefix: 'f',
  });
  assert.deepEqual(await completeText('/demo --mode "f'), {
    items: [{ value: 'fast', label: 'fast' }],
    prefix: '"f',
  });
  assert.equal(await completeText('/demo --mode fast'), null);
  assert.equal(await completeText('/demo --title x'), null);

  const subcommands = await completeText('/ext ');
  assert.ok(subcommands && subcommands !== 'fallback');
  assert.deepEqual(
    subcommands.items.map((item) => item.value),
    ['child', 'help'],
  );
  const extOptions = await completeText('/ext --');
  assert.ok(extOptions && extOptions !== 'fallback');
  assert.ok(extOptions.items.some((item) => item.value === '--visible'));
  assert.ok(!extOptions.items.some((item) => item.value === '--hidden'));
  assert.deepEqual(await completeText('/ext child --c'), {
    items: [{ value: '--child-option', label: '--child-option', description: 'child option' }],
    prefix: '--c',
  });
  assert.deepEqual(await completeText('/ext child '), 'fallback');
  assert.equal(await completeText('/ext -- child --'), 'fallback');

  assert.equal(await completeText('/unknown '), 'fallback');
  assert.equal(await completeText('/demo'), 'fallback');
  assert.equal(await completeText('plain text'), 'fallback');
  assert.equal(await completeText('//demo '), null);
});

test('shared completion uses session, agent, directory and provider sources', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-completion-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'alpha'));
  mkdirSync(join(cwd, 'Beta'));
  mkdirSync(join(cwd, 'dir with space'));
  const summaries: SessionSummary[] = [
    {
      id: 'parent',
      agent: 'default',
      model: 'm',
      cwd: '/recent/folder',
      activity: 1,
      state: 'idle',
      prompt: 'parent prompt',
      active: false,
    },
    {
      id: 'child-session',
      parentId: 'parent',
      agent: 'default',
      model: 'm',
      cwd: '/recent/folder',
      activity: 2,
      state: 'idle',
      prompt: 'child prompt',
      title: 'child title',
      active: false,
    },
    {
      id: 'other',
      agent: 'default',
      model: 'm',
      cwd: '/recent/folder',
      activity: 3,
      state: 'idle',
      prompt: 'other prompt',
      title: 'other title',
      active: false,
    },
  ];
  const { context, registry } = fixture(cwd, {
    parentId: 'parent',
    sessionId: 'child-session',
    sessions: summaries,
    agents: [{ id: 'helper', description: 'Helper agent' }],
    providers: [{ id: 'faux', name: 'Faux provider' }],
  });
  const { complete } = createCompleter(context, registry);
  const commands = menu().commands;
  function completeText(text: string) {
    return complete(text, commands);
  }

  assert.deepEqual(await completeText('/pick --target '), {
    items: [
      { value: 'parent', label: 'parent', description: 'parent prompt' },
      { value: 'child-session', label: 'child-session', description: 'child title' },
    ],
    prefix: '',
  });
  for (const command of ['numbered', 'many']) {
    assert.deepEqual(await completeText(`/${command} `), {
      items: [
        { value: 'parent', label: 'parent', description: 'parent prompt' },
        { value: 'child-session', label: 'child-session', description: 'child title' },
      ],
      prefix: '',
    });
  }
  assert.deepEqual(await completeText('/pick --agent '), {
    items: [{ value: 'helper', label: 'helper', description: 'Helper agent' }],
    prefix: '',
  });
  assert.deepEqual(await completeText('/pick --provider '), {
    items: [{ value: 'faux', label: 'faux', description: 'Faux provider' }],
    prefix: '',
  });

  assert.deepEqual(await completeText('/pick --cwd al'), {
    items: [{ value: 'alpha/', label: 'alpha/' }],
    prefix: 'al',
  });
  const dirs = await completeText('/pick --cwd ');
  assert.ok(dirs && dirs !== 'fallback');
  assert.deepEqual(
    dirs.items.map((item) => item.label),
    ['/recent/folder', 'alpha/', 'Beta/', 'dir with space/'],
  );
  assert.deepEqual(await completeText('/pick --cwd "dir'), {
    items: [{ value: '"dir with space/"', label: 'dir with space/' }],
    prefix: '"dir',
  });
  assert.equal(await completeText('/pick --cwd alpha'), null);
});

test('shared completion replaces the whole quoted directory word when typing continues after it', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-completion-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'my dir', 'sub'), { recursive: true });
  const { context, registry } = fixture(cwd);
  const { complete } = createCompleter(context, registry);

  assert.deepEqual(await complete('/pick --cwd "my dir/"s', menu().commands), {
    items: [{ value: '"my dir/sub/"', label: 'sub/' }],
    prefix: '"my dir/"s',
  });
});

test('shared completion matches models with fuzzy filtering and caches until reset', async () => {
  let refreshes = 0;
  let available = 0;
  const { context } = fixture('/tmp');
  const registry = {
    refresh: async () => {
      refreshes++;
      return undefined;
    },
    getAvailable: async () => {
      available++;
      return [
        { provider: 'anthropic', id: 'claude-opus-4', name: 'Claude Opus 4' },
        { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
      ];
    },
    getProviders: () => [],
  } as unknown as Models;
  const { complete, resetCache } = createCompleter(context, registry);
  const commands = menu().commands;

  assert.deepEqual(await complete('/pick --model claude-opus', commands), {
    items: [
      {
        value: 'anthropic/claude-opus-4',
        label: 'anthropic/claude-opus-4',
        description: 'Claude Opus 4',
      },
    ],
    prefix: 'claude-opus',
  });
  assert.deepEqual(await complete('/pick --model claude-sonnet', commands), {
    items: [
      {
        value: 'anthropic/claude-sonnet-4',
        label: 'anthropic/claude-sonnet-4',
        description: 'Claude Sonnet 4',
      },
    ],
    prefix: 'claude-sonnet',
  });
  assert.equal(refreshes, 1);
  assert.equal(available, 1);
  assert.equal(await complete('/pick --model anthropic/claude-opus-4:high', commands), null);
  resetCache();
  await complete('/pick --model claude-opus', commands);
  assert.equal(refreshes, 2);
  assert.equal(available, 2);
});

test('shared completion caches custom functions, handles errors and sanitizes items', async () => {
  let firstCalls = 0;
  let secondCalls = 0;
  const parser = new Command('slopq');
  parser.addCommand(
    new Command('called')
      .addArgument(
        withCompletion(new Argument('<first>', 'first'), () => {
          firstCalls++;
          return [{ value: 'alpha', description: 'Alpha value' }];
        }),
      )
      .addArgument(
        withCompletion(new Argument('[second]', 'second'), async ([first]) => {
          secondCalls++;
          await Promise.resolve();
          return [{ value: `${first}-two`, description: 'Second value' }];
        }),
      ),
  );
  const { context, registry } = fixture('/tmp');
  const { complete, resetCache } = createCompleter(context, registry);
  const commands = [...menu().commands, ...parser.commands];

  assert.deepEqual(await complete('/called ', commands), {
    items: [{ value: 'alpha', label: 'alpha', description: 'Alpha value' }],
    prefix: '',
  });
  assert.deepEqual(await complete('/called ', commands), {
    items: [{ value: 'alpha', label: 'alpha', description: 'Alpha value' }],
    prefix: '',
  });
  assert.deepEqual(await complete('/called alpha ', commands), {
    items: [{ value: 'alpha-two', label: 'alpha-two', description: 'Second value' }],
    prefix: '',
  });
  assert.deepEqual(await complete('/called alpha ', commands), {
    items: [{ value: 'alpha-two', label: 'alpha-two', description: 'Second value' }],
    prefix: '',
  });
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 1);
  resetCache();
  await complete('/called ', commands);
  await complete('/called alpha ', commands);
  assert.equal(firstCalls, 2);
  assert.equal(secondCalls, 2);

  const dirty = await complete('/dirty ', commands);
  assert.ok(dirty && dirty !== 'fallback');
  assert.deepEqual(
    dirty.items.map((item) => item.value),
    ['good', 'clean', 'escvalue'],
  );
  assert.ok(!dirty.items.some((item) => item.description?.includes('pwn')));
  assert.ok(!dirty.items.some((item) => item.description === '[object Object]'));
  assert.equal(await complete('/boom ', commands), null);
});

test('createCommands lists, completes and runs a UI slash command set', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-commands-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { context, registry } = fixture(cwd);
  const commands = createCommands(context, registry, { helpWidth: () => 80 });
  assert.deepEqual(
    commands.list.map((command) => command.name),
    ['attach', 'help'],
  );
  assert.match(commands.list[1]!.usage, /^\/help \[command\]$/);
  assert.equal(await commands.complete('plain text'), 'fallback');
  const completions = await commands.complete('/help ');
  assert.ok(completions && completions !== 'fallback');
  assert.deepEqual(
    completions.items.map((item) => item.value),
    ['attach', 'help'],
  );
  assert.equal(commands.run('plain text'), undefined);
  const help = await commands.run('/help');
  assert.match(help?.output ?? '', /\/attach <id>/);
  assert.equal(help?.error, undefined);
  assert.deepEqual(await commands.run('/help missing'), {
    output: '',
    error: "Unknown command 'missing'",
  });
  assert.equal(commands.run('/missing'), undefined);
});

test('createCommands expires completion cache and run drops it when a command settles', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const root = {
    id: 'root',
    agent: 'default',
    model: 'm',
    cwd: '/tmp',
    activity: 1,
    state: 'idle' as const,
    prompt: 'root',
    active: false,
  };
  const worker = {
    ...root,
    id: 'worker',
    parentId: 'root',
    activity: 2,
    prompt: 'worker',
  };
  const sessions: SessionSummary[] = [root];
  let lsCalls = 0;
  let pickCalls = 0;
  const { context, registry } = fixture('/tmp', { sessionId: 'root' });
  const pick: RegisteredCommand = {
    name: 'pick',
    source: '',
    registrar(command) {
      command.addArgument(
        withCompletion(command.createArgument('[value]', 'value'), () => {
          pickCalls++;
          return [{ value: 'alpha', description: 'Alpha value' }];
        }),
      );
    },
  };
  const create: RegisteredCommand = {
    name: 'new',
    source: '',
    registrar(command) {
      command.action(() => {
        sessions.push(worker);
      });
    },
  };
  const slopq = {
    ...context.slopq,
    ls: async function* () {
      lsCalls++;
      yield* sessions;
    },
  } as Slopq;
  const commands = createCommands({ ...context, slopq, commands: [pick, create] }, registry, {
    helpWidth: () => 100,
  });

  const firstPick = await commands.complete('/pick ');
  assert.ok(firstPick && firstPick !== 'fallback');
  assert.deepEqual(
    firstPick.items.map((item) => item.value),
    ['alpha'],
  );
  await commands.complete('/pick ');
  assert.equal(pickCalls, 1);
  t.mock.timers.setTime(2_000);
  await commands.complete('/pick ');
  assert.equal(pickCalls, 1);
  t.mock.timers.setTime(61_000);
  await commands.complete('/pick ');
  assert.equal(pickCalls, 2);

  const before = await commands.complete('/attach ');
  assert.ok(before && before !== 'fallback');
  assert.deepEqual(
    before.items.map((item) => item.value),
    ['root'],
  );
  assert.equal(lsCalls, 1);
  await commands.complete('/attach ');
  assert.equal(lsCalls, 1);
  assert.deepEqual(await commands.run('/new'), { output: '' });
  const after = await commands.complete('/attach ');
  assert.ok(after && after !== 'fallback');
  assert.deepEqual(
    after.items.map((item) => item.value),
    ['root', 'worker'],
  );
  assert.equal(lsCalls, 2);
  t.mock.timers.setTime(62_000);
  await commands.complete('/pick ');
  assert.equal(pickCalls, 3);
  t.mock.timers.setTime(64_500);
  await commands.complete('/attach ');
  assert.equal(lsCalls, 3);
  await commands.complete('/pick ');
  assert.equal(pickCalls, 4);
});

test('failed stale loads do not clear newer completion cache entries', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  function summary(id: string, parentId?: string): SessionSummary {
    return {
      id,
      agent: 'default',
      model: 'm',
      cwd: '/tmp',
      activity: 1,
      state: 'idle',
      prompt: id,
      active: false,
      ...(parentId === undefined ? {} : { parentId }),
    };
  }
  const sessionLoads = [deferred<SessionSummary[]>(), deferred<SessionSummary[]>()];
  let lsCalls = 0;
  const modelLoads = [
    deferred<{ provider: string; id: string; name: string }[]>(),
    deferred<{ provider: string; id: string; name: string }[]>(),
  ];
  let modelCalls = 0;
  const { context } = fixture('/tmp', { sessionId: 'root' });
  const pick: RegisteredCommand = {
    name: 'pick',
    source: '',
    registrar(command) {
      command.addArgument(withCompletion(command.createArgument('[model]', 'model'), 'model'));
    },
  };
  const slopq = {
    ...context.slopq,
    ls: () => {
      lsCalls++;
      const load = sessionLoads[lsCalls - 1]!;
      return (async function* () {
        yield* await load.promise;
      })();
    },
  } as Slopq;
  const registry = {
    refresh: async () => {},
    getAvailable: () => {
      modelCalls++;
      return modelLoads[modelCalls - 1]!.promise;
    },
    getProviders: () => [],
  } as unknown as Models;
  const commands = createCommands({ ...context, slopq, commands: [pick] }, registry, {
    helpWidth: () => 100,
  });

  const staleSession = commands.complete('/attach ');
  assert.equal(lsCalls, 1);
  t.mock.timers.setTime(5_000);
  const freshSession = commands.complete('/attach ');
  assert.equal(lsCalls, 2);
  sessionLoads[1]!.resolve([summary('root'), summary('worker', 'root')]);
  const fresh = await freshSession;
  assert.ok(fresh && fresh !== 'fallback');
  assert.deepEqual(
    fresh.items.map((item) => item.value),
    ['root', 'worker'],
  );
  sessionLoads[0]!.reject(new Error('stale session load'));
  await staleSession;
  const cachedSession = await commands.complete('/attach ');
  assert.ok(cachedSession && cachedSession !== 'fallback');
  assert.deepEqual(
    cachedSession.items.map((item) => item.value),
    ['root', 'worker'],
  );
  assert.equal(lsCalls, 2);

  const staleModel = commands.complete('/pick ');
  await nextTurn();
  assert.equal(modelCalls, 1);
  t.mock.timers.setTime(10_000);
  const freshModel = commands.complete('/pick ');
  await nextTurn();
  assert.equal(modelCalls, 2);
  modelLoads[1]!.resolve([{ provider: 'faux', id: 'one', name: 'One' }]);
  const freshPick = await freshModel;
  assert.ok(freshPick && freshPick !== 'fallback');
  assert.deepEqual(
    freshPick.items.map((item) => item.value),
    ['faux/one'],
  );
  modelLoads[0]!.reject(new Error('stale model load'));
  assert.equal(await staleModel, null);
  const cachedModel = await commands.complete('/pick ');
  assert.ok(cachedModel && cachedModel !== 'fallback');
  assert.deepEqual(
    cachedModel.items.map((item) => item.value),
    ['faux/one'],
  );
  assert.equal(modelCalls, 2);
});

test('shared folder suggestions return recent folders only and skip workers and duplicates', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-folders-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const name of ['alpha', 'Beta', '.hidden', 'project']) mkdirSync(join(cwd, name));
  const sessions = [
    { cwd: '/home/me/b', activity: 10 },
    { cwd: '/home/me/a', activity: 20 },
    { cwd: '/home/me/b', activity: 30 },
    { cwd: '/other', activity: 5 },
    { cwd: join(cwd, 'project'), activity: 40 },
    { cwd: '/home/me/worker', activity: 99, parentId: 'parent' },
  ];
  function resolveFolder(base: string) {
    return resolvePath(cwd, base);
  }
  assert.deepEqual(await suggestFolders('', () => sessions, resolveFolder), [
    join(cwd, 'project'),
    '/home/me/b',
    '/home/me/a',
    '/other',
  ]);
  assert.deepEqual(
    await suggestFolders('B', () => [{ cwd: '/home/me/b', activity: 30 }], resolveFolder),
    ['/home/me/b'],
  );
  assert.deepEqual(await suggestFolders('OTHER', () => sessions, resolveFolder), ['/other']);
  assert.deepEqual(await suggestFolders('.', () => sessions, resolveFolder), []);
});

test('shared folder suggestions keep the typed path base and skip sessions', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'slopq-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-cwd-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  for (const name of ['git', 'garden', '.secret']) mkdirSync(join(home, name));
  mkdirSync(join(cwd, 'src', 'config'), { recursive: true });
  let sessionReads = 0;
  function sessions(): never {
    sessionReads++;
    throw new Error('sessions should not be read');
  }
  function resolveFolder(base: string) {
    return base.startsWith('$HOME/')
      ? join(home, base.slice(6))
      : base.startsWith('~/')
        ? join(home, base.slice(2))
        : resolvePath(cwd, base);
  }
  assert.deepEqual(await suggestFolders('~/gi', sessions, resolveFolder), ['~/git/']);
  assert.deepEqual(await suggestFolders('~', sessions, resolveFolder), ['~/garden/', '~/git/']);
  assert.deepEqual(await suggestFolders('~/.', sessions, resolveFolder), ['~/.secret/']);
  assert.deepEqual(await suggestFolders('$HOME/gi', sessions, resolveFolder), ['$HOME/git/']);
  assert.deepEqual(await suggestFolders('./src/co', sessions, resolveFolder), ['./src/config/']);
  assert.deepEqual(await suggestFolders('./src', sessions, resolveFolder), ['./src/']);
  assert.equal(sessionReads, 0);
  await assert.rejects(suggestFolders('~/missing/', sessions, resolveFolder));
});

test('shared folder suggestions return recents when the current folder cannot be read', async () => {
  const sessions = [
    { cwd: '/home/me/beta', activity: 2 },
    { cwd: '/home/me/alpha', activity: 1 },
  ];
  function denied(): string {
    throw new Error('EACCES');
  }
  assert.deepEqual(await suggestFolders('', () => sessions, denied), [
    '/home/me/beta',
    '/home/me/alpha',
  ]);
  assert.deepEqual(
    await suggestFolders(
      'BETA',
      () => sessions,
      () => '/does-not-exist',
    ),
    ['/home/me/beta'],
  );
});

test('directory completion offers recent folders, substring matches and quoting', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'folders-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const name of ['alpha', 'Beta', 'project', 'src']) mkdirSync(join(cwd, name));
  const { context, registry } = fixture(cwd, {
    sessions: [
      summary('/home/me/b', 10),
      summary('/home/me/My Work', 30),
      summary('/home/me/git/slopq', 5),
      summary(join(cwd, 'project'), 20),
      summary('/home/me/worker', 99, 'parent'),
      summary('/home/me/b', 40),
    ],
  });
  const { complete } = createCompleter(context, registry);
  const commands = menu().commands;
  assert.deepEqual(await complete('/pick --cwd ', commands), {
    items: [
      { value: '/home/me/b', label: '/home/me/b' },
      { value: '"/home/me/My Work"', label: '/home/me/My Work' },
      { value: join(cwd, 'project'), label: join(cwd, 'project') },
      { value: '/home/me/git/slopq', label: '/home/me/git/slopq' },
      { value: 'alpha/', label: 'alpha/' },
      { value: 'Beta/', label: 'Beta/' },
      { value: 'src/', label: 'src/' },
    ],
    prefix: '',
  });
  assert.deepEqual(await complete('/pick --cwd slop', commands), {
    items: [{ value: '/home/me/git/slopq', label: '/home/me/git/slopq' }],
    prefix: 'slop',
  });
  assert.deepEqual(await complete('/pick --cwd My', commands), {
    items: [{ value: '"/home/me/My Work"', label: '/home/me/My Work' }],
    prefix: 'My',
  });
  assert.deepEqual(await complete(`/pick --cwd ${cwd}/al`, commands), {
    items: [{ value: `${cwd}/alpha/`, label: 'alpha/' }],
    prefix: `${cwd}/al`,
  });
});

test('directory completion skips sessions for path form and exact names', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-completion-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const name of ['src', 'alpha']) mkdirSync(join(cwd, name));
  const { context, registry } = fixture(cwd, {
    sessions: [summary('/home/me/git/src-work', 10)],
  });
  let lsCalls = 0;
  const slopq = {
    ...context.slopq,
    ls: () => {
      lsCalls++;
      throw new Error('sessions should not be read');
    },
  } as Slopq;
  const { complete } = createCompleter({ ...context, slopq }, registry);
  const commands = menu().commands;
  assert.deepEqual(await complete(`/pick --cwd ${cwd}/al`, commands), {
    items: [{ value: `${cwd}/alpha/`, label: 'alpha/' }],
    prefix: `${cwd}/al`,
  });
  assert.equal(await complete('/pick --cwd src', commands), null);
  assert.equal(await complete(`/pick --cwd ${cwd}/missing/child`, commands), null);
  assert.equal(lsCalls, 0);
});

test('directory completion offers local subfolders when sessions cannot be read', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-completion-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'alpha'));
  const { context, registry } = fixture(cwd);
  const slopq = {
    ...context.slopq,
    ls: async function* () {
      yield;
      throw new Error('sessions are unreadable');
    },
  } as Slopq;
  const { complete } = createCompleter({ ...context, slopq }, registry);
  assert.deepEqual(await complete('/pick --cwd ', menu().commands), {
    items: [{ value: 'alpha/', label: 'alpha/' }],
    prefix: '',
  });
});

test('directory completion shares the cached session listing with session completion', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-completion-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'alpha'));
  const root = { ...summary('/home/me/recent', 10), id: 'root' };
  let lsCalls = 0;
  const { context, registry } = fixture(cwd, { sessionId: 'root' });
  const slopq = {
    ...context.slopq,
    ls: async function* () {
      lsCalls++;
      yield root;
    },
  } as Slopq;
  const pick: RegisteredCommand = {
    name: 'pick',
    source: '',
    registrar(command) {
      command.addOption(option('--cwd <path>', 'folder', 'directory')).action(() => {});
    },
  };
  const commands = createCommands({ ...context, slopq, commands: [pick] }, registry, {
    helpWidth: () => 80,
  });
  const dirs = await commands.complete('/pick --cwd ');
  assert.ok(dirs && dirs !== 'fallback');
  assert.deepEqual(
    dirs.items.map((item) => item.value),
    ['/home/me/recent', 'alpha/'],
  );
  assert.equal(lsCalls, 1);
  const sessions = await commands.complete('/attach ');
  assert.ok(sessions && sessions !== 'fallback');
  assert.equal(sessions.items[0]?.value, 'root');
  assert.equal(lsCalls, 1);
});

test('directory completion keeps a recent root folder before local subfolders', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'slopq-completion-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'alpha'));
  const { context, registry } = fixture(cwd, {
    sessions: [summary('/', 10)],
  });
  const { complete } = createCompleter(context, registry);
  assert.deepEqual(await complete('/pick --cwd ', menu().commands), {
    items: [
      { value: '/', label: '/' },
      { value: 'alpha/', label: 'alpha/' },
    ],
    prefix: '',
  });
});
