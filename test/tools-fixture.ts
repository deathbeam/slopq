import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import { Agent } from '@earendil-works/pi-agent-core';
import {
  contentText,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  type ToolCall,
} from '@earendil-works/pi-ai';

import { faux } from './faux.ts';

const { steer } = Agent.prototype;
Agent.prototype.steer = function (message) {
  steer.call(this, message);
  assert.ok('requestId' in message && typeof message.requestId === 'string');
  writeFileSync(`steer-${message.requestId}`, '');
};

const respond: FauxResponseFactory = async ({ messages }) => {
  faux.appendResponses([respond]);
  const last = messages.at(-1);
  assert.ok(last);
  const text = contentText(last.content);
  if (last.role === 'toolResult') return fauxAssistantMessage(text);
  if (text.startsWith('{')) {
    const call: ToolCall = JSON.parse(text);
    return fauxAssistantMessage(call, { stopReason: 'toolUse' });
  }
  if (text === 'long task') return fauxAssistantMessage(`done${'.'.repeat(50 * 1024)}`);
  if (text === 'assigned task') {
    writeFileSync('ready', '');
    for (let i = 0; !existsSync('release') && i < 3000; i++) await sleep(20);
    return fauxAssistantMessage([
      fauxThinking('worker private'),
      fauxText(`done${'.'.repeat(3000)}`),
    ]);
  }
  if (text === 'fail' || text === 'fail-empty')
    return fauxAssistantMessage('partial', {
      stopReason: 'error',
      errorMessage: text === 'fail' ? 'failed' : '',
    });
  return fauxAssistantMessage('ack');
};

faux.setResponses([respond]);
