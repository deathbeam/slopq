// NODE_OPTIONS preload: stop the real CLI/Agent at otherwise very short race windows.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import {
  contentText,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from '@earendil-works/pi-ai';

import { readStatus } from '../../packages/cli/src/session.ts';
import { faux } from './faux.ts';
import { file, mark, pause, waiting } from './gate-fixture.ts';

const { unlinkSync } = fs;
fs.unlinkSync = (target) => {
  if (typeof target === 'string' && dirname(target).endsWith('/inbox')) {
    const gate = file(`eio-${basename(target)}`);
    if (waiting(`eio-${basename(target)}`)) {
      unlinkSync(gate);
      const error = new Error(`Injected EIO for ${basename(target)}`) as NodeJS.ErrnoException;
      error.code = 'EIO';
      throw error;
    }
  }
  return unlinkSync(target);
};

const { renameSync } = fs;
fs.renameSync = (from, to) => {
  const publishing = typeof to === 'string' && dirname(to).endsWith('/inbox');
  if (publishing && waiting('prepublish')) pause('prepublish');
  renameSync(from, to);
  if (typeof to !== 'string') return;
  if (publishing && waiting('publish')) pause('publish');
  if (
    to.endsWith('/status.json') &&
    waiting('settled') &&
    readStatus(dirname(to)).state !== 'running'
  ) {
    pause('settled');
  }
};

if (process.argv[2] === 'send' && process.argv[4] === 'held') {
  const { closeSync } = fs;
  fs.closeSync = (fd) => {
    if (fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith('/lock')) pause('client');
    closeSync(fd);
  };
}

syncBuiltinESMExports();

const tool: AgentTool<object, undefined> = {
  name: 'gate',
  label: 'Gate',
  description: 'Wait',
  parameters: { type: 'object', properties: { note: { type: 'string' } } },
  async execute(_, _args, signal) {
    assert.ok(signal);
    const fds = spawnSync('ls', ['-l', '/proc/self/fd'], { encoding: 'utf8' });
    fs.appendFileSync(file('effects'), `${fds.stdout}called\n`);
    mark('tool-ready');
    signal.addEventListener('abort', () => mark('aborted'), { once: true });
    for (let i = 0; waiting('tool') && i < 6000; i++) await sleep(10);
    if (signal.aborted) throw new Error('cancelled');
    return { content: [fauxText('result')], details: undefined };
  },
};

const { prompt, steer } = Agent.prototype;
Agent.prototype.prompt = async function (...args) {
  if (waiting('fail-once')) {
    fs.unlinkSync(file('fail-once'));
    throw new Error('Failed before commit');
  }
  this.state.tools = [tool];
  const off = this.subscribe(async (event) => {
    if (event.type === 'message_start' && waiting('hold-message_start')) {
      mark('message_start-ready');
      for (let i = 0; waiting('hold-message_start') && i < 6000; i++) await sleep(10);
    }
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if ('contentIndex' in update) {
        const gate = `hold-${update.type}-${update.contentIndex}`;
        if (waiting(gate)) {
          mark(`${update.type}-${update.contentIndex}-ready`);
          for (let i = 0; waiting(gate) && i < 6000; i++) await sleep(10);
        }
      }
    }
    if (event.type === 'agent_end' && waiting('final')) {
      mark('final-ready');
      for (let i = 0; waiting('final') && i < 6000; i++) await sleep(10);
    }
  });
  try {
    await Reflect.apply(prompt, this, args);
  } finally {
    off();
  }
};
Agent.prototype.steer = function (message) {
  steer.call(this, message);
  assert.ok('requestId' in message && typeof message.requestId === 'string');
  mark(`steer-${message.requestId}`);
};

const respond: FauxResponseFactory = ({ messages }) => {
  faux.appendResponses([respond]);
  const last = messages.at(-1);
  assert.ok(last);
  const text = contentText(last.content);
  if (text === 'live-replace')
    return fauxAssistantMessage([
      fauxThinking('first'),
      fauxThinking('second'),
      fauxText('answer'),
    ]);
  if (text === 'live-lines')
    return fauxAssistantMessage([
      fauxThinking(Array.from({ length: 12 }, (_, i) => `THOUGHT-${i + 1}.`).join('\n')),
      fauxText('answer'),
    ]);
  if (text === 'live-long')
    return fauxAssistantMessage([fauxThinking(`${'a'.repeat(100)}😀${'b'.repeat(4090)}👋`)], {
      stopReason: 'error',
      errorMessage: 'live failed',
    });
  if (text === 'live-tool')
    return fauxAssistantMessage([fauxThinking('tool thought'), fauxToolCall('gate', {})], {
      stopReason: 'toolUse',
    });
  if (text === 'live-tool-partial')
    return fauxAssistantMessage(
      [
        fauxToolCall('gate', { note: `first-call-${'a'.repeat(80)}` }),
        fauxToolCall('gate', { note: `second-call-${'b'.repeat(80)}` }),
      ],
      { stopReason: 'toolUse' },
    );
  if (text === 'tool')
    return fauxAssistantMessage(fauxToolCall('gate', {}), { stopReason: 'toolUse' });
  if (text === 'history')
    return fauxAssistantMessage(
      messages
        .filter((m) => m.role === 'user')
        .map((m) => contentText(m.content))
        .join(','),
    );
  return fauxAssistantMessage(text);
};

faux.setResponses([respond]);
