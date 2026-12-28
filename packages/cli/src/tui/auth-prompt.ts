import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import type { AuthEvent, AuthInteraction, AuthPrompt } from '@earendil-works/pi-ai';

import { sanitizeText } from '../text.ts';

export function createTerminalInteraction(
  parent?: AbortSignal,
): AuthInteraction & { cancel(): void; close(): void } {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  function cancel() {
    return controller.abort(new Error('Login cancelled'));
  }
  function write(text: string) {
    return process.stdout.write(sanitizeText(text));
  }
  let active: PassThrough | undefined;

  // Own stdin between prompts too, so typeahead is discarded without echo.
  function onData(text: string) {
    if (text.includes('\x03') || (!active && text.includes('\x04'))) return cancel();
    if (!active) return;
    // Readline would echo the rest of a paste before the line promise resumes.
    const end = text.search(/[\r\n]/);
    if (end !== -1) text = text.slice(0, end + 1);
    active.write(text.replaceAll('\x1a', '').replace(/[\x80-\x9f\p{Bidi_Control}]/gu, ''));
  }
  process.stdin.setRawMode(true).setEncoding('utf8');
  process.stdin.on('data', onData).once('end', cancel).resume();

  function close() {
    controller.abort();
    process.stdin.off('data', onData).off('end', cancel).pause();
    process.stdin.setRawMode(false);
  }

  async function ask(message: string, mask: boolean, promptSignal?: AbortSignal): Promise<string> {
    const stop = promptSignal ? AbortSignal.any([signal, promptSignal]) : signal;
    stop.throwIfAborted();
    // A fresh readline keeps undo and kill history out of the next prompt.
    const input = new PassThrough();
    active = input;
    const rl = createInterface({
      input,
      output: mask ? undefined : process.stdout,
      terminal: true,
      historySize: 0,
    });
    rl.once('close', cancel); // Ctrl+D
    try {
      if (mask) write(message);
      else {
        rl.setPrompt(sanitizeText(message));
        rl.prompt();
      }
      const [line] = await once(rl, 'line', { signal: stop });
      return line;
    } finally {
      rl.off('close', cancel);
      rl.close();
      input.destroy();
      if (active === input) {
        active = undefined;
        if (mask || stop.aborted) process.stdout.write('\n');
      }
    }
  }

  async function prompt(prompt: AuthPrompt): Promise<string> {
    if (prompt.type !== 'select') {
      const placeholder = prompt.placeholder ? ` (${prompt.placeholder})` : '';
      return ask(
        `${prompt.message}${placeholder}: `,
        prompt.type === 'secret' || prompt.type === 'manual_code',
        prompt.signal,
      );
    }
    if (prompt.options.length === 0) throw new Error('No login options available');
    write(`${prompt.message}\n`);
    for (const [index, option] of prompt.options.entries()) {
      write(
        `  ${index + 1}. ${option.label}${option.description ? ` - ${option.description}` : ''}\n`,
      );
    }
    while (true) {
      const answer = (
        await ask(`Select 1-${prompt.options.length}: `, false, prompt.signal)
      ).trim();
      const index = /^\d+$/.test(answer) ? Number(answer) - 1 : -1;
      const option = prompt.options[index];
      if (option) return option.id;
      write(`Enter a number from 1 to ${prompt.options.length}.\n`);
    }
  }

  function notify(event: AuthEvent) {
    if (signal.aborted) return;
    if (event.type === 'auth_url') {
      write(`Open this URL to sign in:\n  ${event.url}\n`);
      if (event.instructions) write(`${event.instructions}\n`);
    } else if (event.type === 'device_code') {
      write(`Open ${event.verificationUri} and enter code: ${event.userCode}\n`);
      write('Waiting for authentication...\n');
    } else if (event.type === 'info') {
      write(`${event.message}\n`);
      for (const link of event.links ?? []) {
        write(`  ${link.label ? `${link.label}: ` : ''}${link.url}\n`);
      }
    } else {
      write(`${event.message}\n`);
    }
  }

  return { signal, prompt, notify, cancel, close };
}
