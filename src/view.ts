import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { PipelineOptions } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { CommandRouter } from './commands.ts';
import { parseRecords, readBatches } from './log.ts';
import { send } from './runner.ts';
import { loadSession, type Session, type SessionEvent, sessionDir } from './session.ts';
import { errorText, sanitizeText, toolName } from './text.ts';

function createEventRenderer() {
  let midLine = false;
  return (event: SessionEvent) => {
    if (event.type === 'text_delta') {
      const text = sanitizeText(event.delta);
      if (text) midLine = !text.endsWith('\n');
      return text;
    }
    const newline = midLine ? '\n' : '';
    midLine = false;
    switch (event.type) {
      case 'user':
        return `${newline}> ${sanitizeText(event.text)}\n`;
      case 'tool_execution_start':
        return `${newline}[${toolName(event)} started]\n`;
      case 'tool_execution_end': {
        const status = event.isError ? `failed: ${errorText(event.error)}` : 'done';
        return `${newline}[${toolName(event)} ${status}]\n`;
      }
      case 'error':
        return `${newline}[error] ${errorText(event.message)}\n`;
      case 'interrupt':
        return `${newline}[interrupted]\n`;
      case 'clear':
        return `${newline}[cleared]\n`;
      default:
        return newline;
    }
  };
}

export async function view(
  id: string,
  { follow = false, router }: { follow?: boolean; router?: CommandRouter },
) {
  const session = loadSession(id);
  if (router && process.stdin.isTTY && process.stdout.isTTY) {
    const { attach } = await import('./tui/attach.ts');
    let next: Session | undefined = session;
    while (next) next = await attach(next, router);
    return;
  }
  const path = join(sessionDir(id), 'events.jsonl');
  const render = router && createEventRenderer();
  const input = router ? createInterface({ input: process.stdin }) : undefined;
  let reading = router !== undefined;
  input?.once('close', () => {
    reading = false;
  });
  if (input && process.stdin.isTTY) {
    input.on('line', (line) =>
      send(id, line).catch((error: unknown) =>
        console.error(`slopq: ${errorText(error instanceof Error ? error.message : undefined)}`),
      ),
    );
  }
  try {
    await pipeline(async function* ({ signal }: PipelineOptions = {}) {
      const more = () => follow || reading;
      for await (const { data } of readBatches(path, { follow: more, signal })) {
        yield render ? parseRecords<SessionEvent>(data).map(render).join('') : data;
      }
    }, process.stdout);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EPIPE')) throw error;
  } finally {
    input?.close();
  }
}
