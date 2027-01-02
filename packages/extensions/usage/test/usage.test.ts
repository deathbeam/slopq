import assert from 'node:assert/strict';
import { utimesSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import {
  type AssistantMessage,
  type AssistantMessageEvent,
  fauxAssistantMessage,
  fauxProvider,
  type Provider,
} from '@earendil-works/pi-ai';

import { freshAgent } from '../../../../test/support/agent.ts';
import { bin, home, localHome, scriptSync } from '../../../../test/support/home.ts';
import { generatedStream, streamHome } from '../../../../test/support/stream-fixture.ts';
import { assistantUsage, lines } from '../../../../test/support/transcript-fixture.ts';
import { createSession, loadSession, type Notice } from '../../../cli/src/session.ts';

test('usage CLI aggregates calls by model and applies exact boundaries', async (t) => {
  const { ok, path, markUsed } = localHome(t);
  const parent = await createSession({ model: 'faux/faux-1' });
  const child = await createSession({}, loadSession(parent.id));
  const grandchild = await createSession({}, loadSession(child.id));
  const other = await createSession({ model: 'faux/faux-1' });
  const empty = await createSession({ model: 'faux/faux-1' });
  for (const session of [parent, child, grandchild, other, empty]) await markUsed(session.id);
  const t0 = 1000;
  const t1 = 2000;
  const t2 = 3000;
  const t3 = 4000;
  writeFileSync(
    path(parent.id, 'messages.jsonl'),
    lines(
      assistantUsage(t0, { model: 'anthropic/old', cost: 99 }),
      assistantUsage(t1, {
        model: 'anthropic/a',
        cost: 1,
        input: 10,
        output: 5,
        cacheRead: 2,
        cacheWrite: 3,
      }),
      assistantUsage(t2, {
        model: 'anthropic/a',
        cost: 2,
        input: 20,
        output: 5,
        stopReason: 'error',
      }),
      {
        ...assistantUsage(t1, { model: 'timed/two', output: 100 }),
        timing: { firstTokenMs: 1201, generationMs: 1000 },
      },
      {
        ...assistantUsage(t2, { model: 'timed/two', output: 300 }),
        timing: { firstTokenMs: 2400, generationMs: 2000 },
      },
      {
        ...assistantUsage(t2, { model: 'timed/two', output: 500 }),
        timing: { firstTokenMs: 1200 },
      },
    ),
  );
  writeFileSync(
    path(child.id, 'messages.jsonl'),
    lines(
      assistantUsage(t1, { model: 'mistral/b', cost: 1, input: 100, stopReason: 'aborted' }),
      assistantUsage(t2, { model: 'mistral/b', cost: 1, input: 50 }),
      assistantUsage(t3, { model: 'zero/error', stopReason: 'error' }),
    ),
  );
  writeFileSync(
    path(grandchild.id, 'messages.jsonl'),
    lines(assistantUsage(t2, { model: 'grand/c', cost: 50, input: 1 })),
  );
  writeFileSync(
    path(other.id, 'messages.jsonl'),
    lines(
      assistantUsage(t2, { model: 'other/d', stopReason: 'aborted' }),
      assistantUsage(t3, { model: 'other/e', stopReason: 'aborted' }),
    ),
  );
  assert.ok(empty.id);
  const after = new Date(t1).toISOString();
  const before = new Date(t3).toISOString();
  assert.equal(
    ok(['usage', '--after', after, '--before', before]),
    [
      'grand/c\t50\t1\t0\t0\t0\t\t',
      'anthropic/a\t3\t30\t10\t5\t1\t\t',
      'mistral/b\t2\t150\t0\t0\t0\t\t',
      `timed/two\t0\t0\t900\t0\t0\t${4801 / 3}\t${400 / 3}`,
      '',
    ].join('\n'),
  );
  assert.equal(ok(['usage', '--before', after]), 'anthropic/old\t99\t0\t0\t0\t0\t\t\n');
  assert.equal(
    ok(['usage', '--after', before, '--before', new Date(t3 + 1).toISOString()]),
    'zero/error\t0\t0\t0\t0\t1\t\t\n',
  );
});

test('usage CLI defaults to local today, supports filters and keeps pipes raw', async (t) => {
  const { env, ok, path, markUsed } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  await markUsed(id);
  ok(['new', '--model', 'faux/faux-1']);
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const old = assistantUsage(midnight.getTime() - 1, { model: 'anthropic/old', cost: 7 });
  const current = {
    ...assistantUsage(midnight.getTime(), {
      cost: 0.0042,
      input: 1600,
      output: 24_000_000,
      cacheRead: 1_200_000_000,
    }),
    timing: { firstTokenMs: 1200, generationMs: 8_000_000 },
  };
  writeFileSync(path(id, 'messages.jsonl'), lines(old, current));

  assert.equal(ok(['usage']), 'faux/faux-1\t0.0042\t1600\t24000000\t1200000000\t0\t1200\t3000\n');
  assert.equal(
    ok(['usage', '--before', midnight.toISOString()]),
    'anthropic/old\t7\t0\t0\t0\t0\t\t\n',
  );
  assert.equal(
    ok(['usage', '--after', midnight.toISOString()]),
    'faux/faux-1\t0.0042\t1600\t24000000\t1200000000\t0\t1200\t3000\n',
  );
  assert.equal(ok(['usage', '--before', new Date(midnight.getTime() - 2).toISOString()]), '');
  assert.match(ok(['usage', '--after', '24h']), /anthropic\/old\t7/);

  const terminal = scriptSync('exec "$NODE" "$BIN" usage', {
    ...env,
    NODE: process.execPath,
    BIN: bin,
  });
  assert.equal(terminal.status, 0, terminal.stderr || terminal.stdout);
  const output = terminal.stdout.replace(/\r\n/g, '\n');
  assert.match(output, /model\s+cost\s+in\s+out\s+cache\s+errors\s+ttft\s+tok\/s/);
  assert.match(output, /faux\/faux-1\s+\$0\.0042\s+1\.6k\s+24M\s+1\.2B\s+0\s+1\.2s\s+3000/);
  assert.match(output, /^total\s+\$0\.0042\s+1\.6k\s+24M\s+1\.2B\s+0$/m);
  assert.ok(!output.includes('\t'));

  const empty = scriptSync('exec "$NODE" "$BIN" usage --before 24h', {
    ...env,
    NODE: process.execPath,
    BIN: bin,
  });
  assert.equal(empty.status, 0, empty.stderr || empty.stdout);
  assert.match(empty.stdout.replace(/\r\n/g, '\n'), /No usage\n/);
});

test('usage after includes a call when status and events follow its request timestamp', async (t) => {
  const { ok, path, markUsed } = home(t);
  const id = ok(['new', '--model', 'faux/faux-1']).trim();
  await markUsed(id);
  const timestamp = Date.now() - 1000;
  writeFileSync(
    path(id, 'messages.jsonl'),
    lines(assistantUsage(timestamp, { cost: 1, input: 1 })),
  );
  const activity = Date.now() / 1000;
  for (const name of ['status.json', 'events.jsonl'])
    utimesSync(path(id, name), activity, activity);
  assert.equal(
    ok(['usage', '--after', new Date(timestamp).toISOString()]),
    'faux/faux-1\t1\t1\t0\t0\t0\t\t\n',
  );
});

function cacheProvider(responses: AssistantMessage[]): Provider {
  const faux = fauxProvider({ provider: 'cache', models: [{ id: 'm1' }, { id: 'm2' }] });
  let index = 0;
  return {
    ...faux.provider,
    streamSimple: (model, _context, options) =>
      generatedStream(model, options, async function* (): AsyncGenerator<AssistantMessageEvent> {
        const message = responses[index++];
        const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
        yield { type: 'start', partial };
        if (message.stopReason === 'error' || message.stopReason === 'aborted')
          yield { type: 'error', reason: message.stopReason, error: message };
        else yield { type: 'done', reason: 'stop', message };
      }),
  };
}

function usageMessage(
  options: {
    provider?: string;
    model?: string;
    input?: number;
    cacheRead?: number;
    cacheWrite?: number;
    costInput?: number;
    costOutput?: number;
    costCacheRead?: number;
    costCacheWrite?: number;
    stopReason?: 'stop' | 'error' | 'aborted';
  } = {},
): AssistantMessage {
  const {
    provider = 'cache',
    model = 'm1',
    input = 0,
    cacheRead = 0,
    cacheWrite = 0,
    costInput = 0,
    costOutput = 0,
    costCacheRead = 0,
    costCacheWrite = 0,
    stopReason = 'stop',
  } = options;
  return {
    ...fauxAssistantMessage('answer', { stopReason }),
    provider,
    model,
    usage: {
      input,
      output: 0,
      cacheRead,
      cacheWrite,
      totalTokens: input + cacheRead + cacheWrite,
      cost: {
        input: costInput,
        output: costOutput,
        cacheRead: costCacheRead,
        cacheWrite: costCacheWrite,
        total: costInput + costOutput + costCacheRead + costCacheWrite,
      },
    },
  };
}

const cacheMissCases: [string, AssistantMessage[], string[]][] = [
  [
    'reports a miss with tokens and cost',
    [
      usageMessage({ input: 20_000, cacheRead: 80_000 }),
      usageMessage({
        input: 60_000,
        cacheRead: 8_000,
        cacheWrite: 2_000,
        costInput: 1.5,
        costOutput: 0.75,
        costCacheRead: 0.5,
        costCacheWrite: 0.41,
      }),
    ],
    ['~62k tokens re-read, $1.91'],
  ],
  [
    'reports a miss without cost at exactly 70% of the previous prompt',
    [usageMessage({ input: 20_000, cacheRead: 80_000 }), usageMessage({ input: 70_000 })],
    ['~70k tokens re-read'],
  ],
  [
    'says nothing when cacheRead is exactly half of the previous prompt',
    [
      usageMessage({ input: 20_000, cacheRead: 80_000 }),
      usageMessage({ input: 45_000, cacheRead: 50_000, cacheWrite: 5_000 }),
    ],
    [],
  ],
  [
    'says nothing for a small context',
    [usageMessage({ cacheRead: 19_000, cacheWrite: 1_000 }), usageMessage({ input: 19_000 })],
    [],
  ],
  [
    'says nothing after the model changes',
    [
      usageMessage({ input: 20_000, cacheRead: 80_000 }),
      usageMessage({ model: 'm2', input: 60_000, cacheWrite: 2_000 }),
    ],
    [],
  ],
  [
    'says nothing after the provider changes',
    [
      usageMessage({ input: 20_000, cacheRead: 80_000 }),
      usageMessage({ provider: 'other', input: 60_000, cacheWrite: 2_000 }),
    ],
    [],
  ],
  [
    'says nothing after a large drop',
    [
      usageMessage({ input: 20_000, cacheRead: 80_000 }),
      usageMessage({ input: 60_000, cacheWrite: 1_000 }),
    ],
    [],
  ],
  [
    'says nothing when the previous provider had no cache activity',
    [usageMessage({ input: 100_000 }), usageMessage({ input: 60_000, cacheWrite: 2_000 })],
    [],
  ],
  [
    'ignores a failed current reply',
    [
      usageMessage({ input: 20_000, cacheRead: 80_000 }),
      usageMessage({ input: 60_000, cacheWrite: 2_000, stopReason: 'error' }),
    ],
    [],
  ],
  [
    'ignores an aborted current reply',
    [
      usageMessage({ input: 20_000, cacheRead: 80_000 }),
      usageMessage({ input: 60_000, cacheWrite: 2_000, stopReason: 'aborted' }),
    ],
    [],
  ],
  [
    'ignores a failed previous reply',
    [
      usageMessage({ cacheRead: 500, cacheWrite: 500 }),
      usageMessage({ cacheWrite: 100_000, stopReason: 'error' }),
      usageMessage({ input: 100_000 }),
    ],
    [],
  ],
];

for (const [name, responses, expected] of cacheMissCases) {
  test(`cache miss notice ${name}`, async (t) => {
    const h = streamHome(t, [cacheProvider(responses)], {
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const notices: Notice[] = [];
    const agent = await freshAgent(
      await createSession({ model: 'cache/m1', cwd: h.env.HOME, title: 'Cache test' }),
      undefined,
      (notice) => notices.push(notice),
    );
    for (let i = 0; i < responses.length; i++) await agent.prompt(`prompt ${i}`);
    assert.deepEqual(
      notices.map(({ title, text, state }) => ({ title, text, state })),
      expected.map((text) => ({ title: 'Cache miss', text, state: 'done' })),
    );
    assert.ok(notices.every((notice) => typeof notice.id === 'string' && notice.id));
  });
}
