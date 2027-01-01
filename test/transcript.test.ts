import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fauxAssistantMessage,
  fauxThinking,
  fauxToolCall,
  type JsonObject,
} from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';
import {
  addImage,
  createTranscript,
  imagesInText,
  isTurnBoundary,
  rowDuration,
  rowName,
  senderName,
  type ChatItem,
  usageMeter,
  userItemId,
  type RowItem,
  type Transcript,
} from '@slopq/cli/transcript';

import type { TranscriptUpdate } from '../packages/cli/src/session.ts';
import type { Sender, SessionEvent, SessionMessage } from '../packages/cli/src/session.ts';
import { localHome, until, writeAgent } from './support/home.ts';
import { usage } from './support/transcript-fixture.ts';

function event(value: any): TranscriptUpdate {
  return { type: 'event', event: value as SessionEvent };
}

function message(value: any): TranscriptUpdate {
  return { type: 'message', message: value as SessionMessage };
}

function apply(transcript: Transcript, ...updates: any[]) {
  let changed = false;
  for (const update of updates) if (transcript.apply(update)) changed = true;
  return changed;
}

function rows(list: readonly ChatItem[]) {
  return list.filter((item): item is RowItem => item.kind === 'row');
}

function labels(list: readonly ChatItem[]) {
  return list.map((item) =>
    item.kind === 'row' ? [item.name, item.preview] : [item.kind, item.text],
  );
}

function assistant(id: string | undefined, content: any[], stopReason = 'stop') {
  return message({
    role: 'assistant',
    ...(id === undefined ? {} : { id }),
    content,
    stopReason,
  });
}

function toolResult(toolCallId: string, text: string, durationMs?: number) {
  return message({
    role: 'toolResult',
    toolCallId,
    content: [{ type: 'text', text }],
    ...(durationMs === undefined ? {} : { durationMs }),
  });
}

let nextRequest = 1;

function userEvent(requestId: string, time?: number): TranscriptUpdate {
  return event({ type: 'user', requestId, ...(time === undefined ? {} : { time }) });
}

function userMessage(
  requestId: string,
  content: unknown[] | string,
  sender?: Sender,
): TranscriptUpdate {
  return message({
    role: 'user',
    requestId,
    content,
    timestamp: 0,
    ...(sender ? { sender } : {}),
  });
}

function user(text: string, fields: { sender?: Sender; time?: number } = {}): TranscriptUpdate[] {
  const requestId = `request-${nextRequest++}`;
  return [
    userEvent(requestId, fields.time),
    userMessage(requestId, [{ type: 'text', text }], fields.sender),
  ];
}

function call(id: string, name: string, args: unknown = {}) {
  return { type: 'toolCall', id, name, arguments: args };
}

function liveTool(id: string, name: string, args: JsonObject) {
  return { id, name, arguments: args };
}

function think(text: string) {
  return { type: 'thinking', thinking: text };
}

test('the public API follows a faux session and exposes rows for drawing', async (t) => {
  const h = localHome(t);
  h.extension(
    'echo.mjs',
    `export default api => api.registerTool({
       name: 'echo', label: 'Echo', description: 'Echo text',
       parameters: { type: 'object', properties: { text: { type: 'string' } } },
       async execute(_, args) {
         return { content: [{ type: 'text', text: 'out:' + args.text }] };
       },
     });`,
  );
  writeAgent(h.env.HOME, 'transcript', '---\nmodel: faux/faux-1\ntools: [echo]\n---\nTest.');
  h.fake([
    fauxAssistantMessage([fauxThinking('think'), fauxToolCall('echo', { text: 'value' })], {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('done'),
  ]);
  const id = h.ok(['new', '--agent', 'transcript']).trim();
  const transcript = createTranscript();
  let changes = 0;
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of slopq.logs(id, { watch: true, signal: controller.signal })) {
      if (transcript.apply(update)) changes++;
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  h.ok(['send', id, 'go']);
  await h.idle(id);
  await until(() =>
    transcript.items.some((item) => item.kind === 'answer' && item.text === 'done'),
  );
  controller.abort();
  await watching;
  assert.ok(changes > 0);
  assert.notEqual(transcript.items, transcript.items);
  const list = transcript.items;
  assert.deepEqual(
    labels(list).filter(([name, text]) => name !== 'user' && text !== 'go'),
    [
      ['thinking', 'think'],
      ['echo', 'value'],
      ['answer', 'done'],
    ],
  );
  const thinking = rows(list).filter((row) => row.type === 'thinking');
  assert.equal(thinking.length, 1);
  assert.deepEqual(
    [thinking[0]!.status, thinking[0]!.preview, thinking[0]!.body],
    ['done', 'think', { text: 'think' }],
  );
  assert.equal(typeof thinking[0]!.startedAt, 'number');
  assert.equal(typeof thinking[0]!.durationMs, 'number');
  const tool = rows(list).find((row) => row.name === 'echo')!;
  assert.deepEqual(
    [tool.status, tool.preview, tool.body],
    [
      'done',
      'value',
      { args: [{ key: 'text', text: 'value', format: 'text' }], output: 'out:value' },
    ],
  );
  assert.equal(typeof tool.startedAt, 'number');
  assert.equal(typeof tool.durationMs, 'number');
});

test('a saved tool result replaces the short error text from tool end', () => {
  function failedResult(saved: string) {
    const state = createTranscript();
    apply(
      state,
      message({
        role: 'assistant',
        id: 'm1',
        content: [call('call', 'bash', { command: 'boom' })],
      }),
      event({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash', time: 1000 }),
      event({
        type: 'tool_execution_end',
        toolCallId: 'call',
        toolName: 'bash',
        isError: true,
        error: 'short',
        time: 1100,
      }),
      toolResult('call', saved),
    );
    return rows(state.items).find((item) => item.type === 'tool')!;
  }
  const full = failedResult('full saved output');
  assert.equal(full.status, 'failed');
  assert.equal(full.body?.output, 'full saved output');
  const empty = failedResult('');
  assert.equal(empty.status, 'failed');
  assert.equal(empty.body?.output, 'short');
});

test('replays events, messages and tool results in order', () => {
  const state = createTranscript();
  const changed = apply(
    state,
    { type: 'state', state: 'running' },
    ...user('check the tests'),
    message({
      role: 'assistant',
      id: 'm1',
      content: [
        { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'npm test' } },
      ],
    }),
    event({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' }),
    event({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash' }),
    message({
      role: 'toolResult',
      toolCallId: 'call-1',
      content: [{ type: 'text', text: 'all passing' }],
      durationMs: 25,
    }),
    event({ type: 'text_start', id: 'm2:0' }),
    assistant('m2', [{ type: 'text', text: 'Tests pass.' }]),
    event({ type: 'assistant_end', stopReason: 'stop' }),
  );
  assert.equal(changed, true);
  assert.equal(state.state, 'running');
  assert.deepEqual(
    state.items.map((item) => item.kind),
    ['user', 'row', 'answer'],
  );
  assert.equal(
    state.items[0]?.kind === 'user' ? state.items[0].text : undefined,
    'check the tests',
  );
  const tool = state.items[1]!;
  assert.equal(tool.kind, 'row');
  if (tool.kind !== 'row') throw new Error('expected row');
  assert.equal(tool.name, 'bash');
  assert.equal(tool.preview, 'npm test');
  assert.equal(tool.status, 'done');
  assert.equal(tool.durationMs, 25);
  assert.deepEqual(tool.body, {
    args: [{ key: 'command', text: 'npm test', format: 'text' }],
    output: 'all passing',
  });
  assert.equal(state.items[2]?.kind === 'answer' ? state.items[2].text : undefined, 'Tests pass.');
});

test('parallel tool calls keep their own arguments and results', () => {
  const state = createTranscript();
  apply(
    state,
    message({
      role: 'assistant',
      id: 'm1',
      content: [
        { type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'a.ts' } },
        { type: 'toolCall', id: 'b', name: 'grep', arguments: { pattern: 'todo' } },
      ],
    }),
    event({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'read', time: 1000 }),
    event({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'grep', time: 1050 }),
    event({ type: 'tool_execution_end', toolCallId: 'b', toolName: 'grep', time: 1150 }),
    event({ type: 'tool_execution_end', toolCallId: 'a', toolName: 'read', time: 1100 }),
    message({
      role: 'toolResult',
      toolCallId: 'b',
      content: [{ type: 'text', text: 'two matches' }],
    }),
    message({
      role: 'toolResult',
      toolCallId: 'a',
      content: [{ type: 'text', text: 'file contents' }],
    }),
  );
  const tools = rows(state.items);
  assert.equal(tools.length, 2);
  assert.deepEqual(
    tools.map((tool) => [tool.name, tool.preview, tool.body?.output]),
    [
      ['read', 'a.ts', 'file contents'],
      ['grep', 'todo', 'two matches'],
    ],
  );
  assert.deepEqual(tools[0]!.body?.args, [{ key: 'path', text: 'a.ts', format: 'text' }]);
  assert.deepEqual(tools[1]!.body?.args, [{ key: 'pattern', text: 'todo', format: 'text' }]);
  assert.ok(tools.every((tool) => tool.status === 'done'));
  assert.deepEqual(
    tools.map((tool) => tool.durationMs),
    [100, 100],
  );
});

test('a failed run marks running tools and open notices as failed', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'notice', id: 'n1', title: 'compaction', text: 'working', state: 'running' }),
    event({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash' }),
    event({ type: 'error', runId: 'run', message: 'model failed' }),
  );
  const tool = rows(state.items).find((item) => item.name === 'bash')!;
  const notices = rows(state.items).filter(
    (item) => item.name === 'compaction' || item.name === 'error',
  );
  assert.equal(tool.status, 'failed');
  assert.equal(tool.body?.output, 'model failed');
  assert.equal(notices.length, 2);
  assert.equal(notices[0]!.status, 'failed');
  assert.equal(notices[1]!.name, 'error');
  assert.equal(notices[1]!.status, 'failed');
  assert.equal(notices[1]!.body?.text, 'model failed');
  apply(
    state,
    event({ type: 'notice', id: 'n2', title: 'preparing', text: '...', state: 'running' }),
    event({ type: 'assistant_end', stopReason: 'error' }),
  );
  assert.equal(rows(state.items).findLast((item) => item.name === 'preparing')?.status, 'failed');
});

test('an error with a run id settles running rows and drops unsaved live text', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'still thinking' }] },
    event({ type: 'error', runId: 'run', message: 'model failed' }),
  );
  assert.deepEqual(
    rows(state.items).filter((item) => item.type === 'thinking'),
    [],
  );
  apply(state, assistant('m1', [think('saved thought')]));
  const thinking = rows(state.items).find((item) => item.type === 'thinking');
  assert.equal(thinking?.status, 'done');
  assert.deepEqual(thinking?.body, { text: 'saved thought' });
});

test('cancel settles notices and adds a cancel divider', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'notice', id: 'n3', title: 'retry', text: 'waiting', state: 'running' }),
    event({ type: 'cancel' }),
  );
  const notice = rows(state.items).find((item) => item.name === 'retry');
  const divider = state.items.at(-1);
  assert.equal(notice?.status, 'failed');
  assert.equal(divider?.kind, 'divider');
  assert.equal(divider?.text, '[cancelled]');
});

test('run start and aborted assistant end settle open notices as failed', () => {
  for (const settle of [
    event({ type: 'run_start', runId: 'next' }),
    event({ type: 'assistant_end', stopReason: 'aborted' }),
  ]) {
    const state = createTranscript();
    apply(
      state,
      event({ type: 'notice', id: 'n3', title: 'retry', text: 'waiting', state: 'running' }),
      settle,
    );
    assert.equal(rows(state.items).find((item) => item.name === 'retry')?.status, 'failed');
  }
});

test('clear stops running tools, opens a fresh answer and keeps row identities distinct', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'text_start', id: 'm1:0' }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'before clear' }] },
    event({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash' }),
    event({ type: 'clear' }),
    event({ type: 'text_start', id: 'm2:0' }),
    { type: 'live', blocks: [{ id: 'm2:0', text: 'after clear' }] },
    event({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash' }),
  );
  const tools = rows(state.items).filter((item) => item.type === 'tool');
  assert.equal(tools.length, 2);
  assert.equal(tools[0]!.status, 'done');
  assert.equal(tools[1]!.status, 'running');
  assert.notEqual(tools[0]!.id, tools[1]!.id);
  assert.deepEqual(
    state.items.filter((item) => item.kind === 'answer').map((item) => item.text),
    ['before clear', 'after clear'],
  );
  assert.ok(state.items.some((item) => item.kind === 'divider' && item.text === '[cleared]'));
});

test('tool arguments render by type and empty values are filtered', () => {
  const state = createTranscript();
  const calls = [
    call('custom', 'frob', { command: 'first\nsecond', count: 2, nested: { ok: true } }),
    call('odd-1', 'tool', 'plain text'),
    call('odd-2', 'tool', [1, 2]),
    call('odd-3', 'tool', null),
    call('empty', 'bash', { blank: '   ', empty: {}, none: null, list: [], command: 'echo hi' }),
    call('zero', 'bash', { zero: 0, off: false, blank: '' }),
  ];
  apply(
    state,
    assistant('m1', calls),
    ...calls.flatMap((entry) => [
      event({ type: 'tool_execution_start', toolCallId: entry.id, toolName: entry.name }),
      event({ type: 'tool_execution_end', toolCallId: entry.id, toolName: entry.name }),
    ]),
    toolResult('custom', 'ok'),
    event({ type: 'notice', id: 'b1', title: 'build', text: 'running build', state: 'running' }),
    event({ type: 'notice', title: 'upload', text: 'connection reset', state: 'failed' }),
  );
  const frob = rows(state.items).find((item) => item.name === 'frob')!;
  assert.deepEqual(frob.body, {
    args: [
      { key: 'command', text: 'first\nsecond', format: 'text' },
      { key: 'count', text: '2', format: 'pre' },
      { key: 'nested', text: '{\n  "ok": true\n}', format: 'pre' },
    ],
    output: 'ok',
  });
  const weird = rows(state.items).filter((item) => item.name === 'tool');
  assert.equal(weird.length, 3);
  assert.deepEqual(weird[0]!.body, {
    args: [{ key: 'value', text: 'plain text', format: 'text' }],
  });
  assert.deepEqual(weird[1]!.body, {
    args: [{ key: 'value', text: '- 1\n- 2', format: 'pre' }],
  });
  assert.equal(weird[2]!.body, undefined);
  const bash = rows(state.items).filter((item) => item.name === 'bash');
  assert.equal(bash[0]!.preview, 'echo hi');
  assert.deepEqual(bash[0]!.body, {
    args: [{ key: 'command', text: 'echo hi', format: 'text' }],
  });
  assert.equal(bash[1]!.preview, '0 · false');
  assert.deepEqual(bash[1]!.body, {
    args: [
      { key: 'zero', text: '0', format: 'pre' },
      { key: 'off', text: 'false', format: 'pre' },
    ],
  });
  const notices = rows(state.items).filter(
    (item) => item.name === 'build' || item.name === 'upload',
  );
  assert.deepEqual(
    notices.map((notice) => [notice.name, notice.preview, notice.body, notice.status]),
    [
      ['build', 'running build', { text: 'running build' }, 'running'],
      ['upload', 'connection reset', { text: 'connection reset' }, 'failed'],
    ],
  );
});

test('list arguments render strings, objects and mixed items uniformly', () => {
  const state = createTranscript();
  const calls = [
    call('string', 'singleString', { items: ['one'] }),
    call('object', 'singleObject', { items: [{ nested: true }] }),
    call('strings', 'strings', { items: ['one', 'two'] }),
    call('mixed', 'mixed', { items: ['one', { nested: true }] }),
  ];
  apply(
    state,
    assistant('m1', calls),
    ...calls.flatMap((entry) => [
      event({ type: 'tool_execution_start', toolCallId: entry.id, toolName: entry.name }),
      event({ type: 'tool_execution_end', toolCallId: entry.id, toolName: entry.name }),
    ]),
  );
  const byName = new Map(rows(state.items).map((item) => [item.name, item]));
  assert.deepEqual(byName.get('singleString')?.body, {
    args: [{ key: 'items', text: 'one', format: 'text' }],
  });
  assert.equal(byName.get('singleString')?.preview, 'one');
  assert.deepEqual(byName.get('singleObject')?.body, {
    args: [{ key: 'items', text: '{\n  "nested": true\n}', format: 'pre' }],
  });
  assert.equal(byName.get('singleObject')?.preview, '{"nested":true}');
  assert.deepEqual(byName.get('strings')?.body, {
    args: [{ key: 'items', text: '- one\n- two', format: 'text' }],
  });
  assert.equal(byName.get('strings')?.preview, 'one, two');
  assert.deepEqual(byName.get('mixed')?.body, {
    args: [{ key: 'items', text: '- one\n- {"nested":true}', format: 'pre' }],
  });
  assert.equal(byName.get('mixed')?.preview, 'one, {"nested":true}');
});

test('context and cache usage accumulate across turns and reset on clear', () => {
  const state = createTranscript();
  function assistantEnd(usage: any, contextWindow?: number) {
    apply(state, event({ type: 'assistant_end', stopReason: 'stop', usage, contextWindow }));
    return state.usage;
  }
  for (const step of [
    [usage(100, 20, 30, 4), 1000, { tokens: 154, window: 1000 }, 30 / 134, 30],
    [usage(200, 10, 80, 16), 1000, { tokens: 306, window: 1000 }, 110 / 430, 110],
    [usage(0, 30, 0, 0), 1000, { tokens: 306, window: 1000 }, 110 / 430, 110],
    [usage(50, 5, 50, 0), undefined, undefined, 160 / 530, 160],
    null,
    [usage(500, 30, 0, 0), 1000, { tokens: 530, window: 1000 }, undefined, undefined],
    [usage(100, 10, 0, 100), 1000, { tokens: 210, window: 1000 }, 0, 0],
  ] as const) {
    if (!step) {
      apply(state, event({ type: 'clear' }));
      assert.deepEqual(state.usage, {});
      continue;
    }
    const [value, window, context, ratio, tokens] = step;
    const current = assistantEnd(value, window);
    assert.deepEqual(current.context, context);
    assert.equal(current.cache?.ratio, ratio);
    assert.equal(current.cache?.tokens, tokens);
  }
});

test('live thinking and its saved block share one row across text, empty and stop states', () => {
  const state = createTranscript();
  apply(state, event({ type: 'thinking_start', id: 'm1:0', time: 1000 }));
  const live = state.items[0]!;
  assert.equal(live.kind, 'row');
  assert.equal(live.kind === 'row' ? live.status : undefined, 'running');
  assert.equal(live.kind === 'row' ? live.body : 'missing', undefined);
  assert.equal(
    apply(state, { type: 'live', blocks: [{ id: 'm1:0', text: 'First thought\nline two' }] }),
    true,
  );
  assert.equal(
    apply(state, { type: 'live', blocks: [{ id: 'm1:0', text: 'First thought\nline two' }] }),
    false,
  );
  assert.equal(
    apply(state, {
      type: 'live',
      blocks: [{ id: 'm1:0', text: 'First thought\nline two, updated' }],
    }),
    true,
  );
  assert.equal(state.items.length, 1);
  const row = state.items[0]!;
  assert.equal(row.kind, 'row');
  if (row.kind !== 'row') throw new Error('expected row');
  assert.equal(row.name, 'thinking');
  assert.equal(row.id, 'm1:0');
  assert.equal(row.startedAt, 1000);
  assert.equal(row.preview, 'First thought line two, updated');
  assert.deepEqual(row.body, { text: 'First thought\nline two, updated' });
  apply(
    state,
    event({ type: 'thinking_end', id: 'm1:0', time: 1400 }),
    message({
      role: 'assistant',
      id: 'm1',
      content: [
        { type: 'thinking', thinking: 'Saved final thought' },
        { type: 'toolCall', id: 'call', name: 'bash', arguments: { command: 'echo hi' } },
      ],
      stopReason: 'toolUse',
    }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'Stale late thought' }] },
  );
  const thinkingRows = rows(state.items).filter((item) => item.type === 'thinking');
  assert.equal(thinkingRows.length, 1);
  assert.equal(thinkingRows[0]!.id, row.id);
  assert.equal(thinkingRows[0]!.preview, 'Saved final thought');
  assert.equal(thinkingRows[0]!.startedAt, 1000);
  assert.equal(thinkingRows[0]!.durationMs, 400);
  assert.deepEqual(thinkingRows[0]!.body, { text: 'Saved final thought' });
  apply(state, event({ type: 'thinking_start', id: 'm2:0', time: 1500 }), {
    type: 'live',
    blocks: [{ id: 'm2:0', text: 'Next live thought' }],
  });
  const nextRows = rows(state.items).filter((item) => item.type === 'thinking');
  assert.equal(nextRows.length, 2);
  assert.notEqual(nextRows[1]!.id, row.id);
  assert.equal(nextRows[1]!.preview, 'Next live thought');
  assert.equal(nextRows[1]!.status, 'running');

  const empty = createTranscript();
  apply(empty, event({ type: 'thinking_start', id: 'm2:0', time: 1000 }));
  assert.equal(
    apply(empty, { type: 'live', blocks: [{ id: 'm2:0', text: 'Still thinking' }] }),
    true,
  );
  assert.equal(apply(empty, event({ type: 'thinking_end', id: 'm2:0', time: 1600 })), true);
  assert.equal(empty.items.length, 1);
  assert.equal(empty.items[0]?.id, 'm2:0');
  assert.equal(
    empty.items[0]?.kind === 'row' ? empty.items[0].preview : undefined,
    'Still thinking',
  );
  assert.equal(empty.items[0]?.kind === 'row' ? empty.items[0].status : undefined, 'done');
  assert.equal(empty.items[0]?.kind === 'row' ? empty.items[0].durationMs : undefined, 600);

  const savedOnly = createTranscript();
  apply(savedOnly, event({ type: 'thinking_start', id: 'm3:0', time: 1000 }));
  apply(
    savedOnly,
    message({
      role: 'assistant',
      id: 'm3',
      content: [{ type: 'thinking', thinking: 'Saved after empty' }],
      stopReason: 'stop',
    }),
  );
  assert.equal(savedOnly.items.length, 1);
  assert.equal(savedOnly.items[0]?.kind === 'row' ? savedOnly.items[0].status : undefined, 'done');
  assert.deepEqual(savedOnly.items[0]?.kind === 'row' ? savedOnly.items[0].body : undefined, {
    text: 'Saved after empty',
  });
});

test('thinking bodies trim trailing blank space but keep leading and inner whitespace', () => {
  const state = createTranscript();
  apply(state, event({ type: 'thinking_start', id: 'm1:0', time: 1000 }), {
    type: 'live',
    blocks: [{ id: 'm1:0', text: 'First paragraph' }],
  });
  const live = rows(state.items)[0]!;
  assert.equal(live.body?.text, 'First paragraph');
  assert.equal(
    apply(state, { type: 'live', blocks: [{ id: 'm1:0', text: 'First paragraph\n\n' }] }),
    false,
  );
  assert.equal(live.body?.text, 'First paragraph');
  assert.equal(
    apply(state, {
      type: 'live',
      blocks: [{ id: 'm1:0', text: 'First paragraph\n\nSecond paragraph\n\n' }],
    }),
    true,
  );
  assert.equal(live.body?.text, 'First paragraph\n\nSecond paragraph');

  const saved = createTranscript();
  apply(
    saved,
    event({ type: 'thinking_start', id: 'm2:0', time: 1000 }),
    assistant('m2', [{ type: 'thinking', thinking: '\n  Leading line\n\nInner line\n\n' }]),
  );
  assert.deepEqual(rows(saved.items)[0]!.body, {
    text: '\n  Leading line\n\nInner line',
  });
});

test('notice, tool output and queued bodies trim trailing blank space', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'notice', id: 'n1', title: 'compaction', text: 'working\n\n', state: 'running' }),
  );
  assert.deepEqual(rows(state.items)[0]!.body, { text: 'working' });
  apply(
    state,
    event({
      type: 'notice',
      id: 'n1',
      title: 'compaction',
      text: 'still working\n\n',
      state: 'done',
    }),
  );
  assert.deepEqual(rows(state.items)[0]!.body, { text: 'still working' });
  apply(
    state,
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash' }),
    event({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash' }),
    toolResult('t1', 'tool output\n'),
  );
  assert.equal(rows(state.items).find((item) => item.type === 'tool')!.body?.output, 'tool output');

  const queued = createTranscript();
  apply(queued, { type: 'queued', prompts: [{ id: 'q1', text: 'queued prompt\n\n' }] });
  assert.deepEqual(rows(queued.items).at(-1)?.body, { text: 'queued prompt' });
});

test('text_start creates one answer that live blocks and the saved message fill by id', () => {
  const state = createTranscript();
  apply(state, event({ type: 'text_start', id: 'm1:0', time: 1000 }));
  assert.equal(state.items.length, 0);
  assert.equal(apply(state, { type: 'live', blocks: [{ id: 'm1:0', text: 'Half' }] }), true);
  assert.deepEqual(
    state.items.map((item) =>
      item.kind === 'answer' ? [item.kind, item.id, item.text] : item.kind,
    ),
    [['answer', 'm1:0', 'Half']],
  );
  assert.equal(apply(state, { type: 'live', blocks: [{ id: 'm1:0', text: 'Half' }] }), false);
  apply(state, assistant('m1', [{ type: 'text', text: 'Half answer' }]));
  assert.deepEqual(
    state.items.map((item) => (item.kind === 'answer' ? [item.id, item.text] : item.kind)),
    [['m1:0', 'Half answer']],
  );
  // A late live update shorter than the saved text must not undo it.
  assert.equal(apply(state, { type: 'live', blocks: [{ id: 'm1:0', text: 'Half' }] }), false);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0]?.kind === 'answer' ? state.items[0].text : '', 'Half answer');
});

test('live text received before its start event fills the item once it starts', () => {
  const state = createTranscript();
  apply(
    state,
    { type: 'live', blocks: [{ id: 'm1:0', text: 'Early thought' }] },
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    { type: 'live', blocks: [{ id: 'm1:1', text: 'Early answer' }] },
    event({ type: 'text_start', id: 'm1:1', time: 1100 }),
  );
  assert.deepEqual(labels(state.items), [
    ['thinking', 'Early thought'],
    ['answer', 'Early answer'],
  ]);
});

test('cancel and error in the middle of an answer keep the saved text once', () => {
  for (const [stopReason, fact] of [
    ['aborted', event({ type: 'cancel', time: 2000 })],
    ['error', event({ type: 'error', message: 'model failed', time: 2000 })],
  ] as const) {
    const state = createTranscript();
    apply(
      state,
      ...user('go'),
      event({ type: 'text_start', id: 'm1:0', time: 1000 }),
      { type: 'live', blocks: [{ id: 'm1:0', text: 'Half' }] },
      fact,
    );
    apply(state, assistant('m1', [{ type: 'text', text: 'Half answer' }], stopReason), {
      type: 'live',
      blocks: [{ id: 'm1:0', text: 'Half' }],
    });
    const answers = state.items.filter((item) => item.kind === 'answer');
    assert.equal(answers.length, 1);
    assert.equal(answers[0]?.text, 'Half answer');
    assert.ok(state.items.indexOf(answers[0]!) > 0);
  }
});

test('fast answers fill saved text and old text_delta logs replay their other rows', () => {
  const state = createTranscript();
  apply(
    state,
    userEvent('r1'),
    event({ type: 'text_start', id: 'm2:0' }),
    event({ type: 'assistant_end', stopReason: 'stop' }),
    message({
      role: 'user',
      requestId: 'r1',
      content: [{ type: 'text', text: 'fast' }],
    }),
    assistant('m2', [{ type: 'text', text: 'fast answer' }]),
  );
  assert.deepEqual(
    state.items.map((item) => (item.kind === 'answer' ? [item.kind, item.text] : [item.kind])),
    [['user'], ['answer', 'fast answer']],
  );
  apply(
    state,
    userEvent('r3'),
    event({ type: 'text_delta', messageId: 'm1', delta: 'old' }),
    event({ type: 'text_delta', delta: ' answer' }),
    event({ type: 'assistant_end', stopReason: 'stop' }),
    message({
      role: 'user',
      requestId: 'r3',
      content: [{ type: 'text', text: 'old' }],
    }),
    assistant('m1', [{ type: 'text', text: 'old answer' }]),
  );
  assert.deepEqual(
    state.items.filter((item) => item.kind === 'answer').map((item) => item.text),
    ['fast answer'],
  );
  assert.ok(state.items.some((item) => item.kind === 'user' && item.text === 'old'));
});

test('several thinking and text blocks in one message fill in start order', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('go'),
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    event({ type: 'text_start', id: 'm1:1', time: 1100 }),
    event({ type: 'thinking_start', id: 'm1:2', time: 1200 }),
    event({ type: 'text_start', id: 'm1:3', time: 1300 }),
    {
      type: 'live',
      blocks: [
        { id: 'm1:0', text: 'first thought' },
        { id: 'm1:1', text: 'first text' },
        { id: 'm1:2', text: 'second thought' },
        { id: 'm1:3', text: 'second text' },
      ],
    },
  );
  apply(
    state,
    assistant('m1', [
      { type: 'thinking', thinking: 'first thought' },
      { type: 'text', text: 'first text' },
      { type: 'thinking', thinking: 'second thought' },
      { type: 'text', text: 'second text' },
    ]),
  );
  assert.deepEqual(labels(state.items), [
    ['user', 'go'],
    ['thinking', 'first thought'],
    ['answer', 'first text'],
    ['thinking', 'second thought'],
    ['answer', 'second text'],
  ]);
  assert.ok(
    rows(state.items)
      .filter((item) => item.type === 'thinking')
      .every((item) => item.status === 'done' && item.body?.text),
  );
});

test('an answer without text is not in items and late live updates do not change saved items', () => {
  const state = createTranscript();
  apply(state, event({ type: 'text_start', id: 'm1:0' }));
  assert.equal(state.items.length, 0);
  apply(state, event({ type: 'thinking_start', id: 'm1:1', time: 1000 }));
  assert.equal(state.items.length, 1);
  apply(state, event({ type: 'thinking_end', id: 'm1:1', time: 1400 }));
  assert.equal(state.items.length, 0);
  apply(
    state,
    event({ type: 'thinking_start', id: 'm2:0', time: 2000 }),
    { type: 'live', blocks: [{ id: 'm2:0', text: 'saved thought' }] },
    assistant('m2', [{ type: 'thinking', thinking: 'saved thought' }]),
    { type: 'live', blocks: [{ id: 'm2:0', text: 'stale' }] },
  );
  const thinking = rows(state.items);
  assert.deepEqual(
    thinking.map((item) => [item.preview, item.body?.text]),
    [['saved thought', 'saved thought']],
  );
});

test('live blocks fill only the items their start events created', () => {
  const state = createTranscript();
  assert.equal(
    apply(state, { type: 'live', blocks: [{ id: 'm1:0', text: 'First visible' }] }),
    false,
  );
  assert.equal(state.items.length, 0);
  apply(
    state,
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'First visible' }] },
    event({ type: 'thinking_end', id: 'm1:0', time: 1600 }),
  );
  const thinking = rows(state.items);
  assert.equal(thinking.length, 1);
  assert.equal(thinking[0]!.preview, 'First visible');
  assert.equal(thinking[0]!.status, 'done');
  assert.equal(thinking[0]!.startedAt, 1000);
  assert.equal(thinking[0]!.durationMs, 600);
});

test('error state drops live text until a saved message fills it', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('go'),
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    event({ type: 'text_start', id: 'm1:1', time: 1100 }),
    {
      type: 'live',
      blocks: [
        { id: 'm1:0', text: 'unsaved thought' },
        { id: 'm1:1', text: 'unsaved answer' },
      ],
    },
    { type: 'state', state: 'error' },
  );
  assert.deepEqual(labels(state.items), [['user', 'go']]);
  apply(state, assistant('m1', [think('saved thought'), { type: 'text', text: 'saved answer' }]));
  assert.deepEqual(labels(state.items), [
    ['user', 'go'],
    ['thinking', 'saved thought'],
    ['answer', 'saved answer'],
  ]);
});

test('killed state drops live text and fails running rows', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('go'),
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 1000 }),
    event({ type: 'text_start', id: 'm1:0', time: 1100 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'unsaved answer' }] },
  );
  assert.equal(apply(state, { type: 'state', state: 'killed' }), true);
  const tool = rows(state.items).find((item) => item.name === 'bash');
  assert.equal(tool?.status, 'failed');
  assert.equal(tool?.body?.output, 'Run failed');
  assert.equal(
    state.items.some((item) => item.kind === 'answer'),
    false,
  );
});

test('live text survives an empty live update and run end until saved', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'text_start', id: 'm1:0', time: 1000 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'answer so far' }] },
    { type: 'live', blocks: [] },
    event({ type: 'run_end', runId: 'run', stopReason: 'stop' }),
  );
  assert.deepEqual(labels(state.items), [['answer', 'answer so far']]);
  apply(state, assistant('m1', [{ type: 'text', text: 'final answer' }]));
  assert.deepEqual(labels(state.items), [['answer', 'final answer']]);
});

test('live tool calls grow their arguments in a row created by toolcall_start', () => {
  const state = createTranscript();
  apply(state, ...user('go'));
  assert.equal(
    apply(state, { type: 'live', blocks: [liveTool('m1:0', 'bash', { command: 'echo' })] }),
    false,
  );
  assert.equal(rows(state.items).length, 0);
  apply(
    state,
    event({ type: 'toolcall_start', id: 'm1:0', toolCallId: 't1', toolName: 'bash', time: 1000 }),
  );
  const tool = rows(state.items)[0]!;
  assert.equal(tool.id, 'm1:0');
  assert.equal(tool.type, 'tool');
  assert.equal(tool.name, 'bash');
  assert.equal(tool.status, 'running');
  assert.equal(tool.startedAt, 1000);
  assert.equal(tool.preview, 'echo');
  assert.deepEqual(tool.body, {
    args: [{ key: 'command', text: 'echo', format: 'text' }],
  });
  assert.equal(rowDuration(tool, 1250), 250);
  assert.equal(
    apply(state, { type: 'live', blocks: [liveTool('m1:0', 'bash', { command: 'echo' })] }),
    false,
  );
  assert.equal(
    apply(state, {
      type: 'live',
      blocks: [liveTool('m1:0', 'bash', { command: 'echo hi', timeout: 5 })],
    }),
    true,
  );
  assert.equal(state.items.length, 2);
  assert.equal(tool.preview, 'echo hi · 5');
  assert.deepEqual(tool.body, {
    args: [
      { key: 'command', text: 'echo hi', format: 'text' },
      { key: 'timeout', text: '5', format: 'pre' },
    ],
  });
});

test('reused tool call ids keep separate rows in live and replayed order', () => {
  function second(): TranscriptUpdate[] {
    return [
      event({ type: 'toolcall_start', id: 'm2:0', toolCallId: 't1', toolName: 'edit', time: 2000 }),
      { type: 'live', blocks: [liveTool('m2:0', 'edit', { path: 'a.ts' })] },
      assistant('m2', [call('t1', 'edit', { path: 'a.ts' })], 'toolUse'),
      event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'edit', time: 2100 }),
      event({
        type: 'tool_execution_end',
        toolCallId: 't1',
        toolName: 'edit',
        isError: false,
        time: 2200,
      }),
      toolResult('t1', 'ok'),
    ];
  }
  const start = event({
    type: 'toolcall_start',
    id: 'm1:0',
    toolCallId: 't1',
    toolName: 'bash',
    time: 1000,
  });
  const partial = {
    type: 'live' as const,
    blocks: [liveTool('m1:0', 'bash', { command: 'echo one' })],
  };
  const savedCall = [call('t1', 'bash', { command: 'echo one' })];
  const scenarios = [
    {
      name: 'aborted',
      updates: [
        start,
        partial,
        event({ type: 'assistant_end', stopReason: 'aborted', time: 1300 }),
        event({ type: 'run_end', runId: 'r1', stopReason: 'aborted', time: 1400 }),
        assistant('m1', savedCall, 'aborted'),
      ],
      first: ['bash', 'echo one', 'Not run', 'failed', 400, 'command=echo one'],
    },
    {
      name: 'saved then cancelled before execution',
      updates: [
        start,
        partial,
        assistant('m1', savedCall, 'toolUse'),
        event({ type: 'assistant_end', stopReason: 'toolUse', time: 1300 }),
        event({ type: 'cancel', runId: 'r1' }),
        event({ type: 'run_end', runId: 'r1', stopReason: 'aborted', time: 1400 }),
      ],
      first: ['bash', 'echo one', 'Run failed', 'failed', 400, 'command=echo one'],
    },
    {
      name: 'killed while streaming',
      updates: [start, partial, event({ type: 'error', runId: 'r1', time: 1300 })],
      first: ['bash', '', 'Run failed', 'failed', 300, undefined],
    },
    {
      name: 'finished normally',
      updates: [
        start,
        partial,
        assistant('m1', savedCall, 'toolUse'),
        event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 1100 }),
        event({
          type: 'tool_execution_end',
          toolCallId: 't1',
          toolName: 'bash',
          isError: false,
          time: 1200,
        }),
        toolResult('t1', 'one'),
        { type: 'live', blocks: [liveTool('m1:0', 'bash', { command: 'stale' })] },
      ],
      first: ['bash', 'echo one', 'one', 'done', 100, 'command=echo one'],
    },
  ];
  for (const { name, updates, first } of scenarios) {
    const all = [...updates, ...second()];
    for (const order of ['live', 'events then messages']) {
      const list =
        order === 'live'
          ? all
          : [
              ...all.filter((update) => update.type === 'event'),
              ...all.filter((update) => update.type === 'message'),
            ];
      const state = createTranscript();
      apply(state, ...list);
      const tools = rows(state.items).filter((item) => item.type === 'tool');
      assert.deepEqual(
        tools.map((tool) => [
          tool.name,
          tool.preview,
          tool.body?.output,
          tool.status,
          tool.durationMs,
          tool.body?.args?.map((arg) => `${arg.key}=${arg.text}`).join(','),
        ]),
        [first, ['edit', 'a.ts', 'ok', 'done', 100, 'path=a.ts']],
        `${name} (${order})`,
      );
    }
  }
});

test('replay order matches live order for thinking around tools and text', () => {
  const userEvent = event({ type: 'user', requestId: 'request-1' });
  const userMessage = message({
    role: 'user',
    requestId: 'request-1',
    content: [{ type: 'text', text: 'go' }],
  });
  const thinkingOne = [
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    event({ type: 'thinking_end', id: 'm1:0', time: 1100 }),
  ];
  const tool = [
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 1200 }),
    event({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', time: 1300 }),
  ];
  const firstSaved = assistant(
    'm1',
    [think('First thought'), call('t1', 'bash', { command: 'echo hi' })],
    'toolUse',
  );
  const result = toolResult('t1', 'hi');
  const thinkingTwo = [
    event({ type: 'thinking_start', id: 'm2:0', time: 1400 }),
    event({ type: 'thinking_end', id: 'm2:0', time: 1500 }),
  ];
  const text = [
    event({ type: 'text_start', id: 'm2:1', time: 1600 }),
    event({ type: 'assistant_end', stopReason: 'stop' }),
  ];
  const secondSaved = assistant('m2', [think('Second thought'), { type: 'text', text: 'Done' }]);
  const live = createTranscript();
  apply(
    live,
    userEvent,
    userMessage,
    ...thinkingOne,
    { type: 'live', blocks: [{ id: 'm1:0', text: 'First thought' }] },
    ...tool,
    firstSaved,
    result,
    ...thinkingTwo,
    { type: 'live', blocks: [{ id: 'm2:0', text: 'Second thought' }] },
    ...text,
    secondSaved,
  );
  const replay = createTranscript();
  apply(
    replay,
    userEvent,
    ...thinkingOne,
    ...tool,
    ...thinkingTwo,
    ...text,
    userMessage,
    firstSaved,
    result,
    secondSaved,
  );
  function normalize(list: readonly ChatItem[]) {
    return list.map((item) =>
      item.kind === 'row'
        ? [
            item.kind,
            item.name,
            item.preview,
            item.status,
            item.body,
            item.startedAt,
            item.durationMs,
          ]
        : [item.kind, item.text],
    );
  }
  assert.deepEqual(normalize(live.items), normalize(replay.items));
  assert.deepEqual(labels(live.items), [
    ['user', 'go'],
    ['thinking', 'First thought'],
    ['bash', 'echo hi'],
    ['thinking', 'Second thought'],
    ['answer', 'Done'],
  ]);
});

test('aborted and error turns skip saved tool calls and show no thinking without a row', () => {
  for (const stopReason of ['aborted', 'error']) {
    const state = createTranscript();
    apply(
      state,
      ...user('go'),
      event({ type: 'tool_execution_start', toolCallId: 'stopped', toolName: 'bash' }),
      message({
        role: 'assistant',
        id: 'm1',
        content: [
          { type: 'thinking', thinking: `Saved ${stopReason} thinking` },
          { type: 'toolCall', id: 'stopped', name: 'other', arguments: { command: 'secret' } },
        ],
        stopReason,
      }),
    );
    const tool = state.items.find((item) => item.kind === 'row' && item.type === 'tool');
    assert.ok(tool && tool.kind === 'row');
    assert.equal(tool.name, 'bash');
    assert.equal(tool.body, undefined);
    assert.equal(tool.preview, '');
    assert.deepEqual(
      rows(state.items).filter((item) => item.type === 'thinking'),
      [],
    );
  }
});

test('live answers stay separate by block id and saved messages add no thinking without a row', () => {
  const state = createTranscript();
  apply(
    state,
    userEvent('r1'),
    event({ type: 'text_start', id: 'm1:1' }),
    { type: 'live', blocks: [{ id: 'm1:1', text: 'same answer' }] },
    event({ type: 'assistant_end', stopReason: 'stop' }),
    userEvent('r2'),
    event({ type: 'text_start', id: 'm2:1' }),
    { type: 'live', blocks: [{ id: 'm2:1', text: 'same answer' }] },
    event({ type: 'assistant_end', stopReason: 'stop' }),
    message({ role: 'user', requestId: 'r1', content: [{ type: 'text', text: 'first' }] }),
    assistant('m1', [think('thought one'), { type: 'text', text: 'same answer' }]),
    message({ role: 'user', requestId: 'r2', content: [{ type: 'text', text: 'second' }] }),
    assistant('m2', [think('thought two'), { type: 'text', text: 'same answer' }]),
  );
  assert.deepEqual(labels(state.items), [
    ['user', 'first'],
    ['answer', 'same answer'],
    ['user', 'second'],
    ['answer', 'same answer'],
  ]);
});

test('old sessions without message ids or thinking events keep messages and tool rows', () => {
  const state = createTranscript();
  apply(
    state,
    userEvent('r1'),
    event({ type: 'assistant_end', stopReason: 'stop' }),
    userEvent('r2'),
    event({ type: 'assistant_end', stopReason: 'stop' }),
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash' }),
    event({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash' }),
    userMessage('r1', [{ type: 'text', text: 'first' }]),
    assistant(undefined, [think('old thought'), call('t1', 'bash', { command: 'echo hi' })]),
    userMessage('r2', [{ type: 'text', text: 'second' }]),
    assistant(undefined, [think('new thought'), { type: 'text', text: 'two' }]),
    toolResult('t1', 'hi'),
  );
  assert.deepEqual(
    state.items.map((item) =>
      item.kind === 'row' ? [item.kind, item.name, item.preview] : [item.kind, item.text],
    ),
    [
      ['user', 'first'],
      ['user', 'second'],
      ['row', 'bash', 'echo hi'],
    ],
  );
  assert.equal(rows(state.items).find((item) => item.type === 'tool')?.body?.output, 'hi');
  assert.ok(!rows(state.items).some((item) => item.type === 'thinking'));
});

test('notices update by id, including title changes, while same titles stay separate', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'notice', id: 'n1', title: 'Compaction', text: 'first', state: 'running' }),
    event({ type: 'notice', id: 'n2', title: 'Compaction', text: 'second', state: 'running' }),
    event({
      type: 'notice',
      id: 'n1',
      title: 'Preparing',
      text: 'first running',
      state: 'running',
    }),
    event({ type: 'notice', id: 'n2', title: 'Compaction', text: 'second done', state: 'done' }),
    event({ type: 'notice', id: 'n1', title: 'Refreshed', text: 'first done', state: 'done' }),
  );
  const notices = rows(state.items);
  assert.equal(notices.length, 2);
  assert.deepEqual(
    notices.map((item) => [item.name, item.preview, item.status, item.body]),
    [
      ['refreshed', 'first done', 'done', { text: 'first done' }],
      ['compaction', 'second done', 'done', { text: 'second done' }],
    ],
  );
});

test('legacy notices without ids each get their own row and never fail', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'notice', title: 'compaction', text: 'first', state: 'running' }),
    event({ type: 'notice', title: 'compaction', text: 'second', state: 'running' }),
    event({ type: 'notice', title: 'compaction', text: 'finished', state: 'done' }),
    event({ type: 'notice', title: 'compaction', text: 'broken', state: 'failed' }),
    event({ type: 'run_start', runId: 'next' }),
    event({ type: 'error', message: 'boom' }),
  );
  const notices = rows(state.items).filter(
    (item) => item.name === 'compaction' || item.name === 'error',
  );
  assert.equal(notices.length, 5);
  assert.deepEqual(
    notices.map((item) => [item.preview, item.status]),
    [
      ['first', 'done'],
      ['second', 'done'],
      ['finished', 'done'],
      ['broken', 'failed'],
      ['boom', 'failed'],
    ],
  );
});

test('clear and reconnect keep answers paired by id', () => {
  const updates = [
    userEvent('r1'),
    event({ type: 'text_start', id: 'm1:0' }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'same' }] },
    event({ type: 'assistant_end', stopReason: 'stop' }),
    event({ type: 'clear' }),
    userEvent('r2'),
    event({ type: 'thinking_start', id: 'm3:0', time: 1000 }),
    event({ type: 'thinking_end', id: 'm3:0', time: 1200 }),
    event({ type: 'text_start', id: 'm3:1' }),
    { type: 'live', blocks: [{ id: 'm3:1', text: 'same' }] },
    event({ type: 'assistant_end', stopReason: 'stop' }),
    message({
      role: 'user',
      requestId: 'r2',
      content: [{ type: 'text', text: 'second' }],
    }),
    message({
      role: 'assistant',
      id: 'm3',
      content: [
        { type: 'thinking', thinking: 'after clear' },
        { type: 'text', text: 'same' },
      ],
      stopReason: 'stop',
    }),
  ];
  const live = createTranscript();
  apply(live, ...updates);
  assert.deepEqual(labels(live.items), [
    ['answer', 'same'],
    ['divider', '[cleared]'],
    ['user', 'second'],
    ['thinking', 'after clear'],
    ['answer', 'same'],
  ]);
});

test('queued prompts are the last shared rows and unchanged queues are ignored', () => {
  const state = createTranscript();
  const prompts = [{ id: 'p1', text: '  queued\n prompt  ' }];
  assert.equal(apply(state, { type: 'queued', prompts }), true);
  assert.equal(apply(state, { type: 'queued', prompts }), false);
  const queued = rows(state.items).filter((row) => row.type === 'queued');
  assert.deepEqual(
    queued.map((row) => [row.id, row.name, row.status, row.preview, row.body]),
    [['user:p1', '', 'queued', 'queued prompt', { text: '  queued\n prompt' }]],
  );
  const queuedId = queued[0]?.id;
  assert.equal(queuedId, userItemId('p1'));
  apply(state, { type: 'queued', prompts: [] });
  assert.equal(state.items.length, 0);

  const event = userEvent('p1');
  const message = userMessage('p1', [{ type: 'text', text: '  queued\n prompt  ' }]);
  for (const order of ['event-first', 'message-first'] as const) {
    const ordered = createTranscript();
    apply(ordered, { type: 'queued', prompts });
    const updates = order === 'event-first' ? [event, message] : [message, event];
    for (const [index, update] of updates.entries()) {
      assert.equal(apply(ordered, update), true, `${order} update ${index}`);
      assert.equal(ordered.items.length, 1, `${order} update ${index}`);
      if (index === 0) {
        assert.equal(ordered.items[0]?.kind, 'row');
        assert.equal(ordered.items[0]?.kind === 'row' && ordered.items[0].type, 'queued');
      } else {
        assert.equal(ordered.items[0]?.id, queuedId);
        assert.deepEqual(labels(ordered.items), [['user', '  queued\n prompt  ']]);
      }
    }
    assert.equal(apply(ordered, { type: 'queued', prompts: [] }), false);
  }
});

test('invented agent, tool, notice and report reason pass through unchanged', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('**zorp**\n\nbody', { sender: { id: 'acme-42', reason: 'puzzled' } }),
    ...user('[worker missing]'),
    ...user('failed body', { sender: { id: 'acme-42', reason: 'error' } }),
    ...user('do this', { sender: { id: 'parent-1' } }),
    message({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'toolCall', id: 'z', name: 'frobnicate', arguments: { value: 'x' } }],
    }),
    event({ type: 'tool_execution_start', toolCallId: 'z', toolName: 'frobnicate' }),
    event({ type: 'tool_execution_end', toolCallId: 'z', toolName: 'frobnicate' }),
    event({ type: 'notice', title: 'quux', text: 'invented notice', state: 'failed' }),
    event({ type: 'notice', title: 'cache miss', text: 'cache skipped', state: 'done' }),
  );
  const report = state.items.find((item) => item.kind === 'user' && item.sender?.id === 'acme-42');
  assert.ok(report && report.kind === 'user');
  assert.equal(report.sender?.reason, 'puzzled');
  assert.equal(report.text, '**zorp**\n\nbody');
  const parent = state.items.find((item) => item.kind === 'user' && item.sender?.id === 'parent-1');
  assert.ok(parent && parent.kind === 'user');
  assert.equal(parent.sender?.reason, undefined);
  assert.equal(parent.text, 'do this');
  const sessions = new Map([
    ['acme-42', { agent: 'zorp-agent' }],
    ['parent-1', { agent: 'orchestrator' }],
  ]);
  function agentOf(id: string) {
    return sessions.get(id)?.agent;
  }
  assert.equal(senderName(report.sender, agentOf), 'zorp-agent');
  assert.equal(senderName(parent.sender, agentOf), 'orchestrator');
  assert.equal(
    senderName(report.sender, () => undefined),
    'worker',
  );
  assert.equal(
    senderName(parent.sender, () => undefined),
    'parent',
  );
  assert.equal(senderName(undefined, agentOf), 'You');
  const pasted = state.items.find(
    (item) => item.kind === 'user' && item.text === '[worker missing]',
  );
  assert.equal(pasted?.kind === 'user' ? pasted.sender : 'missing', undefined);
  const tool = rows(state.items).find((row) => row.name === 'frobnicate')!;
  assert.equal(tool.status, 'done');
  assert.equal(tool.preview, 'x');
  assert.equal(tool.durationMs, undefined);
  assert.equal(rows(state.items).find((row) => row.name === 'quux')?.status, 'failed');
  assert.equal(rows(state.items).find((row) => row.name === 'cache miss')?.status, 'done');
});

test('typed text that only looks like a worker prefix stays a typed message', () => {
  const state = createTranscript();
  const texts = [
    '[worker acme-42] no reason',
    '[worker acme-42 stop',
    '[Worker acme-42 stop] uppercase',
    'worker acme-42 stop]',
  ];
  apply(state, ...texts.flatMap((text) => user(text)));
  const users = state.items.filter((item) => item.kind === 'user');
  assert.equal(users.length, 4);
  assert.ok(users.every((item) => item.kind === 'user' && item.sender === undefined));
  assert.deepEqual(
    users.map((item) => (item.kind === 'user' ? item.text : '')),
    texts,
  );
});

test('a tool between two thinking messages keeps each thinking with its own message', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('go'),
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'Before tool' }] },
    event({ type: 'thinking_end', id: 'm1:0', time: 1200 }),
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 1300 }),
    event({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', time: 1400 }),
    message({
      role: 'assistant',
      id: 'm1',
      content: [
        { type: 'thinking', thinking: 'Before tool' },
        { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'echo one' } },
      ],
      stopReason: 'toolUse',
    }),
    message({ role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'one' }] }),
    event({ type: 'thinking_start', id: 'm2:0', time: 1500 }),
    { type: 'live', blocks: [{ id: 'm2:0', text: 'After tool' }] },
    event({ type: 'thinking_end', id: 'm2:0', time: 1700 }),
    event({ type: 'text_start', id: 'm2:1' }),
    event({ type: 'assistant_end', stopReason: 'stop' }),
    message({
      role: 'assistant',
      id: 'm2',
      content: [
        { type: 'thinking', thinking: 'After tool' },
        { type: 'text', text: 'Done' },
      ],
      stopReason: 'stop',
    }),
  );
  assert.deepEqual(
    state.items.map((item) =>
      item.kind === 'row' ? [item.type, item.preview, item.durationMs] : [item.kind, item.text],
    ),
    [
      ['user', 'go'],
      ['thinking', 'Before tool', 200],
      ['tool', 'echo one', 100],
      ['thinking', 'After tool', 200],
      ['answer', 'Done'],
    ],
  );
  assert.deepEqual(
    rows(state.items)
      .filter((item) => item.type === 'thinking')
      .map((item) => [item.startedAt, item.durationMs]),
    [
      [1000, 200],
      [1500, 200],
    ],
  );
  const before = state.items.slice();
  apply(state, event({ type: 'thinking_start', id: 'm3:0', time: 1800 }), {
    type: 'live',
    blocks: [{ id: 'm3:0', text: 'Live extension of the answer' }],
  });
  assert.equal(state.items.length, before.length + 1);
  for (const item of before) assert.ok(state.items.includes(item));
  assert.equal(rows(state.items).at(-1)?.preview, 'Live extension of the answer');
});

test('saved thinking fills its row and keeps its timing across orders and stop states', () => {
  const saved = message({
    role: 'assistant',
    id: 'm1',
    content: [think('Saved thought')],
    stopReason: 'stop',
  });
  for (const updates of [
    [
      event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
      event({ type: 'thinking_end', id: 'm1:0', time: 1400 }),
      { type: 'state', state: 'error' },
      saved,
    ],
    [
      { type: 'state', state: 'error' },
      event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
      event({ type: 'thinking_end', id: 'm1:0', time: 1400 }),
      saved,
    ],
  ]) {
    const state = createTranscript();
    apply(state, ...updates);
    const thinking = rows(state.items).filter((item) => item.type === 'thinking');
    assert.equal(thinking.length, 1);
    assert.equal(thinking[0]!.preview, 'Saved thought');
    assert.equal(thinking[0]!.status, 'done');
    assert.equal(thinking[0]!.startedAt, 1000);
    assert.equal(thinking[0]!.durationMs, 400);
  }
  for (const [stop, durationMs, stoppedRows] of [
    [
      (state: Transcript) => apply(state, event({ type: 'run_end', runId: 'r1', time: 3000 })),
      2000,
      1,
    ],
    [(state: Transcript) => apply(state, { type: 'state', state: 'error' }), undefined, 0],
  ] as const) {
    const state = createTranscript();
    apply(
      state,
      ...user('go'),
      event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
      { type: 'live', blocks: [{ id: 'm1:0', text: 'Think' }] },
      event({ type: 'text_start', id: 'm1:1' }),
      event({ type: 'assistant_end', stopReason: 'stop' }),
    );
    stop(state);
    const stopped = rows(state.items).filter((item) => item.type === 'thinking');
    assert.equal(stopped.length, stoppedRows);
    if (stopped.length) {
      assert.equal(stopped[0]!.status, 'failed');
      assert.equal(stopped[0]!.startedAt, 1000);
      assert.equal(stopped[0]!.durationMs, durationMs);
    }
    apply(
      state,
      message({
        role: 'assistant',
        id: 'm1',
        content: [think('Think'), { type: 'text', text: 'answer' }],
        stopReason: 'stop',
      }),
    );
    const list = rows(state.items).filter((item) => item.type === 'thinking');
    assert.equal(list.length, 1);
    assert.equal(list[0]!.status, 'done');
    assert.equal(list[0]!.preview, 'Think');
    assert.equal(list[0]!.startedAt, 1000);
    assert.equal(list[0]!.durationMs, durationMs);
  }
});

test('empty and redacted thinking stays hidden in every order', () => {
  for (const block of [
    { type: 'thinking', thinking: '   ' },
    { type: 'thinking', thinking: 'secret', redacted: true },
  ]) {
    const saved = assistant('m1', [block]);
    for (const updates of [
      [
        event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
        event({ type: 'thinking_end', id: 'm1:0', time: 1400 }),
        saved,
      ],
      [
        saved,
        event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
        event({ type: 'thinking_end', id: 'm1:0', time: 1400 }),
      ],
    ]) {
      const state = createTranscript();
      apply(state, ...updates);
      assert.deepEqual(
        rows(state.items).filter((item) => item.type === 'thinking'),
        [],
      );
    }
  }
  const start = event({ type: 'thinking_start', id: 'm1:0', time: 1000 });
  const end = event({ type: 'thinking_end', id: 'm1:0', time: 1400 });
  const variants = [
    [start, end],
    [...user('go'), start, end, event({ type: 'clear', time: 2000 })],
    [start, event({ type: 'clear', time: 2000 })],
    [start, end, { type: 'state', state: 'error' }],
    [{ type: 'state', state: 'error' }, start, end],
    [start, { type: 'state', state: 'error' }],
    [
      start,
      end,
      event({ type: 'cancel', time: 1800 }),
      event({ type: 'run_end', runId: 'r1', stopReason: 'aborted', time: 1900 }),
    ],
  ];
  for (const updates of variants) {
    const state = createTranscript();
    apply(state, ...updates);
    assert.deepEqual(
      rows(state.items).filter((item) => item.type === 'thinking'),
      [],
    );
  }
  const visible = createTranscript();
  apply(
    visible,
    event({ type: 'thinking_start', id: 'm2:2', time: 1000 }),
    event({ type: 'thinking_end', id: 'm2:2', time: 1400 }),
    assistant('m2', [
      { type: 'thinking', thinking: 'secret', redacted: true },
      { type: 'thinking', thinking: '   ' },
      think('Visible thought'),
    ]),
  );
  const visibleRows = rows(visible.items).filter((item) => item.type === 'thinking');
  assert.equal(visibleRows.length, 1);
  assert.equal(visibleRows[0]!.preview, 'Visible thought');
  assert.deepEqual(visibleRows[0]!.body, { text: 'Visible thought' });
});

test('opening mid-run while a saved message and its thinking file exist shows one row', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('go'),
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    event({ type: 'thinking_end', id: 'm1:0', time: 1600 }),
    message({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'thinking', thinking: 'Tool thought' }],
      stopReason: 'toolUse',
    }),
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash' }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'Tool thought' }] },
  );
  const thinking = rows(state.items).filter((item) => item.type === 'thinking');
  assert.equal(thinking.length, 1);
  assert.equal(thinking[0]!.preview, 'Tool thought');
  assert.equal(thinking[0]!.status, 'done');
  assert.equal(thinking[0]!.durationMs, 600);
  assert.deepEqual(labels(state.items), [
    ['user', 'go'],
    ['thinking', 'Tool thought'],
    ['bash', ''],
  ]);
});

test('two messages with identical thinking keep separate rows', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('one'),
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'Same thought' }] },
    event({ type: 'thinking_end', id: 'm1:0', time: 1100 }),
    message({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'thinking', thinking: 'Same thought' }],
      stopReason: 'stop',
    }),
    ...user('two'),
    event({ type: 'thinking_start', id: 'm2:0', time: 2000 }),
    { type: 'live', blocks: [{ id: 'm2:0', text: 'Same thought' }] },
    event({ type: 'thinking_end', id: 'm2:0', time: 2100 }),
    message({
      role: 'assistant',
      id: 'm2',
      content: [{ type: 'thinking', thinking: 'Same thought' }],
      stopReason: 'stop',
    }),
  );
  const thinking = rows(state.items).filter((item) => item.type === 'thinking');
  assert.equal(thinking.length, 2);
  assert.deepEqual(
    thinking.map((item) => item.preview),
    ['Same thought', 'Same thought'],
  );
  assert.notEqual(thinking[0]!.id, thinking[1]!.id);
});

test('running tools show arguments but no output placeholder', () => {
  const state = createTranscript();
  apply(
    state,
    message({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'echo hi' } }],
    }),
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash' }),
  );
  const tool = rows(state.items)[0]!;
  assert.equal(tool.status, 'running');
  assert.deepEqual(tool.body, { args: [{ key: 'command', text: 'echo hi', format: 'text' }] });
});

test('a tool result without an end event finishes the tool', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 1000 }),
    message({
      role: 'toolResult',
      toolCallId: 't1',
      content: [{ type: 'text', text: 'ok' }],
      durationMs: 300,
    }),
  );
  const tool = rows(state.items)[0]!;
  assert.equal(tool.status, 'done');
  assert.equal(tool.durationMs, 300);
  assert.equal(tool.body?.output, 'ok');
  assert.equal(rowDuration(tool, 999999), 300);
});

test('opening in the middle of a run counts from each start time', () => {
  const state = createTranscript();
  apply(
    state,
    { type: 'state', state: 'running' },
    ...user('go', { time: 1000 }),
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 2000 }),
    event({
      type: 'notice',
      id: 'n1',
      title: 'compaction',
      text: 'reading',
      state: 'running',
      time: 2200,
    }),
    event({ type: 'thinking_start', id: 'm1:0', time: 2500 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'working' }] },
  );
  const list = rows(state.items);
  const tool = list.find((item) => item.type === 'tool')!;
  const notice = list.find((item) => item.type === 'notice')!;
  const thinking = list.find((item) => item.type === 'thinking')!;
  assert.deepEqual([tool.status, tool.startedAt, tool.durationMs], ['running', 2000, undefined]);
  assert.deepEqual(
    [notice.status, notice.startedAt, notice.durationMs],
    ['running', 2200, undefined],
  );
  assert.deepEqual(
    [thinking.status, thinking.startedAt, thinking.durationMs],
    ['running', 2500, undefined],
  );
  const now = 4500;
  assert.equal(rowDuration(tool, now), 2500);
  assert.equal(rowDuration(notice, now), 2300);
  assert.equal(rowDuration(thinking, now), 2000);
});

test('a late non-running state does not fail a just-started tool; error state stops the session', () => {
  const state = createTranscript();
  apply(
    state,
    { type: 'state', state: 'idle' },
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 1000 }),
    event({ type: 'notice', id: 'n1', title: 'Compaction', text: 'working', state: 'running' }),
    { type: 'queued', prompts: [{ id: 'q1', text: 'later' }] },
  );
  assert.equal(apply(state, { type: 'state', state: 'idle' }), false);
  assert.equal(rows(state.items).find((item) => item.name === 'bash')?.status, 'running');
  assert.equal(apply(state, { type: 'state', state: 'error' }), true);
  const visible = rows(state.items);
  assert.ok(visible.filter((row) => row.type !== 'queued').every((row) => row.status === 'failed'));
  const tool = visible.find((item) => item.name === 'bash')!;
  assert.equal(tool.body?.output, 'Run failed');
  assert.equal(rowDuration(tool, 999999), undefined);
  assert.equal(rows(state.items).find((row) => row.type === 'queued')?.status, 'queued');
});

test('a run end stops unfinished rows without touching queued prompts', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 1000 }),
    { type: 'queued', prompts: [{ id: 'q1', text: 'later' }] },
    event({ type: 'run_end', runId: 'r1', time: 1500 }),
  );
  const tool = rows(state.items).find((item) => item.name === 'bash')!;
  assert.equal(tool.status, 'failed');
  assert.equal(tool.durationMs, 500);
  assert.equal(rows(state.items).find((row) => row.type === 'queued')?.status, 'queued');
});

test('several thinking blocks keep their own order and duration', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('go'),
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'first' }] },
    event({ type: 'thinking_end', id: 'm1:0', time: 1080 }),
    event({ type: 'thinking_start', id: 'm1:1', time: 1080 }),
    {
      type: 'live',
      blocks: [
        { id: 'm1:0', text: 'first' },
        { id: 'm1:1', text: 'second' },
      ],
    },
    event({ type: 'thinking_end', id: 'm1:1', time: 1080 }),
    event({ type: 'text_start', id: 'm1:2' }),
    event({ type: 'assistant_end', stopReason: 'stop' }),
    message({
      role: 'assistant',
      id: 'm1',
      content: [
        { type: 'thinking', thinking: 'first' },
        { type: 'thinking', thinking: 'second' },
        { type: 'text', text: 'answer' },
      ],
      stopReason: 'stop',
    }),
  );
  const thoughts = rows(state.items).filter((item) => item.type === 'thinking');
  assert.deepEqual(
    thoughts.map((item) => [item.preview, item.status, item.startedAt, item.durationMs]),
    [
      ['first', 'done', 1000, 80],
      ['second', 'done', 1080, 0],
    ],
  );
  assert.equal(rowDuration(thoughts[0]!, 100000), 80);
  assert.equal(rowDuration(thoughts[1]!, 100000), 0);
});

test('notices take their time from events of their id and never guess without them', () => {
  const state = createTranscript();
  apply(
    state,
    event({
      type: 'notice',
      id: 'n1',
      title: 'compaction',
      text: 'start',
      state: 'running',
      time: 1000,
    }),
    event({
      type: 'notice',
      id: 'n1',
      title: 'compaction',
      text: 'still running',
      state: 'running',
      time: 1300,
    }),
  );
  let notice = rows(state.items).find((item) => item.name === 'compaction')!;
  assert.deepEqual(
    [notice.status, notice.startedAt, notice.durationMs],
    ['running', 1000, undefined],
  );
  assert.equal(rowDuration(notice, 1800), 800);
  apply(
    state,
    event({
      type: 'notice',
      id: 'n1',
      title: 'compaction',
      text: 'done',
      state: 'done',
      time: 2500,
    }),
    event({
      type: 'notice',
      id: 'n2',
      title: 'retry',
      text: 'waiting',
      state: 'running',
      time: 3000,
    }),
    event({ type: 'error', runId: 'r1', message: 'boom', time: 5000 }),
  );
  notice = rows(state.items).find((item) => item.name === 'compaction')!;
  assert.deepEqual([notice.status, notice.durationMs], ['done', 1500]);
  const retry = rows(state.items).find((item) => item.name === 'retry')!;
  assert.deepEqual([retry.status, retry.startedAt, retry.durationMs], ['failed', 3000, 2000]);
  const legacy = createTranscript();
  apply(
    legacy,
    event({ type: 'notice', title: 'old', text: 'running', state: 'running', time: 4000 }),
    event({ type: 'notice', title: 'direct', text: 'done', state: 'done', time: 5000 }),
  );
  const legacyRows = rows(legacy.items);
  assert.deepEqual(
    legacyRows.map((item) => [item.name, item.status, item.startedAt, item.durationMs]),
    [
      ['old', 'done', undefined, undefined],
      ['direct', 'done', undefined, undefined],
    ],
  );
  assert.equal(rowDuration(legacyRows[0]!, 9999), undefined);
});

test('clear stops running tools, notices and live thinking and resets usage', () => {
  const state = createTranscript();
  apply(
    state,
    ...user('go', { time: 1000 }),
    event({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', time: 2000 }),
    event({
      type: 'notice',
      id: 'n1',
      title: 'compaction',
      text: 'running',
      state: 'running',
      time: 2100,
    }),
    event({ type: 'thinking_start', id: 'm1:0', time: 2200 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'hmm' }] },
    event({
      type: 'assistant_end',
      stopReason: 'stop',
      usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: 160 },
      contextWindow: 1000,
    }),
    event({ type: 'clear', time: 5000 }),
    event({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'bash', time: 6000 }),
  );
  const list = rows(state.items);
  const first = list.find((item) => item.type === 'tool')!;
  const second = list.findLast((item) => item.type === 'tool')!;
  assert.deepEqual([first.status, first.startedAt, first.durationMs], ['done', 2000, 3000]);
  assert.deepEqual(
    [second.status, second.startedAt, second.durationMs],
    ['running', 6000, undefined],
  );
  assert.notEqual(first.id, second.id);
  const notice = list.find((item) => item.type === 'notice')!;
  assert.deepEqual([notice.status, notice.startedAt, notice.durationMs], ['failed', 2100, 2900]);
  const thinking = list.find((item) => item.type === 'thinking')!;
  assert.deepEqual(
    [thinking.status, thinking.startedAt, thinking.durationMs],
    ['done', 2200, 2800],
  );
  assert.ok(state.items.some((item) => item.kind === 'divider' && item.text === '[cleared]'));
  assert.deepEqual(state.usage, {});
});

test('old sessions without times, ids or durations show nothing', () => {
  const state = createTranscript();
  assert.equal(apply(state, { type: 'live', blocks: [] }), false);
  apply(
    state,
    ...user('old'),
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash' }),
    event({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash' }),
    message({ role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'ok' }] }),
    event({ type: 'notice', title: 'old', text: 'ran', state: 'running' }),
    message({
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'old saved' }],
      stopReason: 'stop',
    }),
  );
  const list = rows(state.items);
  const tool = list.find((item) => item.type === 'tool')!;
  assert.deepEqual([tool.status, tool.startedAt, tool.durationMs], ['done', undefined, undefined]);
  assert.equal(rowDuration(tool, 999999), undefined);
  for (const row of list) {
    assert.equal(row.startedAt, undefined);
    assert.equal(row.durationMs, undefined);
    assert.equal(rowDuration(row, 999999), undefined);
  }
  const notice = list.find((item) => item.type === 'notice')!;
  assert.equal(notice.status, 'done');
});

test('row time counts up while running and freezes at the recorded total', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', time: 1000 }),
  );
  let tool = rows(state.items)[0]!;
  assert.equal(rowDuration(tool, 1500), 500);
  assert.equal(rowDuration(tool, 4000), 3000);
  apply(
    state,
    event({
      type: 'tool_execution_end',
      toolCallId: 't1',
      toolName: 'bash',
      isError: false,
      time: 4250,
    }),
    message({
      role: 'toolResult',
      toolCallId: 't1',
      content: [{ type: 'text', text: 'ok' }],
      durationMs: 3200,
    }),
  );
  tool = rows(state.items)[0]!;
  assert.equal(tool.durationMs, 3200);
  assert.equal(rowDuration(tool, 9000), 3200);
});

test('row names are lowercase except tool names, including queued senders', () => {
  const state = createTranscript();
  apply(
    state,
    event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'BashTool' }),
    event({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'BashTool' }),
    event({ type: 'notice', id: 'n1', title: 'Compaction', text: 'old', state: 'done' }),
    event({ type: 'notice', title: 'Model', text: 'faux/faux-1 → faux/faux-2', state: 'done' }),
    event({ type: 'notice', title: 'Cache miss', text: 'cache skipped', state: 'done' }),
    event({ type: 'thinking_start', id: 'm1:0', time: 1000 }),
    { type: 'live', blocks: [{ id: 'm1:0', text: 'Think' }] },
    {
      type: 'queued',
      prompts: [
        { id: 'q1', text: 'one' },
        { id: 'q2', text: 'two', sender: { id: 'parent-1' } },
      ],
    },
  );
  const list = rows(state.items);
  const tool = list.find((item) => item.type === 'tool')!;
  const notices = list.filter((item) => item.type === 'notice').map((item) => item.name);
  const thinking = list.find((item) => item.type === 'thinking')!;
  assert.equal(rowName(tool), 'BashTool');
  assert.deepEqual(notices, ['compaction', 'model', 'cache miss']);
  assert.equal(thinking.name, 'thinking');
  function agentOf(id: string) {
    return id === 'parent-1' ? 'Orchestrator' : undefined;
  }
  const queued = list.filter((item) => item.type === 'queued');
  assert.deepEqual(
    queued.map((item) => [item.name, rowName(item, agentOf)]),
    [
      ['', 'you'],
      ['', 'orchestrator'],
    ],
  );
});

test('turn boundaries are messages and dividers, not rows or answers', () => {
  assert.equal(isTurnBoundary({ kind: 'user', id: 'u', text: 'hi' }), true);
  assert.equal(
    isTurnBoundary({ kind: 'user', id: 'w', text: 'report', sender: { id: 'w', reason: 'stop' } }),
    true,
  );
  assert.equal(isTurnBoundary({ kind: 'divider', id: 'd', text: '[cancelled]' }), true);
  assert.equal(
    isTurnBoundary({
      kind: 'row',
      id: 'r',
      type: 'tool',
      status: 'done',
      name: 'bash',
      preview: '',
    }),
    false,
  );
  assert.equal(isTurnBoundary({ kind: 'answer', id: 'a', text: 'done' }), false);
});

test('pasted image placeholders number and select the images to send', () => {
  const images = new Map<number, string>();
  assert.equal(addImage(images, 'first'), '[image 1]');
  assert.equal(addImage(images, 'second'), '[image 2]');
  assert.deepEqual(
    [...images],
    [
      [1, 'first'],
      [2, 'second'],
    ],
  );
  assert.equal(addImage(images, 'third'), '[image 3]');
  assert.deepEqual(imagesInText('look [image 2] and [image 3] and [image 9]', images), [
    'second',
    'third',
  ]);
  assert.deepEqual(imagesInText('look', images), []);
});

test('user message is the only source of text, sender and images in either order', () => {
  const file = `${'a'.repeat(64)}.png`;
  const image = { type: 'image', data: 'AAAA', mimeType: 'image/png', file };
  const sender = { id: 'parent-1' };
  const afterEvent = createTranscript();
  apply(
    afterEvent,
    userEvent('r1'),
    userMessage('r1', [{ type: 'text', text: 'look' }, image], sender),
  );
  const afterUser = afterEvent.items[0];
  assert.ok(afterUser?.kind === 'user');
  assert.equal(afterUser.text, 'look');
  assert.deepEqual(afterUser.sender, sender);
  assert.deepEqual(afterUser.images, [{ mimeType: 'image/png', file, data: 'AAAA' }]);

  const waiting = createTranscript();
  apply(waiting, userEvent('r2'));
  assert.equal(waiting.items.length, 0);

  const beforeEvent = createTranscript();
  apply(beforeEvent, userMessage('r3', [{ type: 'text', text: 'look' }, image], sender));
  assert.equal(beforeEvent.items.length, 0);
  apply(beforeEvent, userEvent('r3'));
  const beforeUser = beforeEvent.items[0];
  assert.ok(beforeUser?.kind === 'user');
  assert.equal(beforeUser.text, 'look');
  assert.deepEqual(beforeUser.sender, sender);
  assert.deepEqual(beforeUser.images, [{ mimeType: 'image/png', file, data: 'AAAA' }]);

  const stable = createTranscript();
  apply(stable, userEvent('r4'), userMessage('r4', [{ type: 'text', text: 'look' }]));
  const id = stable.items[0]?.id;
  apply(stable, userMessage('r4', [{ type: 'text', text: 'changed' }, image]));
  assert.equal(stable.items[0]?.id, id);
  assert.equal(stable.items[0]?.kind === 'user' ? stable.items[0].text : '', 'changed');
});

test('saved user message with empty text and a sender stays visible', () => {
  const state = createTranscript();
  apply(
    state,
    userEvent('empty'),
    userMessage('empty', [{ type: 'text', text: '' }], { id: 'worker-1', reason: 'stop' }),
  );
  assert.deepEqual(labels(state.items), [['user', '']]);
  const user = state.items[0];
  assert.ok(user?.kind === 'user');
  assert.deepEqual(user.sender, { id: 'worker-1', reason: 'stop' });
});

test('user message text joins text blocks and accepts string content', () => {
  const blocks = createTranscript();
  apply(
    blocks,
    userEvent('blocks'),
    userMessage('blocks', [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ]),
  );
  assert.deepEqual(labels(blocks.items), [['user', 'first\nsecond']]);

  const string = createTranscript();
  apply(string, userEvent('string'), userMessage('string', 'plain string'));
  assert.deepEqual(labels(string.items), [['user', 'plain string']]);
});

test('old user events with text and sender are ignored and saved messages supply content', () => {
  const state = createTranscript();
  apply(
    state,
    event({
      type: 'user',
      requestId: 'old',
      text: 'event text',
      sender: { id: 'worker-1', reason: 'stop' },
    }),
  );
  assert.equal(state.items.length, 0);
  apply(state, userMessage('old', [{ type: 'text', text: 'message text' }]));
  const user = state.items[0];
  assert.ok(user?.kind === 'user');
  assert.equal(user.text, 'message text');
  assert.equal(user.sender, undefined);

  const reopened = createTranscript();
  apply(reopened, event({ type: 'user', requestId: 'old', text: 'old' }), event({ type: 'clear' }));
  assert.deepEqual(labels(reopened.items), [['divider', '[cleared]']]);
});

test('user images keep structured data and tool results keep missing image notes', () => {
  const state = createTranscript();
  apply(
    state,
    userEvent('r1'),
    userMessage('r1', [
      { type: 'text', text: 'look' },
      { type: 'text', text: '[image no longer available]' },
    ]),
    event({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash' }),
    event({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'bash' }),
    message({
      role: 'toolResult',
      toolCallId: 'call',
      content: [
        { type: 'text', text: 'output' },
        { type: 'image', data: null, mimeType: 'image/png', file: `${'b'.repeat(64)}.png` },
        { type: 'text', text: '[image no longer available]' },
      ],
    }),
  );
  const user = state.items.find((item) => item.kind === 'user');
  assert.ok(user?.kind === 'user');
  assert.equal(user.text, 'look\n[image no longer available]');
  assert.equal(user.images, undefined);

  const missingBefore = createTranscript();
  apply(
    missingBefore,
    userMessage('m', [
      { type: 'text', text: 'look' },
      { type: 'text', text: '[image no longer available]' },
    ]),
    userEvent('m'),
  );
  const missingUser = missingBefore.items.find((item) => item.kind === 'user');
  assert.ok(missingUser?.kind === 'user');
  assert.equal(missingUser.text, 'look\n[image no longer available]');
  assert.equal(missingUser.images, undefined);
  const tool = rows(state.items).find((item) => item.type === 'tool');
  assert.equal(tool?.body?.output, 'output\n[image no longer available]');
  assert.deepEqual(tool?.images, [
    { mimeType: 'image/png', file: `${'b'.repeat(64)}.png`, data: null },
  ]);

  const imagesOnly = createTranscript();
  apply(
    imagesOnly,
    event({ type: 'tool_execution_start', toolCallId: 'only', toolName: 'bash' }),
    event({ type: 'tool_execution_end', toolCallId: 'only', toolName: 'bash' }),
    message({
      role: 'toolResult',
      toolCallId: 'only',
      content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
    }),
  );
  const row = rows(imagesOnly.items).find((item) => item.type === 'tool');
  assert.equal(row?.body, undefined);
  assert.deepEqual(row?.images, [{ mimeType: 'image/png', data: 'AAAA' }]);
});

test('image blocks pass through unchanged as facts', () => {
  const cases = [
    { mimeType: 'image/png\x1b[2J\x1b]52;c;leak\x07', data: 'AAAA' },
    { mimeType: 'image/svg+xml', data: 'AAAA' },
    { mimeType: 'image/png', data: 'AAAA\x1b\\\x1b]52;c;leak\x07' },
    { mimeType: 'image/png', data: 'AAAA', file: '../escape.png' },
    { mimeType: 'image/png', data: null },
    { mimeType: 'image/png', data: 'A'.repeat(1_000_000) + '!' },
  ];
  for (const image of cases) {
    const state = createTranscript();
    apply(
      state,
      userEvent('r'),
      userMessage('r', [
        { type: 'text', text: 'look' },
        { type: 'image', ...image },
      ]),
    );
    const user = state.items.find((item) => item.kind === 'user');
    assert.ok(user?.kind === 'user');
    assert.deepEqual(user.images, [image]);
  }
});

test('clear resets user requests before a later event fills them', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'AAAA' };
  const cleared = createTranscript();
  apply(
    cleared,
    userEvent('old'),
    userMessage('old', [{ type: 'text', text: 'old' }]),
    userMessage('next', [{ type: 'text', text: 'from before clear' }, image]),
    event({ type: 'clear' }),
  );
  assert.deepEqual(labels(cleared.items), [
    ['user', 'old'],
    ['divider', '[cleared]'],
  ]);
  apply(cleared, userEvent('next'));
  assert.deepEqual(labels(cleared.items), [
    ['user', 'old'],
    ['divider', '[cleared]'],
  ]);
  apply(cleared, userMessage('next', [{ type: 'text', text: 'look' }]));
  assert.deepEqual(labels(cleared.items), [
    ['user', 'old'],
    ['divider', '[cleared]'],
    ['user', 'look'],
  ]);
  const last = cleared.items.at(-1);
  assert.equal(last?.kind === 'user' ? last.images : null, undefined);
});

test('tool row preview puts a description first and separates arguments', () => {
  const state = createTranscript();
  apply(
    state,
    assistant('m1', [
      call('described', 'bash', { command: 'npm test', description: 'Run the tests' }),
      call('worker', 'worker', {
        agent: 'researcher',
        description: 'Check standards',
        task: 'Research how agents work',
      }),
      call('empty', 'bash', { command: 'npm test', description: '  ' }),
      call('missing', 'bash', { command: 'npm test', cwd: '/tmp' }),
      call('null', 'bash', { command: 'npm test', description: null }),
    ]),
  );
  const tools = rows(state.items);
  assert.deepEqual(
    tools.map((tool) => tool.preview),
    [
      'Run the tests · npm test',
      'Check standards · researcher · Research how agents work',
      'npm test',
      'npm test · /tmp',
      'npm test',
    ],
  );
  assert.deepEqual(tools[0]!.body?.args, [
    { key: 'description', text: 'Run the tests', format: 'text' },
    { key: 'command', text: 'npm test', format: 'text' },
  ]);
  assert.deepEqual(
    tools[1]!.body?.args?.map((part) => part.key),
    ['description', 'agent', 'task'],
  );
});

test('tool row preview and thinking preview cut at 640 code points with an ellipsis', () => {
  function preview(command: string) {
    const state = createTranscript();
    apply(state, assistant('m1', [call('t', 'bash', { command })]));
    return rows(state.items)[0]!.preview;
  }
  assert.equal(preview('a'.repeat(640)), 'a'.repeat(640));
  assert.equal(preview('a'.repeat(641)), `${'a'.repeat(639)}…`);
  const emoji = preview(`${'a'.repeat(638)}😀zz`);
  assert.equal(emoji, `${'a'.repeat(638)}😀…`);
  assert.equal(Array.from(emoji).length, 640);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji));

  function thought(value: string) {
    const state = createTranscript();
    apply(state, event({ type: 'thinking_start', id: 'm1:0' }), {
      type: 'live',
      blocks: [{ id: 'm1:0', text: value }],
    });
    return rows(state.items)[0]!.preview;
  }
  assert.equal(thought('t'.repeat(640)), 't'.repeat(640));
  assert.equal(thought('t'.repeat(641)), `${'t'.repeat(639)}…`);
  assert.equal(thought(`${'a'.repeat(638)}😀zz`), `${'a'.repeat(638)}😀…`);
});

test('usage meter rounds percentages and picks context and cache tones at their thresholds', () => {
  assert.deepEqual(usageMeter({ tokens: 70.49, window: 100 }), { percent: 70, tone: 'ok' });
  assert.deepEqual(usageMeter({ tokens: 70.5, window: 100 }), { percent: 71, tone: 'running' });
  assert.deepEqual(usageMeter({ tokens: 90.49, window: 100 }), { percent: 90, tone: 'running' });
  assert.deepEqual(usageMeter({ tokens: 90.5, window: 100 }), { percent: 91, tone: 'error' });
  assert.deepEqual(usageMeter({ ratio: 0.7449, tokens: 1 }), { percent: 74, tone: 'error' });
  assert.deepEqual(usageMeter({ ratio: 0.745, tokens: 1 }), { percent: 75, tone: 'running' });
  assert.deepEqual(usageMeter({ ratio: 0.8949, tokens: 1 }), { percent: 89, tone: 'running' });
  assert.deepEqual(usageMeter({ ratio: 0.895, tokens: 1 }), { percent: 90, tone: 'ok' });
});

test('user items derive stable ids from request ids and old messages without one add no item', () => {
  const first = createTranscript();
  apply(first, userEvent('r1'), userMessage('r1', [{ type: 'text', text: 'stable' }]));
  const item = first.items.find((entry) => entry.kind === 'user');
  assert.ok(item?.kind === 'user');
  assert.equal(item.id, userItemId('r1'));

  const replay = createTranscript();
  apply(replay, userEvent('r1'), userMessage('r1', [{ type: 'text', text: 'stable' }]));
  assert.equal(replay.items.find((entry) => entry.kind === 'user')?.id, item.id);

  const old = createTranscript();
  apply(old, message({ role: 'user', content: [{ type: 'text', text: 'old message' }] }));
  assert.equal(old.items.length, 0);
});
