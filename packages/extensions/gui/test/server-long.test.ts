import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import test from 'node:test';

import { openStream, request, startGui } from '../../../../test/support/gui.ts';
import { localHome, until } from '../../../../test/support/home.ts';

interface Update {
  type: string;
  event?: {
    type: string;
    id?: string;
    requestId?: string;
    text?: string;
    [key: string]: unknown;
  };
  message?: {
    role: string;
    requestId?: string;
    toolCallId?: string;
    content?: unknown;
  };
}

function textOf(content: unknown) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (block) => block && typeof block === 'object' && (block as { type?: string }).type === 'text',
    )
    .map((block) => (block as { text?: string }).text ?? '')
    .join('');
}

function buildLongSession(h: ReturnType<typeof localHome>, id: string) {
  const events: unknown[] = [];
  const messages: unknown[] = [];
  const at = Date.now() - 1000;
  const largeText = `Result output\n${'0123456789 abcdefghij\n'.repeat(2400)}`;
  let largeResults = 0;
  for (let turn = 0; turn < 250; turn++) {
    const user = `Turn ${turn}: ${turn % 4 === 0 ? 'A long request with detail. '.repeat(12) : 'short request'}`;
    const assistant =
      turn % 3 === 0
        ? `## Answer ${turn}\n\n**bold** and \`inline\`\n\n- one\n- two\n\n${'paragraph text '.repeat(20)}`
        : `Answer ${turn}.`;
    const callId = `call-${turn}`;
    const toolName = turn % 2 === 0 ? 'bash' : 'read_file';
    const args =
      toolName === 'bash' ? { command: `node --test case-${turn}` } : { path: `file-${turn}.ts` };
    const isLarge = turn % 3 === 0;
    const isError = turn % 17 === 0;
    if (isLarge && !isError) largeResults++;
    const result = isError ? `Failed ${turn}` : isLarge ? largeText : `ok ${turn}`;
    events.push(
      { type: 'user', requestId: `req-${turn}` },
      { type: 'run_start', runId: `run-${turn}` },
      { type: 'tool_execution_start', toolName, toolCallId: callId },
      {
        type: 'tool_execution_end',
        toolName,
        toolCallId: callId,
        isError,
        ...(isError ? { error: result } : {}),
      },
      { type: 'text_start', id: `answer-${turn}:0` },
      { type: 'assistant_end', stopReason: 'stop' },
      { type: 'run_end', runId: `run-${turn}`, stopReason: 'stop' },
    );
    messages.push(
      {
        role: 'user',
        requestId: `req-${turn}`,
        content: [{ type: 'text', text: user }],
        timestamp: at,
      },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: callId, name: toolName, arguments: args }],
        api: 'faux',
        provider: 'faux',
        model: 'faux-1',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {} },
        stopReason: 'toolUse',
        timestamp: at,
      },
      {
        role: 'toolResult',
        toolCallId: callId,
        toolName,
        content: [{ type: 'text', text: result }],
        isError,
        timestamp: at,
        durationMs: 10,
      },
      {
        role: 'assistant',
        id: `answer-${turn}`,
        content: [{ type: 'text', text: assistant }],
        api: 'faux',
        provider: 'faux',
        model: 'faux-1',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {} },
        stopReason: 'stop',
        timestamp: at,
      },
    );
  }
  // Final turn with 12 consecutive tool calls.
  events.push({ type: 'user', requestId: 'final' });
  messages.push({
    role: 'user',
    requestId: 'final',
    content: [{ type: 'text', text: 'Final verification' }],
    timestamp: at,
  });
  events.push({ type: 'run_start', runId: 'final' });
  for (let index = 0; index < 12; index++) {
    const callId = `final-${index}`;
    events.push(
      { type: 'tool_execution_start', toolName: 'bash', toolCallId: callId },
      {
        type: 'tool_execution_end',
        toolName: 'bash',
        toolCallId: callId,
        isError: index === 2,
        ...(index === 2 ? { error: 'final failed' } : {}),
      },
    );
    messages.push({
      role: 'toolResult',
      toolCallId: callId,
      toolName: 'bash',
      content: [{ type: 'text', text: `final result ${index}` }],
      isError: index === 2,
      timestamp: at,
      durationMs: 1,
    });
  }
  const finalText = `## Final\n\n${'all checks passed. '.repeat(12)}\nLONG-END-MARKER`;
  events.push(
    { type: 'text_start', id: 'final-answer:0' },
    { type: 'assistant_end', stopReason: 'stop' },
    { type: 'run_end', runId: 'final', stopReason: 'stop' },
  );
  messages.push(
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'final-0', name: 'bash', arguments: { command: 'node --test' } },
      ],
      api: 'faux',
      provider: 'faux',
      model: 'faux-1',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {} },
      stopReason: 'toolUse',
      timestamp: at,
    },
    {
      role: 'assistant',
      id: 'final-answer',
      content: [{ type: 'text', text: finalText }],
      api: 'faux',
      provider: 'faux',
      model: 'faux-1',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {} },
      stopReason: 'stop',
      timestamp: at,
    },
  );
  writeFileSync(
    h.path(id, 'events.jsonl'),
    events
      .map((event, index) => JSON.stringify({ seq: index + 1, ...(event as object) }))
      .join('\n') + '\n',
  );
  writeFileSync(
    h.path(id, 'messages.jsonl'),
    messages.map((message) => JSON.stringify(message)).join('\n') + '\n',
  );
  writeFileSync(h.path(id, 'status.json'), JSON.stringify({ state: 'idle' }));
  return { events, messages, largeResults, largeText };
}

test('long transcript replays every message, tool call and large result in order', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const { messages, largeResults, largeText } = buildLongSession(h, id);
  assert.ok(messages.length >= 1000);
  assert.ok(largeResults >= 70);

  const gui = await startGui(t, h.env, [id]);
  const stream = await openStream(gui.port, `/api/stream?id=${id}&token=${gui.token}`);
  try {
    await until(
      () =>
        stream.messages.filter((raw) => (raw as Update).type === 'message').length >=
        messages.length,
      20000,
    );
    const updates = stream.messages as Update[];
    const deliveredMessages = updates.filter((update) => update.type === 'message');
    assert.equal(deliveredMessages.length, messages.length);
    const byCall = new Map<string, string>();
    for (const update of deliveredMessages) {
      if (update.message?.role !== 'toolResult') continue;
      byCall.set(update.message.toolCallId ?? '', textOf(update.message.content));
    }
    assert.equal([...byCall.values()].filter((text) => text === largeText).length, largeResults);

    const userText = new Map(
      deliveredMessages
        .filter((update) => update.message?.role === 'user')
        .map((update) => [update.message?.requestId ?? '', textOf(update.message?.content)]),
    );
    const answers = new Map(
      deliveredMessages
        .filter((update) => update.message?.role === 'assistant')
        .map((update) => [
          `${(update.message as { id?: string }).id ?? ''}:0`,
          textOf(update.message?.content),
        ]),
    );
    const rendered: { role: string; text: string }[] = [];
    let answer = '';
    for (const update of updates) {
      if (update.type !== 'event' || !update.event) continue;
      const event = update.event;
      if (event.type === 'text_start') {
        answer = answers.get(event.id ?? '') ?? '';
        continue;
      }
      if (event.type !== 'notice' && answer) {
        rendered.push({ role: 'assistant', text: answer });
        answer = '';
      }
      if (event.type === 'user')
        rendered.push({ role: 'user', text: userText.get(event.requestId ?? '') ?? '' });
    }
    const expected = (messages as { role: string; content: unknown }[])
      .filter(
        (message) =>
          message.role === 'user' ||
          (message.role === 'assistant' && textOf(message.content).trim()),
      )
      .map((message) => ({ role: message.role, text: textOf(message.content) }));
    assert.deepEqual(rendered, expected);
  } finally {
    stream.close();
  }
});

test('slow SSE clients finish receiving the whole replay', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const { messages } = buildLongSession(h, id);
  const gui = await startGui(t, h.env, [id]);
  let paused = false;
  const result = await new Promise<number>((resolve, reject) => {
    let buffer = '';
    let received = 0;
    let closed = false;
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: gui.port,
        path: `/api/stream?id=${id}&token=${gui.token}`,
        method: 'GET',
        headers: { host: `127.0.0.1:${gui.port}` },
        setHost: false,
        agent: false,
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let index = buffer.indexOf('\n\n');
          while (index >= 0) {
            const block = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            index = buffer.indexOf('\n\n');
            const data = block.split('\n').find((line) => line.startsWith('data: '));
            if (!data) continue;
            try {
              if ((JSON.parse(data.slice(6)) as Update).type === 'message') received++;
            } catch {}
          }
          if (!paused) {
            paused = true;
            res.pause();
            setTimeout(() => res.resume(), 300);
          }
          if (received >= messages.length && !closed) {
            closed = true;
            req.destroy();
            resolve(received);
          }
        });
        res.on('end', () => {
          if (!closed) resolve(received);
        });
      },
    );
    req.on('error', (error) => {
      if (!closed) reject(error);
    });
    req.end();
  });
  assert.equal(result, messages.length);
  const config = await request(gui.port, '/api/config', {
    headers: { 'x-slopq-token': gui.token },
  });
  assert.equal(config.status, 200);
});
