import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createSlopq } from '../packages/cli/src/api.ts';
import type { TranscriptUpdate } from '../packages/cli/src/session.ts';
import type { SessionEvent, SessionMessage } from '../packages/cli/src/session.ts';
import { createTranscript, type RowItem } from '../packages/cli/src/transcript.ts';
import { localHome, until } from './support/home.ts';

const runnerFixture = new URL('./support/runner-fixture.ts', import.meta.url).href;
const pi = import.meta.resolve('@earendil-works/pi-ai');

function eventsOf(updates: TranscriptUpdate[]) {
  return updates.flatMap((update) => (update.type === 'event' ? [update.event] : []));
}

function messagesOf(updates: TranscriptUpdate[]) {
  return updates.flatMap((update) => (update.type === 'message' ? [update.message] : []));
}

function scriptedProvider({
  id,
  reasoning = false,
  blocks,
  gate,
  error,
}: {
  id: string;
  reasoning?: boolean;
  blocks: (
    | { type: 'text'; parts: readonly string[] }
    | {
        type: 'thinking';
        text: string;
        redacted?: boolean;
        signature?: string;
        delayMs?: number;
      }
  )[];
  gate?: string;
  error?: { message: string; delayMs: number };
}) {
  return `import { existsSync } from 'node:fs';
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
} from ${JSON.stringify(pi)};
const timer = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const model = {
  id: 'one',
  name: 'one',
  api: 'faux',
  provider: ${JSON.stringify(id)},
  baseUrl: 'http://localhost:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: ${reasoning},
  contextWindow: 1000,
  maxTokens: 100,
};
const specs = ${JSON.stringify(blocks)};
const gate = ${JSON.stringify(gate ?? null)};
const failure = ${JSON.stringify(error ?? null)};
const blocks = specs.map((spec) => {
  if (spec.type === 'text') return fauxText(spec.parts.join(''));
  const block = fauxThinking(spec.text);
  if (spec.signature) block.thinkingSignature = spec.signature;
  if (spec.redacted) block.redacted = true;
  return block;
});
function stream(_model, _context, options) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(async () => {
    const final = fauxAssistantMessage(blocks, {
      stopReason: failure ? 'error' : 'stop',
      ...(failure ? { errorMessage: failure.message } : {}),
      timestamp: Date.now(),
    });
    const partial = { ...final, content: [], stopReason: 'pending' };
    stream.push({ type: 'start', partial: structuredClone(partial) });
    function aborted() {
      const message = {
        ...partial,
        stopReason: 'aborted',
        errorMessage: 'Request was aborted',
        timestamp: Date.now(),
      };
      stream.push({ type: 'error', reason: 'aborted', error: message });
      stream.end(message);
    }
    async function waitGate() {
      while (gate && existsSync(gate) && !options?.signal?.aborted) await timer(10);
    }
    for (const [index, spec] of specs.entries()) {
      if (spec.type === 'thinking') {
        partial.content.push({ ...blocks[index], thinking: '' });
        stream.push({
          type: 'thinking_start',
          contentIndex: index,
          partial: structuredClone(partial),
        });
        partial.content[index].thinking = spec.text;
        stream.push({
          type: 'thinking_delta',
          contentIndex: index,
          delta: spec.text,
          partial: structuredClone(partial),
        });
        if (spec.delayMs) await timer(spec.delayMs);
        if (options?.signal?.aborted) return aborted();
        stream.push({
          type: 'thinking_end',
          contentIndex: index,
          content: spec.text,
          partial: structuredClone(partial),
        });
      } else {
        partial.content.push({ ...blocks[index], text: '' });
        stream.push({
          type: 'text_start',
          contentIndex: index,
          partial: structuredClone(partial),
        });
        for (const [partIndex, part] of spec.parts.entries()) {
          if (options?.signal?.aborted) return aborted();
          partial.content[index].text += part;
          stream.push({
            type: 'text_delta',
            contentIndex: index,
            delta: part,
            partial: structuredClone(partial),
          });
          if (partIndex < spec.parts.length - 1) await waitGate();
          if (options?.signal?.aborted) return aborted();
        }
        if (!failure) {
          stream.push({
            type: 'text_end',
            contentIndex: index,
            content: partial.content[index].text,
            partial: structuredClone(partial),
          });
        }
      }
    }
    if (options?.signal?.aborted) return aborted();
    if (failure) {
      await timer(failure.delayMs);
      if (options?.signal?.aborted) return aborted();
      stream.push({ type: 'error', reason: 'error', error: final });
      stream.end(final);
      return;
    }
    stream.push({ type: 'done', reason: 'stop', message: final });
    stream.end(final);
  });
  return stream;
}
export default (api) =>
  api.registerProvider({
    id: ${JSON.stringify(id)},
    name: ${JSON.stringify(id)},
    baseUrl: 'http://localhost:0',
    auth: { apiKey: { name: ${JSON.stringify(id)}, resolve: async () => ({ auth: { apiKey: 'x' } }) } },
    models: [model],
    getModels: () => [model],
    stream,
    streamSimple: stream,
  });`;
}

test('watch opened mid-run gets event times and thinking events', async (t) => {
  const h = localHome(t);
  h.env.NODE_OPTIONS = `--import=${runnerFixture}`;
  h.extension(
    'notice.mjs',
    `export default api => {
       api.on('beforeToolCall', (_, ctx) => {
         ctx.data.set('notice', ctx.notify({ title: 'Work', text: 'starting', state: 'running' }));
       });
       api.on('afterToolCall', (_, ctx) => {
         ctx.notify({ id: ctx.data.get('notice'), title: 'Work', text: 'done', state: 'done' });
       });
     }`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  writeFileSync(join(h.env.HOME, 'tool'), '');
  h.ok(['send', id, 'live-tool']);
  await until(() => existsSync(join(h.env.HOME, 'tool-ready')));

  const updates: TranscriptUpdate[] = [];
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().transcript(id, {
      watch: true,
      signal: controller.signal,
    })) {
      updates.push(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });

  await until(
    () =>
      updates.some(
        (update) => update.type === 'event' && update.event.type === 'tool_execution_start',
      ) &&
      updates.some((update) => update.type === 'event' && update.event.type === 'thinking_start'),
  );
  const started = eventsOf(updates);
  assert.ok(started.some((event) => event.type === 'run_start' && typeof event.time === 'number'));
  assert.ok(
    started.some(
      (event) => event.type === 'tool_execution_start' && typeof event.time === 'number',
    ),
  );
  const runningNotice = started.find(
    (event): event is SessionEvent & { type: 'notice' } =>
      event.type === 'notice' && event.state === 'running',
  );
  assert.ok(runningNotice);
  assert.ok(runningNotice.id);
  assert.equal(typeof runningNotice.time, 'number');

  rmSync(join(h.env.HOME, 'tool'));
  await h.idle(id);
  await until(() =>
    eventsOf(updates).some(
      (event) => event.type === 'notice' && event.state === 'done' && event.id === runningNotice.id,
    ),
  );
  await until(() =>
    messagesOf(updates).some(
      (message) =>
        message.role === 'assistant' &&
        Array.isArray(message.content) &&
        message.content.some((block) => block.type === 'thinking'),
    ),
  );
  await until(() => eventsOf(updates).some((event) => event.type === 'text_start'));

  const events = eventsOf(updates);
  assert.ok(events.every((event) => typeof event.time === 'number'));
  const endings = events.filter(
    (event): event is SessionEvent & { type: 'assistant_end' } => event.type === 'assistant_end',
  );
  assert.ok(endings.length >= 1);
  assert.ok(endings.every((event) => !('messageId' in event)));
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 0);
  const textStarts = events.filter(
    (event): event is SessionEvent & { type: 'text_start' } => event.type === 'text_start',
  );
  assert.ok(textStarts.length >= 1);
  assert.ok(textStarts.every((event) => /^[^:]+:\d+$/.test(event.id)));
  const saved = messagesOf(updates).find(
    (message): message is Extract<SessionMessage, { role: 'assistant' }> =>
      message.role === 'assistant' && message.content.some((block) => block.type === 'thinking'),
  );
  assert.ok(saved);
  assert.ok(saved.id);
  const block = saved.content.find((item) => item.type === 'thinking');
  assert.ok(block?.type === 'thinking');
  assert.ok(!('durationMs' in block));
  const start = events.find(
    (event): event is SessionEvent & { type: 'thinking_start' } =>
      event.type === 'thinking_start' && event.id === `${saved.id}:0`,
  );
  const end = events.find(
    (event): event is SessionEvent & { type: 'thinking_end' } =>
      event.type === 'thinking_end' && event.id === `${saved.id}:0`,
  );
  assert.ok(start && end);
  assert.ok((start.time ?? 0) > 0);
  assert.ok((end.time ?? 0) >= (start.time ?? Infinity));
  const notices = events.filter((event) => event.type === 'notice');
  assert.equal(notices.length, 2);
  assert.equal(notices[1].id, notices[0].id);
  assert.notEqual(notices[0].id, undefined);

  controller.abort();
  await watching;
});

test('several thinking blocks in one message get their own events and times', async (t) => {
  const h = localHome(t);
  h.extension(
    'slow.mjs',
    scriptedProvider({
      id: 'slow',
      reasoning: true,
      blocks: [
        { type: 'thinking', text: 'first thought', signature: 'sig-one', delayMs: 80 },
        { type: 'thinking', text: 'second thought', signature: 'sig-two' },
        { type: 'text', parts: ['ans', 'wer'] },
      ],
    }),
  );
  const id = h.ok(['new', '--model', 'slow/one']).trim();
  const state = createTranscript();
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().transcript(id, {
      watch: true,
      signal: controller.signal,
    })) {
      state.apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  h.ok(['send', id, 'go']);
  await h.idle(id);
  await until(() => {
    const rows = state.items.filter(
      (item): item is RowItem => item.kind === 'row' && item.type === 'thinking',
    );
    return rows.length === 2 && rows.every((item) => item.status !== 'running');
  });
  const rows = state.items.filter(
    (item): item is RowItem => item.kind === 'row' && item.type === 'thinking',
  );
  assert.deepEqual(
    rows.map((item) => [item.preview, item.status]),
    [
      ['first thought', 'done'],
      ['second thought', 'done'],
    ],
  );
  assert.ok((rows[0]?.durationMs ?? 0) >= 50);
  assert.ok((rows[0]?.durationMs ?? 0) > (rows[1]?.durationMs ?? 0));
  controller.abort();
  await watching;

  const events = h.events(id);
  assert.ok(events.every((event) => typeof event.time === 'number'));
  const ending = events.find(
    (event): event is SessionEvent & { type: 'assistant_end' } => event.type === 'assistant_end',
  );
  assert.ok(ending);
  assert.ok(!('messageId' in ending));
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 0);
  const saved = h
    .messages(id)
    .find(
      (message): message is Extract<SessionMessage, { role: 'assistant' }> =>
        message.role === 'assistant',
    );
  assert.ok(saved?.id);
  const messageId = saved.id;
  assert.deepEqual(
    events
      .filter(
        (event): event is SessionEvent & { type: 'text_start' } => event.type === 'text_start',
      )
      .map((event) => event.id),
    [`${messageId}:2`],
  );
  const thinking = saved.content.filter((block) => block.type === 'thinking');
  assert.equal(thinking.length, 2);
  assert.equal(thinking[0].thinkingSignature, 'sig-one');
  assert.equal(thinking[1].thinkingSignature, 'sig-two');
  for (const block of thinking) assert.ok(!('durationMs' in block));
  const starts = events.filter(
    (event): event is SessionEvent & { type: 'thinking_start' } => event.type === 'thinking_start',
  );
  const ends = events.filter(
    (event): event is SessionEvent & { type: 'thinking_end' } => event.type === 'thinking_end',
  );
  assert.deepEqual(
    starts.map((event) => event.id),
    [`${messageId}:0`, `${messageId}:1`],
  );
  assert.deepEqual(
    ends.map((event) => event.id),
    [`${messageId}:0`, `${messageId}:1`],
  );
  const durations = starts.map((event, index) => (ends[index]?.time ?? 0) - (event.time ?? 0));
  assert.ok(durations[0]! >= 50, `first duration ${durations[0]}`);
  assert.ok(durations[0]! > durations[1]!);
});

test('messages are saved before removing their inbox request and before assistant_end', async (t) => {
  const h = localHome(t);
  h.fake();
  h.preload(`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const append = fs.appendFileSync;
fs.appendFileSync = function (path, data, ...rest) {
  if (typeof path === 'string' && path.endsWith('/events.jsonl') && typeof data === 'string') {
    const event = JSON.parse(data);
    if (event.type === 'assistant_end') {
      const messages = fs.readFileSync(path.replace(/events\\.jsonl$/, 'messages.jsonl'), 'utf8');
      const last = messages.trimEnd().split('\\n').at(-1);
      if (!last || JSON.parse(last).role !== 'assistant')
        throw new Error('assistant_end written before its message');
    }
  }
  return append.call(this, path, data, ...rest);
};
const unlink = fs.unlinkSync;
fs.unlinkSync = function (path) {
  if (typeof path === 'string' && path.includes('/inbox/')) {
    const requestId = path.slice(path.lastIndexOf('/') + 1);
    const messages = fs.readFileSync(path.slice(0, path.indexOf('/inbox/')) + '/messages.jsonl', 'utf8');
    if (!messages.includes('"requestId":"' + requestId + '"'))
      throw new Error('inbox removed before its message was saved');
  }
  return unlink.call(this, path);
};
syncBuiltinESMExports();`);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.ok(['send', id, 'hello']);
  await until(
    () =>
      h.json(id, 'status').state === 'error' ||
      h.events(id).some((event) => event.type === 'assistant_end'),
  );
  const status = h.json(id, 'status');
  assert.notEqual(status.state, 'error', status.state === 'error' ? String(status.message) : '');
  await h.idle(id);
  assert.ok(h.events(id).some((event) => event.type === 'assistant_end'));
});

test('interrupt during thinking clears live text and settles the row', async (t) => {
  const h = localHome(t);
  h.env.NODE_OPTIONS = `--import=${runnerFixture}`;
  writeFileSync(join(h.env.HOME, 'hold-thinking_delta-0'), '');
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const state = createTranscript();
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().transcript(id, {
      watch: true,
      signal: controller.signal,
    })) {
      state.apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  h.ok(['send', id, 'live-replace']);
  await until(() => existsSync(join(h.env.HOME, 'thinking_delta-0-ready')));
  await until(
    () =>
      state.items.some(
        (item): item is RowItem =>
          item.kind === 'row' && item.type === 'thinking' && item.status === 'running',
      ) && existsSync(h.path(id, 'live.json')),
  );
  const live = JSON.parse(readFileSync(h.path(id, 'live.json'), 'utf8')) as {
    runId: string;
    blocks: { id: string; text: string }[];
  };
  assert.ok(live.blocks.length > 0);
  assert.ok(live.blocks.every((block) => typeof block.id === 'string' && block.text.length > 0));
  h.ok(['interrupt', id]);
  await until(() => state.items.some((item) => item.kind === 'divider'));
  rmSync(join(h.env.HOME, 'hold-thinking_delta-0'));
  await h.idle(id);
  await until(() =>
    state.items.some(
      (item): item is RowItem =>
        item.kind === 'row' && item.type === 'thinking' && item.status !== 'running',
    ),
  );
  const rows = state.items.filter(
    (item): item is RowItem => item.kind === 'row' && item.type === 'thinking',
  );
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((item) => item.status !== 'running'));
  assert.ok(!existsSync(h.path(id, 'live.json')));
  assert.ok(h.events(id).some((event) => event.type === 'interrupt'));
});

test('redacted and empty thinking blocks emit no thinking events', async (t) => {
  const h = localHome(t);
  h.extension(
    'partial.mjs',
    scriptedProvider({
      id: 'partial',
      reasoning: true,
      blocks: [
        { type: 'thinking', text: 'secret', redacted: true },
        { type: 'thinking', text: '   ' },
        { type: 'thinking', text: 'visible' },
        { type: 'text', parts: ['answer'] },
      ],
    }),
  );
  const id = h.ok(['new', '--model', 'partial/one']).trim();
  h.ok(['send', id, 'go']);
  await h.idle(id);
  const events = h.events(id);
  const message = h
    .messages(id)
    .find(
      (entry): entry is Extract<SessionMessage, { role: 'assistant' }> =>
        entry.role === 'assistant',
    );
  assert.ok(message?.id);
  assert.deepEqual(
    events
      .filter((event) => event.type === 'thinking_start' || event.type === 'thinking_end')
      .map((event) => [event.type, event.id]),
    [
      ['thinking_start', `${message.id}:2`],
      ['thinking_end', `${message.id}:2`],
    ],
  );
  assert.deepEqual(
    events
      .filter(
        (event): event is SessionEvent & { type: 'text_start' } => event.type === 'text_start',
      )
      .map((event) => event.id),
    [`${message.id}:3`],
  );
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 0);
});

test('opening mid-answer shows the live text so far then the saved answer once', async (t) => {
  const h = localHome(t);
  const gate = join(h.env.HOME, 'answer-gate');
  writeFileSync(gate, '');
  h.extension(
    'slowtext.mjs',
    scriptedProvider({
      id: 'slowtext',
      gate,
      blocks: [{ type: 'text', parts: ['the quick brown fox ', 'jumps over the lazy dog'] }],
    }),
  );
  const id = h.ok(['new', '--model', 'slowtext/one']).trim();
  const state = createTranscript();
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().transcript(id, {
      watch: true,
      signal: controller.signal,
    })) {
      state.apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  const answer = 'the quick brown fox jumps over the lazy dog';
  h.ok(['send', id, answer]);
  await until(() => existsSync(h.path(id, 'live.json')));
  await until(() =>
    state.items.some((item) => item.kind === 'answer' && item.text === 'the quick brown fox '),
  );
  const partial = state.items.find((item) => item.kind === 'answer');
  assert.ok(partial?.kind === 'answer');
  const index = state.items.indexOf(partial);
  const partialId = partial.id;
  assert.ok(partial.text.length < answer.length, `partial ${partial.text}`);
  assert.equal(state.items.filter((item) => item.kind === 'answer').length, 1);

  rmSync(gate);
  await h.idle(id);
  await until(() => state.items.some((item) => item.kind === 'answer' && item.text === answer));
  const answers = state.items.filter((item) => item.kind === 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].id, partialId);
  assert.equal(state.items.indexOf(answers[0]), index);
  assert.equal(existsSync(h.path(id, 'live.json')), false);
  const events = h.events(id);
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 0);
  const saved = h.messages(id).find((message) => message.role === 'assistant');
  assert.ok(saved?.id);
  assert.deepEqual(
    events.filter((event) => event.type === 'text_start').map((event) => event.id),
    [`${saved.id}:0`],
  );
  const ending = events.find((event) => event.type === 'assistant_end');
  assert.ok(ending && !('messageId' in ending));
});

test('interrupt mid-answer clears live blocks and keeps the saved text', async (t) => {
  const h = localHome(t);
  const gate = join(h.env.HOME, 'interrupt-gate');
  writeFileSync(gate, '');
  h.extension(
    'slowtext.mjs',
    scriptedProvider({
      id: 'slowtext',
      gate,
      blocks: [{ type: 'text', parts: ['the quick brown fox ', 'jumps over the lazy dog'] }],
    }),
  );
  const id = h.ok(['new', '--model', 'slowtext/one']).trim();
  const state = createTranscript();
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().transcript(id, {
      watch: true,
      signal: controller.signal,
    })) {
      state.apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  h.ok(['send', id, 'go']);
  await until(() => existsSync(h.path(id, 'live.json')));
  await until(() =>
    state.items.some((item) => item.kind === 'answer' && item.text === 'the quick brown fox '),
  );
  h.ok(['interrupt', id]);
  await until(() => h.events(id).some((event) => event.type === 'interrupt'));
  await until(() => !existsSync(h.path(id, 'live.json')));
  await h.idle(id);
  await until(() => state.items.some((item) => item.kind === 'divider'));
  const saved = h.messages(id).find((message) => message.role === 'assistant');
  assert.ok(saved);
  assert.equal(saved.stopReason, 'aborted');
  const savedText = saved.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('');
  assert.ok(savedText.length > 0);
  await until(() => state.items.some((item) => item.kind === 'answer' && item.text === savedText));
  const answers = state.items.filter((item) => item.kind === 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].text, savedText);
  assert.ok(
    state.items.indexOf(answers[0]) < state.items.findIndex((item) => item.kind === 'divider'),
  );
});

test('error mid-answer clears live blocks and keeps the saved text', async (t) => {
  const h = localHome(t);
  h.extension(
    'half-error.mjs',
    scriptedProvider({
      id: 'half',
      blocks: [{ type: 'text', parts: ['half answer'] }],
      error: { message: 'failed midway', delayMs: 250 },
    }),
  );
  const id = h.ok(['new', '--model', 'half/one']).trim();
  const state = createTranscript();
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().transcript(id, {
      watch: true,
      signal: controller.signal,
    })) {
      state.apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  h.ok(['send', id, 'go']);
  await until(() => existsSync(h.path(id, 'live.json')));
  await until(() =>
    state.items.some((item) => item.kind === 'answer' && item.text === 'half answer'),
  );
  await h.idle(id);
  await until(() => state.items.some((item) => item.kind === 'row' && item.name === 'error'));
  const saved = h.messages(id).find((message) => message.role === 'assistant');
  assert.ok(saved?.id);
  assert.equal(saved.stopReason, 'error');
  const answers = state.items.filter((item) => item.kind === 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].text, 'half answer');
  assert.equal(existsSync(h.path(id, 'live.json')), false);
  const events = h.events(id);
  assert.ok(events.some((event) => event.type === 'error' && event.message === 'failed midway'));
  assert.deepEqual(
    events.filter((event) => event.type === 'text_start').map((event) => event.id),
    [`${saved.id}:0`],
  );
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 0);
});

test('a very fast answer appears once without a live file', async (t) => {
  const h = localHome(t);
  h.env.NODE_OPTIONS = `--import=${runnerFixture}`;
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const state = createTranscript();
  const controller = new AbortController();
  const watching = (async () => {
    for await (const update of createSlopq().transcript(id, {
      watch: true,
      signal: controller.signal,
    })) {
      state.apply(update);
    }
  })().catch(() => {});
  t.after(async () => {
    controller.abort();
    await watching;
  });
  h.ok(['send', id, 'instant']);
  await h.idle(id);
  await until(() => state.items.some((item) => item.kind === 'answer' && item.text === 'instant'));
  const answers = state.items.filter((item) => item.kind === 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].text, 'instant');
  assert.equal(existsSync(h.path(id, 'live.json')), false);
  const events = h.events(id);
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 0);
  const saved = h.messages(id).find((message) => message.role === 'assistant');
  assert.ok(saved?.id);
  assert.deepEqual(
    events.filter((event) => event.type === 'text_start').map((event) => event.id),
    [`${saved.id}:0`],
  );
});
