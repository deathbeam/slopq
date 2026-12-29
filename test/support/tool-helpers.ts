import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import {
  contentText,
  fauxToolCall,
  type JsonObject,
  validateToolArguments,
} from '@earendil-works/pi-ai';

import { createSlopq, type ExtensionContext } from '../../packages/cli/src/api.ts';
import { bindTools, createRuntime } from '../../packages/cli/src/extensions.ts';
import { type SessionMessage, sessionData } from '../../packages/cli/src/session.ts';
import { home } from './home.ts';

export const cap = 50 * 1024;
export const imageLimit = 4.5 * 1024 * 1024;
export const marker = '[output truncated]';
export const suffix = `\n${marker}`;

export function toolHome(t: TestContext) {
  const h = home(t);
  h.env.NODE_OPTIONS = `--import=${new URL('./tools-fixture.ts', import.meta.url)}`;
  return h;
}

export function call(name: string, args: JsonObject) {
  return JSON.stringify(fauxToolCall(name, args));
}

export function workerById(id: string, task: string) {
  return call('worker', { task, id });
}

export async function directTools(
  session: ExtensionContext['session'],
  slopq = createSlopq(session),
) {
  const { tools, registry } = await createRuntime();
  return bindTools(tools, {
    session,
    cwd: session.cwd,
    slopq,
    registry,
    data: sessionData(session.id),
    notify: () => '',
    messages: [],
    signal: undefined,
  });
}

export async function runToolResult(
  tools: ReturnType<typeof bindTools>,
  name: string,
  args: JsonObject,
  signal?: AbortSignal,
) {
  const tool = tools.get(name);
  assert.ok(tool, name);
  const prepared = (tool.prepareArguments?.(args) ?? args) as JsonObject;
  const call = fauxToolCall(name, prepared);
  return tool.execute(call.id, validateToolArguments(tool, call), signal, undefined);
}

export async function runTool(
  tools: ReturnType<typeof bindTools>,
  name: string,
  args: JsonObject,
  signal?: AbortSignal,
) {
  const result = await runToolResult(tools, name, args, signal);
  return contentText(result.content);
}

export function text(message: SessionMessage | undefined) {
  assert.ok(message && typeof message.content !== 'string');
  return contentText(message.content);
}

export function toolText(messages: SessionMessage[], name: string) {
  const message = messages.findLast(
    (entry) => entry.role === 'toolResult' && entry.toolName === name,
  );
  assert.ok(message, name);
  return text(message);
}

export function reports(messages: SessionMessage[], worker: string) {
  return messages
    .filter(
      (message) =>
        message.role === 'user' &&
        message.sender?.id === worker &&
        message.sender.reason !== undefined,
    )
    .map(text);
}

export function savedFile(spill: string, fullText: string) {
  const path = readdirSync(spill)
    .map((name) => join(spill, name))
    .find((file) => readFileSync(file, 'utf8') === fullText);
  assert.ok(path, `no saved file in ${spill} matches the full output`);
  return path;
}
