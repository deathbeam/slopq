import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AgentEvent, AgentToolResult } from '@earendil-works/pi-agent-core';
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from '@earendil-works/pi-ai';

import { sessionConfig } from '../packages/cli/src/session.ts';
import { capText, capToolResult, createOutputCollector } from '../packages/cli/src/truncate.ts';
import { freshAgent } from './support/agent.ts';
import { faux } from './support/faux.ts';
import { localHome } from './support/home.ts';
import { cap as limit, savedFile as findSavedFile } from './support/tool-helpers.ts';

const extension = `
import { createOutputCollector } from '@slopq/cli';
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
    await sessionConfig({ model: 'faux/faux-1', agent: 'tester', cwd: h.env.HOME }),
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

function savedFile(spill: string, fullText: string) {
  const path = findSavedFile(spill, fullText);
  assert.ok(isAbsolute(path));
  assert.equal(dirname(path), spill);
  assert.equal(statSync(path).mode & 0o777, 0o600);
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

test('collector keeps exact-limit text without a file and saves longer text', async (t) => {
  const { spill } = tempHome(t);
  const exact = createOutputCollector();
  exact.write('x'.repeat(limit));
  assert.equal(exact.text(), 'x'.repeat(limit));
  assert.deepEqual(readdirSync(spill), []);

  const source = 'x'.repeat(limit + 1);
  const output = createOutputCollector();
  output.write(source);
  const text = output.text();
  const path = savedFile(spill, source);
  assert.equal(text, `[output truncated; full output: ${path}]\n${'x'.repeat(limit)}`);
});

test('collector bounds its saved file at 10 MiB', async (t) => {
  const { spill } = tempHome(t);
  const output = createOutputCollector();
  output.write('x'.repeat(10 * 1024 * 1024));
  output.write('y');
  const text = output.text();
  const files = readdirSync(spill);
  assert.equal(files.length, 1);
  const path = join(spill, files[0]);
  assert.equal(
    text,
    `[output truncated; full output: ${path}; only the first 10 MiB were saved]\n${'x'.repeat(limit - 1)}y`,
  );
  assert.equal(statSync(path).size, 10 * 1024 * 1024);
});

test('collector keeps the last bytes of one huge line', async (t) => {
  const { spill } = tempHome(t);
  const output = createOutputCollector();
  const source = 'x'.repeat(limit + 100);
  output.write(source);
  const text = output.text();
  const path = savedFile(spill, source);
  assert.equal(text, `[output truncated; full output: ${path}]\n${'x'.repeat(limit)}`);
});

test('collector cuts multibyte text without splitting a code point', async (t) => {
  const { spill } = tempHome(t);
  const source = '😀€abcd'.repeat(10000);
  const output = createOutputCollector();
  output.write(source);
  const text = output.text();
  const path = savedFile(spill, source);
  const note = `[output truncated; full output: ${path}]`;
  assert.ok(text.startsWith(`${note}\n`));
  const kept = text.slice(note.length + 1);
  assert.ok(source.endsWith(kept));
  assert.ok(Buffer.byteLength(kept) <= limit);
  assert.ok(Buffer.byteLength(kept) > limit - Buffer.byteLength('😀€abcd'));
  assert.ok(!text.includes('\uFFFD'));
});

test('collector cuts at a line start without sacrificing a useful tail', async (t) => {
  const { spill } = tempHome(t);
  const aligned = createOutputCollector();
  const alignedSource = `${'z'.repeat(200)}\n${'y'.repeat(limit - 100)}`;
  aligned.write(alignedSource);
  const alignedPath = savedFile(spill, alignedSource);
  assert.equal(
    aligned.text(),
    `[output truncated; full output: ${alignedPath}]\n${'y'.repeat(limit - 100)}`,
  );

  const nearEnd = createOutputCollector();
  const nearEndSource = `${'x'.repeat(limit)}\nend`;
  nearEnd.write(nearEndSource);
  const nearEndPath = savedFile(spill, nearEndSource);
  assert.equal(
    nearEnd.text(),
    `[output truncated; full output: ${nearEndPath}]\n${'x'.repeat(limit - 4)}\nend`,
  );
});

test('collector follows the newest output across many tiny writes', async (t) => {
  const { spill } = tempHome(t);
  const output = createOutputCollector();
  const source = `${'x'.repeat(2 * limit + 100)}\nlatest\n`;
  for (let index = 0; index < source.length; index += 31) {
    output.write(source.slice(index, index + 31));
  }
  const text = output.text();
  const path = savedFile(spill, source);
  assert.equal(
    text,
    `[output truncated; full output: ${path}]\n${'x'.repeat(limit - 8)}\nlatest\n`,
  );
});

test('capText keeps text at the limit and saves longer text', async (t) => {
  const { spill } = tempHome(t);
  const under = 'x'.repeat(limit - 1);
  assert.equal(capText(under), under);
  assert.equal(capText('x'.repeat(limit)), 'x'.repeat(limit));
  assert.deepEqual(readdirSync(spill), []);

  const source = 'x'.repeat(limit + 1);
  const text = capText(source);
  const path = savedFile(spill, source);
  assert.equal(text, `${'x'.repeat(limit)}\n[output truncated; full output: ${path}]`);
  assert.equal(readdirSync(spill).length, 1);
});

test('capText caps text on its own and saves the capped text', async (t) => {
  const { spill } = tempHome(t);
  const source = 'é'.repeat(limit);
  const text = capText(source);
  const path = savedFile(spill, source);
  const kept = 'é'.repeat(limit / 2);
  assert.equal(text, `${kept}\n[output truncated; full output: ${path}]`);
});

test('saved paths are absolute even when the temp directory is relative', async (t) => {
  const { env } = localHome(t);
  t.mock.method(os, 'tmpdir', () => relative(process.cwd(), env.HOME));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.ok(capText('x'.repeat(limit + 1)).includes(`full output: ${env.HOME}/slopq-output-`));
});

test('core leaves text inside the headroom untouched', async (t) => {
  const { spill } = tempHome(t);
  const result = {
    content: [{ type: 'text' as const, text: 'x'.repeat(limit + 1024) }],
    details: {},
  };
  assert.equal(capToolResult(result), undefined);
  assert.deepEqual(readdirSync(spill), []);
});

test('collector output with a short prefix is not cut or saved twice', async (t) => {
  const source = 'z'.repeat(limit + 100);
  const { end, spill } = await runOutput(t, { mode: 'collectorPrefix', text: source });
  const text = resultText(end.result);
  assert.ok(Buffer.byteLength(text) <= limit + 2048);
  assert.equal(capToolResult(end.result), undefined);
  const path = savedFile(spill, source);
  assert.equal(
    text,
    `Bash exited with 1\n[output truncated; full output: ${path}]\n${'z'.repeat(limit)}`,
  );
  assert.equal(readdirSync(spill).length, 1);
});

test('text, image, text through a hook keeps order and saves joined text', async (t) => {
  const first = 'a'.repeat(30000);
  const second = 'b'.repeat(30000);
  const { end, spill } = await runOutput(t, { mode: 'hookBlocks', text: first, second });
  assert.deepEqual(end.result.content[0], { type: 'text', text: first });
  assert.equal(end.result.content[1].type, 'image');
  const last = end.result.content[2];
  assert.ok(last.type === 'text');
  const path = savedFile(spill, `${first}\n${second}`);
  assert.equal(last.text, `${'b'.repeat(limit - 30001)}\n[output truncated; full output: ${path}]`);
  assert.equal(end.result.structuredContent, undefined);
});

test('core saves multibyte text without splitting a code point', async (t) => {
  const { spill } = tempHome(t);
  const source = '😀€abcd'.repeat(10000);
  const capped = capToolResult({ content: [{ type: 'text', text: source }], details: {} });
  assert.ok(capped);
  const text = resultText(capped);
  const path = savedFile(spill, source);
  const kept = `${'😀€abcd'.repeat(Math.floor((limit - 4) / 11))}😀`;
  assert.equal(text, `${kept}\n[output truncated; full output: ${path}]`);
  assert.ok(source.startsWith(kept));
  assert.ok(!text.includes('\uFFFD'));
});

test('a thrown long error stays an error and is saved', async (t) => {
  const source = `failure\n${'x'.repeat(limit + 2048)}`;
  const { end, message, spill } = await runOutput(t, { mode: 'throw', text: source });
  assert.equal(end.isError, true);
  assert.equal(message.isError, true);
  const text = resultText(end.result);
  const path = savedFile(spill, source);
  assert.equal(text, `failure\n${'x'.repeat(limit - 8)}\n[output truncated; full output: ${path}]`);
});

test('a write failure returns a failure note without throwing', async (t) => {
  const h = localHome(t);
  const notDirectory = join(h.env.HOME, 'not-directory');
  writeFileSync(notDirectory, 'x');
  const restore = mockTemp(t, notDirectory);
  try {
    const output = createOutputCollector();
    output.write('x'.repeat(limit + 1));
    const collected = output.text();
    assert.ok(collected.startsWith('[output truncated; could not save full output: '));
    assert.ok(collected.endsWith(`\n${'x'.repeat(limit)}`));

    const capped = capToolResult({
      content: [{ type: 'text', text: 'x'.repeat(limit + 2049) }],
      details: { kept: true },
      structuredContent: { kept: true },
    });
    assert.ok(capped);
    const text = resultText(capped);
    assert.ok(
      text.startsWith(`${'x'.repeat(limit)}\n[output truncated; could not save full output: `),
    );
    assert.match(text, /ENOTDIR|not a directory/i);
    assert.deepEqual(capped.details, { kept: true });
    assert.equal(capped.structuredContent, undefined);
  } finally {
    restore();
  }
});
