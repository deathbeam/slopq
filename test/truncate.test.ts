import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AgentEvent, AgentToolResult } from '@earendil-works/pi-agent-core';
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from '@earendil-works/pi-ai';

import { sessionConfig } from '../src/session.ts';
import { capText, capToolResult, createOutputCollector } from '../src/truncate.ts';
import { freshAgent } from './agent.ts';
import { faux } from './faux.ts';
import { localHome } from './home.ts';

const limit = 50 * 1024;
const marker = '[output truncated]';
const suffix = `\n${marker}`;

const extension = `
import { createOutputCollector } from 'slopq';
export default api => {
  api.registerTool({
    name: 'output', description: 'Return output',
    parameters: {
      type: 'object',
      properties: { mode: { type: 'string' }, text: { type: 'string' }, second: { type: 'string' } },
      required: ['mode'], additionalProperties: false,
    },
    async execute(_, args) {
      if (args.mode === 'throw') throw new Error(args.text);
      if (args.mode === 'collector' || args.mode === 'collectorPrefix') {
        const output = createOutputCollector();
        output.write(args.text);
        return { content: [{ type: 'text', text: output.text() }], structuredContent: { kept: true } };
      }
      if (args.mode === 'blocks' || args.mode === 'hookBlocks') return {
        content: [
          { type: 'text', text: args.text },
          { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
          { type: 'text', text: args.second },
        ],
        structuredContent: { kept: true },
      };
      return {
        content: [{ type: 'text', text: args.text }],
        details: { kept: true }, structuredContent: { kept: true },
      };
    },
  });
  api.on('afterToolCall', ({ result, args }) => {
    if (args.mode === 'hookBlocks') return { content: result.content };
    if (args.mode === 'collectorPrefix') return {
      content: [{ type: 'text', text: 'Bash exited with 1\\n' + result.content[0].text }],
    };
  });
};
`;

function mockTemp(t: TestContext, path: string) {
  const mocked = t.mock.method(os, 'tmpdir', () => path);
  syncBuiltinESMExports();
  let restored = false;
  function restore() {
    if (restored) return;
    restored = true;
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  t.after(restore);
  return restore;
}

async function runOutput(t: TestContext, args: JsonObject) {
  const h = localHome(t);
  const spill = join(h.env.HOME, 'tmp');
  mkdirSync(spill);
  h.env.TMPDIR = spill;
  writeFileSync(join(h.agentDir, 'tester.md'), '---\ntools: [output]\n---\nTest');
  h.extension('output.mjs', extension);
  const events: AgentEvent[] = [];
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('output', args), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
  ]);
  const agent = await freshAgent(
    sessionConfig({ model: 'faux/faux-1', agent: 'tester', cwd: h.env.HOME }),
    (event) => {
      events.push(event);
    },
  );
  const restore = mockTemp(t, spill);
  try {
    await agent.prompt('run');
  } finally {
    restore();
  }
  const end = events.find((event) => event.type === 'tool_execution_end');
  assert.ok(end?.type === 'tool_execution_end');
  const message = agent.state.messages.find((item) => item.role === 'toolResult');
  assert.ok(message?.role === 'toolResult');
  return { end, message, spill };
}

function resultText(result: AgentToolResult<unknown>) {
  const block = result.content.find((item) => item.type === 'text');
  assert.ok(block?.type === 'text');
  return block.text;
}

function head(text: string) {
  const index = text.lastIndexOf('\n[output truncated');
  return index < 0 ? text : text.slice(0, index);
}

function keptTail(text: string) {
  const end = text.indexOf('\n');
  assert.ok(text.startsWith('[output truncated') && end >= 0, text.slice(0, 300));
  return text.slice(end + 1);
}

function savedPath(text: string) {
  const match = /\[output truncated; full output: ([^\n]+)\]/.exec(text);
  assert.ok(match, text.slice(-300));
  return match[1].replace(/; only the first 10 MiB were saved$/, '');
}

function assertSaved(text: string, fullText: string, spill: string) {
  const path = savedPath(text);
  assert.ok(isAbsolute(path));
  assert.equal(dirname(path), spill);
  assert.equal(readFileSync(path, 'utf8'), fullText);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(Buffer.byteLength(head(text)) <= limit);
  return path;
}

function tempHome(t: TestContext) {
  const h = localHome(t);
  const spill = join(h.env.HOME, 'tmp');
  mkdirSync(spill);
  h.env.TMPDIR = spill;
  mockTemp(t, spill);
  return { ...h, spill };
}

test('collector keeps limit text and appends the plain marker', () => {
  const exact = createOutputCollector();
  assert.equal(exact.write('x'.repeat(limit)), true);
  assert.equal(exact.truncated, false);
  assert.equal(exact.text(), 'x'.repeat(limit));

  const over = createOutputCollector();
  assert.equal(over.write('x'.repeat(limit + 1)), false);
  assert.equal(over.truncated, true);
  assert.equal(over.write('discarded'), false);
  assert.equal(over.text(), `${'x'.repeat(limit)}${suffix}`);
  assert.equal(Buffer.byteLength(over.text()), limit + Buffer.byteLength(suffix));

  const limited = createOutputCollector();
  limited.write('one\ntwo\n');
  limited.truncate();
  assert.equal(limited.text(), `one\ntwo\n${marker}`);
  limited.close();
});

test('collector cuts multibyte text without splitting a code point', () => {
  const source = '😀€abcd'.repeat(10000);
  const output = createOutputCollector();
  output.write(source);
  const text = output.text();
  const kept = head(text);
  assert.ok(text.endsWith(suffix));
  assert.ok(source.startsWith(kept));
  assert.ok(Buffer.byteLength(kept) <= limit);
  assert.ok(Buffer.byteLength(kept) > limit - Buffer.byteLength('😀€abcd'));
  assert.ok(!text.includes('\uFFFD'));
});

test('collector keep and save modes compose and report whether writes may stop', (t) => {
  const { spill } = tempHome(t);
  for (const keep of ['start', 'end'] as const) {
    for (const save of [false, true]) {
      const label = `keep=${keep} save=${save}`;
      const exact = createOutputCollector({ save, keep });
      assert.equal(exact.write('short'), true, label);
      assert.equal(exact.text(), 'short', label);

      const files = readdirSync(spill).length;
      const output = createOutputCollector({ save, keep });
      const source = `${'x'.repeat(limit + 1)}\nend\n`;
      const full = `${source}newest\n`;
      assert.equal(output.write(source), keep === 'end' || save, label);
      assert.equal(output.write('newest\n'), keep === 'end' || save, label);
      const text = output.text();
      assert.equal(text.split('[output truncated').length - 1, 1, label);
      if (keep === 'start') {
        assert.equal(head(text), 'x'.repeat(limit), label);
        assert.ok(text.indexOf('[output truncated') > 0, label);
      } else {
        assert.ok(text.startsWith('[output truncated'), label);
        const kept = keptTail(text);
        assert.ok(full.endsWith(kept), label);
        assert.ok(kept.endsWith('newest\n'), label);
        assert.ok(Buffer.byteLength(kept) <= limit, label);
      }
      if (save) assert.equal(readFileSync(savedPath(text), 'utf8'), full, label);
      assert.equal(readdirSync(spill).length, files + (save ? 1 : 0), label);
    }
  }

  const limited = createOutputCollector({ save: true });
  assert.equal(limited.write('x'.repeat(10 * 1024 * 1024)), true);
  assert.equal(limited.write('y'), false);
  assert.match(limited.text(), /only the first 10 MiB were saved/);
});

test('end collector keeps the last bytes of one huge line', () => {
  const output = createOutputCollector({ keep: 'end' });
  assert.equal(output.write('x'.repeat(limit + 100)), true);
  assert.equal(keptTail(output.text()), 'x'.repeat(limit));
});

test('end collector cuts multibyte text without splitting a code point', () => {
  const source = '😀€abcd'.repeat(10000);
  const output = createOutputCollector({ keep: 'end' });
  output.write(source);
  const text = output.text();
  const kept = keptTail(text);
  assert.ok(source.endsWith(kept));
  assert.ok(Buffer.byteLength(kept) <= limit);
  assert.ok(Buffer.byteLength(kept) > limit - Buffer.byteLength('😀€abcd'));
  assert.ok(!text.includes('\uFFFD'));
});

test('end collector cuts at a line start without sacrificing a useful tail', () => {
  const aligned = createOutputCollector({ keep: 'end' });
  aligned.write(`${'z'.repeat(200)}\n${'y'.repeat(limit - 100)}`);
  assert.equal(keptTail(aligned.text()), 'y'.repeat(limit - 100));

  const nearEnd = createOutputCollector({ keep: 'end' });
  nearEnd.write(`${'x'.repeat(limit)}\nend`);
  assert.equal(keptTail(nearEnd.text()), `${'x'.repeat(limit - 4)}\nend`);
});

test('end collector follows the newest output across many tiny writes', () => {
  const output = createOutputCollector({ keep: 'end' });
  const source = `${'x'.repeat(2 * limit + 100)}\nlatest\n`;
  for (let index = 0; index < source.length; index += 31) {
    assert.equal(output.write(source.slice(index, index + 31)), true);
  }
  const kept = keptTail(output.text());
  assert.ok(source.endsWith(kept));
  assert.ok(kept.endsWith('latest\n'));
  assert.ok(Buffer.byteLength(kept) <= limit);
  assert.ok(Buffer.byteLength(kept) > limit / 2);
});

test('capText keeps text at the limit and saves longer text', (t) => {
  const { spill } = tempHome(t);
  const under = 'x'.repeat(limit - 1);
  assert.equal(capText(under), under);
  assert.equal(capText('x'.repeat(limit)), 'x'.repeat(limit));
  assert.deepEqual(readdirSync(spill), []);

  const source = 'x'.repeat(limit + 1);
  const text = capText(source);
  assertSaved(text, source, spill);
  assert.equal(Buffer.byteLength(head(text)), limit);
  assert.equal(readdirSync(spill).length, 1);
});

test('saved paths are absolute even when the temp directory is relative', (t) => {
  const { env } = localHome(t);
  t.mock.method(os, 'tmpdir', () => relative(process.cwd(), env.HOME));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.ok(capText('x'.repeat(limit + 1)).includes(`full output: ${env.HOME}/slopq-output-`));
});

test('core leaves text inside the headroom untouched', (t) => {
  const { spill } = tempHome(t);
  const result = {
    content: [{ type: 'text' as const, text: 'x'.repeat(limit + 1024) }],
    details: {},
  };
  assert.equal(capToolResult(result), undefined);
  assert.deepEqual(readdirSync(spill), []);
});

test('collector output with a short prefix is not cut or saved twice', async (t) => {
  const { end, spill } = await runOutput(t, {
    mode: 'collectorPrefix',
    text: 'z'.repeat(limit + 100),
  });
  const text = resultText(end.result);
  assert.ok(text.startsWith('Bash exited with 1\n'));
  assert.ok(text.endsWith(suffix));
  assert.equal(text.split(marker).length - 1, 1);
  assert.ok(Buffer.byteLength(text) <= limit + 2048);
  assert.equal(capToolResult(end.result), undefined);
  assert.deepEqual(readdirSync(spill), []);
});

test('text, image, text through a hook keeps order and saves joined text', async (t) => {
  const first = 'a'.repeat(30000);
  const second = 'b'.repeat(30000);
  const { end, spill } = await runOutput(t, { mode: 'hookBlocks', text: first, second });
  assert.deepEqual(end.result.content[0], { type: 'text', text: first });
  assert.equal(end.result.content[1].type, 'image');
  const last = end.result.content[2];
  assert.ok(last.type === 'text');
  assertSaved(last.text, `${first}\n${second}`, spill);
  assert.ok(Buffer.byteLength(first) + 1 + Buffer.byteLength(head(last.text)) <= limit);
  assert.equal(end.result.structuredContent, undefined);
});

test('core saves multibyte text without splitting a code point', (t) => {
  const { spill } = tempHome(t);
  const source = '😀€abcd'.repeat(10000);
  const capped = capToolResult({ content: [{ type: 'text', text: source }], details: {} });
  assert.ok(capped);
  const text = resultText(capped);
  assertSaved(text, source, spill);
  assert.ok(source.startsWith(head(text)));
  assert.ok(!text.includes('\uFFFD'));
});

test('a thrown long error stays an error and is saved', async (t) => {
  const source = `failure\n${'x'.repeat(limit + 2048)}`;
  const { end, message, spill } = await runOutput(t, { mode: 'throw', text: source });
  assert.equal(end.isError, true);
  assert.equal(message.isError, true);
  const text = resultText(end.result);
  assert.ok(text.startsWith('failure\n'));
  assertSaved(text, source, spill);
});

test('a write failure returns a failure note without throwing', (t) => {
  const h = localHome(t);
  const notDirectory = join(h.env.HOME, 'not-directory');
  writeFileSync(notDirectory, 'x');
  const restore = mockTemp(t, notDirectory);
  try {
    const output = createOutputCollector({ save: true });
    assert.equal(output.write('x'.repeat(limit + 1)), false);
    assert.match(output.text(), /\[output truncated; could not save full output: /);

    const capped = capToolResult({
      content: [{ type: 'text', text: 'x'.repeat(limit + 2049) }],
      details: { kept: true },
      structuredContent: { kept: true },
    });
    assert.ok(capped);
    const text = resultText(capped);
    assert.match(text, /\[output truncated; could not save full output: /);
    assert.match(text, /ENOTDIR|not a directory/i);
    assert.ok(Buffer.byteLength(head(text)) <= limit);
    assert.deepEqual(capped.details, { kept: true });
    assert.equal(capped.structuredContent, undefined);
  } finally {
    restore();
  }
});
