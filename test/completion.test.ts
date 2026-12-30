import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { Models } from '@earendil-works/pi-ai';
import {
  createCompleter,
  tokenize,
  withCompletion,
  type CommandContext,
  type Completion,
  type CompletionItem,
} from '@slopq/cli';
import { Argument, Command, Option } from 'commander';

import type { Slopq } from '../packages/cli/src/api.ts';
import type { Session, SessionSummary } from '../packages/cli/src/session.ts';

function option(name: string, description: string, completion?: Completion) {
  const value = new Option(name, description);
  return completion ? withCompletion(value, completion) : value;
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
    ls: async () => options.sessions ?? [],
    agents: () =>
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
    .addCommand(dirty)
    .addCommand(boom)
    .addCommand(ext);
  return parser;
}

test('tokenize is exported from the shared module', () => {
  assert.deepEqual(tokenize('one "two three"'), {
    words: [
      { raw: 'one', value: 'one' },
      { raw: '"two three"', value: 'two three' },
    ],
    open: false,
    inWord: true,
  });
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
      cwd,
      activity: 1,
      state: 'idle',
      prompt: 'parent prompt',
    },
    {
      id: 'child-session',
      parentId: 'parent',
      agent: 'default',
      model: 'm',
      cwd,
      activity: 2,
      state: 'idle',
      prompt: 'child prompt',
      title: 'child title',
    },
    {
      id: 'other',
      agent: 'default',
      model: 'm',
      cwd,
      activity: 3,
      state: 'idle',
      prompt: 'other prompt',
      title: 'other title',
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
  assert.deepEqual(await completeText('/numbered '), {
    items: [
      { value: 'parent', label: 'parent', description: 'parent prompt' },
      { value: 'child-session', label: 'child-session', description: 'child title' },
    ],
    prefix: '',
  });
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
    ['alpha/', 'Beta/', 'dir with space/'],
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
