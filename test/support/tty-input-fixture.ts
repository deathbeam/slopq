// NODE_OPTIONS preload: record attach editor input so tests can wait for a key to be handled.
import { appendFileSync } from 'node:fs';

const log = process.env.TTY_INPUT_LOG;

if (log && process.argv[2] === 'attach') {
  const { Editor } = await import('@earendil-works/pi-tui');
  const handleInput = Editor.prototype.handleInput;
  Editor.prototype.handleInput = function (data) {
    const result = handleInput.call(this, data);
    appendFileSync(
      log,
      `${JSON.stringify({
        key: data,
        text: this.getText(),
        menu: this.isShowingAutocomplete(),
      })}\n`,
    );
    return result;
  };
  const stdin = process.stdin;
  let raw = '';
  const emit = stdin.emit;
  stdin.emit = function (this: typeof stdin, event: string | symbol, ...args: unknown[]) {
    const result = emit.call(this, event, ...args);
    if (event === 'data') {
      raw += String(args[0]);
      appendFileSync(log, `${JSON.stringify({ raw })}\n`);
    }
    return result;
  } as typeof stdin.emit;
}
