import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import { type RunResult, type SessionResult, slopq } from '../packages/cli/src/index.ts';
import { home, localHome, writeAgent } from './support/home.ts';
import { assistantUsage, lines } from './support/transcript-fixture.ts';

const oneCall = {
  input: 1,
  output: 2,
  cacheRead: 3,
  cacheWrite: 4,
  totalTokens: 10,
  cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
};

const twoCalls = {
  input: 2,
  output: 4,
  cacheRead: 6,
  cacheWrite: 8,
  totalTokens: 20,
  cost: { input: 0.2, output: 0.4, cacheRead: 0.6, cacheWrite: 0.8, total: 2 },
};

function priced(h: ReturnType<typeof home>) {
  const pi = import.meta.resolve('@earendil-works/pi-ai');
  h.extension(
    'priced.mjs',
    `import {
       contentText,
       createAssistantMessageEventStream,
       fauxAssistantMessage,
       fauxProvider,
       fauxToolCall,
     } from '${pi}';
     const faux = fauxProvider({ provider: 'priced', models: [{ id: 'one' }] });
     const respond = ({ messages }) => {
       faux.appendResponses([respond]);
       const last = messages.at(-1);
       const text = last && 'content' in last ? contentText(last.content) : '';
       if (last?.role === 'toolResult') return fauxAssistantMessage('tool done');
       if (text === 'tool') {
         return fauxAssistantMessage(fauxToolCall('bash', { command: 'true' }), {
           stopReason: 'toolUse',
         });
       }
       if (text === 'length') return fauxAssistantMessage('cut off', { stopReason: 'length' });
       if (text === 'fail') {
         return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'boom' });
       }
       return fauxAssistantMessage('answer:' + text);
     };
     faux.setResponses([respond]);
     const usage = ${JSON.stringify(oneCall)};
     const priced = (message) => ({ ...message, usage });
     const wrap = (stream) => (model, context, options) => {
       const source = stream(model, context, options);
       const out = createAssistantMessageEventStream();
       (async () => {
         for await (const event of source) {
           if ('partial' in event) out.push({ ...event, partial: priced(event.partial) });
           else if (event.type === 'done') out.push({ ...event, message: priced(event.message) });
           else if (event.type === 'error') out.push({ ...event, error: priced(event.error) });
           else out.push(event);
         }
         out.end();
       })();
       return out;
     };
     export default api => api.registerProvider({
       ...faux.provider,
       stream: wrap(faux.provider.stream),
       streamSimple: wrap(faux.provider.streamSimple),
     });`,
  );
  writeAgent(h.env.HOME, 'tester', '---\ntools: [bash]\n---\nTest.');
  h.settings({ retry: { maxRetries: 0 } });
  return h;
}

test('run --json reports the answer, stop reason, model and summed usage', (t) => {
  const h = priced(home(t));
  const output = h.ok(['run', '--json', '--agent', 'tester', '--model', 'priced/one', 'tool']);
  assert.equal(output.trimEnd().split('\n').length, 1);
  const result = JSON.parse(output) as RunResult;
  assert.deepEqual(result, {
    text: 'tool done',
    stopReason: 'stop',
    model: 'priced/one',
    usage: twoCalls,
  });
  assert.equal('id' in result, false);

  const length = JSON.parse(
    h.ok(['run', '--json', '--model', 'priced/one', 'length']),
  ) as RunResult;
  assert.deepEqual(length, {
    text: 'cut off',
    stopReason: 'length',
    model: 'priced/one',
    usage: oneCall,
  });

  assert.equal(h.ok(['run', '--agent', 'tester', '--model', 'priced/one', 'tool']), 'tool done\n');
  assert.equal(h.ok(['run', '--model', 'priced/one', 'length']), 'cut off\n');
  assert.equal(h.ok(['run', '--model', 'priced/one', 'ask']), 'answer:ask\n');
  assert.match(h.fail(['run', '--json', '--model', 'priced/one', 'fail']), /boom/);
});

test('result --json sums only the last run and keeps plain output unchanged', async (t) => {
  const h = priced(home(t));
  const id = h.ok(['new', '--agent', 'tester', '--model', 'priced/one']).trim();
  h.ok(['send', id, 'tool']);
  await h.idle(id);
  const first = JSON.parse(h.ok(['result', id, '--json'])) as SessionResult;
  assert.deepEqual(first, {
    text: 'tool done',
    stopReason: 'stop',
    model: 'priced/one',
    usage: twoCalls,
    id,
  });
  assert.equal(h.ok(['result', id]), 'tool done\n');

  h.ok(['send', id, 'length']);
  await h.idle(id);
  const second = JSON.parse(h.ok(['result', id, '--json'])) as SessionResult;
  assert.deepEqual(second, {
    text: 'cut off',
    stopReason: 'length',
    model: 'priced/one',
    usage: oneCall,
    id,
  });
  assert.equal(h.ok(['result', id]), 'cut off\n');

  const empty = h.ok(['new', '--model', 'priced/one']).trim();
  assert.match(h.fail(['result', empty, '--json']), /No final answer/);
});

test('result --json keeps the last completed run usage when a later run starts', async (t) => {
  const h = priced(home(t));
  const id = h.ok(['new', '--agent', 'tester', '--model', 'priced/one']).trim();
  h.ok(['send', id, 'tool']);
  await h.idle(id);
  appendFileSync(
    h.path(id, 'events.jsonl'),
    `${JSON.stringify({ seq: 999, type: 'run_start', runId: 'later' })}\n`,
  );
  const result = JSON.parse(h.ok(['result', id, '--json'])) as SessionResult;
  assert.deepEqual(result, {
    text: 'tool done',
    stopReason: 'stop',
    model: 'priced/one',
    usage: twoCalls,
    id,
  });
});

function oldAnswer(text: string) {
  return { ...assistantUsage(1000), content: [{ type: 'text' as const, text }] };
}

test('result --json omits usage for an old answer with no run events', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writeFileSync(h.path(id, 'messages.jsonl'), lines(oldAnswer('old answer')));
  assert.equal(h.ok(['result', id]), 'old answer\n');
  const result = JSON.parse(h.ok(['result', id, '--json'])) as SessionResult;
  assert.deepEqual(result, {
    text: 'old answer',
    stopReason: 'stop',
    model: 'faux/faux-1',
    id,
  });
  assert.equal('usage' in result, false);
});

test('result --json omits usage when the last completed run has no recorded usage', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writeFileSync(h.path(id, 'messages.jsonl'), lines(oldAnswer('old answer')));
  writeFileSync(
    h.path(id, 'events.jsonl'),
    lines(
      { type: 'run_start', runId: 'old' },
      { type: 'assistant_end', stopReason: 'stop' },
      { type: 'run_end', runId: 'old', stopReason: 'stop' },
    ),
  );
  assert.equal(h.ok(['result', id]), 'old answer\n');
  const result = JSON.parse(h.ok(['result', id, '--json'])) as SessionResult;
  assert.deepEqual(result, {
    text: 'old answer',
    stopReason: 'stop',
    model: 'faux/faux-1',
    id,
  });
  assert.equal('usage' in result, false);
});

test('result --json uses the new run when an earlier run has no recorded usage', async (t) => {
  const h = localHome(t);
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  writeFileSync(h.path(id, 'messages.jsonl'), lines(oldAnswer('new answer')));
  writeFileSync(
    h.path(id, 'events.jsonl'),
    lines(
      { type: 'run_start', runId: 'old' },
      { type: 'assistant_end', stopReason: 'stop' },
      { type: 'run_end', runId: 'old', stopReason: 'stop' },
      { type: 'run_start', runId: 'new' },
      { type: 'assistant_end', stopReason: 'stop', usage: oneCall },
      { type: 'run_end', runId: 'new', stopReason: 'stop' },
    ),
  );
  const result = JSON.parse(h.ok(['result', id, '--json'])) as SessionResult;
  assert.deepEqual(result, {
    text: 'new answer',
    stopReason: 'stop',
    model: 'faux/faux-1',
    usage: oneCall,
    id,
  });
});

test('the client returns answer objects', async (t) => {
  const h = priced(localHome(t));
  const run: RunResult = await slopq.run('tool', {
    agent: 'tester',
    model: 'priced/one',
    cwd: h.env.HOME,
  });
  assert.deepEqual(run, {
    text: 'tool done',
    stopReason: 'stop',
    model: 'priced/one',
    usage: twoCalls,
  });
  const ask: RunResult = await slopq.run('ask', { model: 'priced/one', cwd: h.env.HOME });
  assert.deepEqual(ask, {
    text: 'answer:ask',
    stopReason: 'stop',
    model: 'priced/one',
    usage: oneCall,
  });
  const id = await slopq.new({ agent: 'tester', model: 'priced/one', cwd: h.env.HOME });
  await slopq.send(id, 'tool');
  await slopq.wait(id);
  const result: SessionResult = await slopq.result(id);
  assert.deepEqual(result, {
    text: 'tool done',
    stopReason: 'stop',
    model: 'priced/one',
    usage: twoCalls,
    id,
  });
});
