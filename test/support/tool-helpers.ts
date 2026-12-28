import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import {
  contentText,
  fauxToolCall,
  type JsonObject,
  validateToolArguments,
} from '@earendil-works/pi-ai';

import { createSlopq, type ExtensionContext } from '../../packages/slopq/src/api.ts';
import { bindTools, createRuntime } from '../../packages/slopq/src/extensions.ts';
import { type SessionMessage, sessionData } from '../../packages/slopq/src/session.ts';
import { home } from './home.ts';

export const cap = 50 * 1024;
export const imageLimit = 4.5 * 1024 * 1024;
export const marker = '[output truncated]';
export const suffix = `\n${marker}`;

export function savedPath(text: string) {
  const match = /\[output truncated; full output: ([^\n]+)\]/.exec(text);
  assert.ok(match, text.slice(-300));
  return match[1].replace(/; only the first 10 MiB were saved$/, '');
}

export function keptTail(text: string) {
  const match = /\[output truncated[^\n]*\]\n/.exec(text);
  assert.ok(match, text.slice(0, 300));
  return text.slice(match.index + match[0].length);
}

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
    notify: () => {},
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
    .filter((message) => message.role === 'user')
    .map(text)
    .filter((value) => value.startsWith(`[worker ${worker}`));
}
