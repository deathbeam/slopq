// NODE_OPTIONS preload: record attach editor input so tests can wait for a key to be handled.
import { appendFileSync } from 'node:fs';

const log = process.env.TTY_INPUT_LOG;

if (log && process.argv[2] === 'attach') {
  const { Editor } = await import('@earendil-works/pi-tui');
  const readyLog = process.env.TTY_READY_LOG;
  const readyState = new WeakMap<object, boolean>();
  function recordReady(editor: { disableSubmit: boolean }) {
    if (!readyLog) return;
    const disabled = editor.disableSubmit;
    if (readyState.get(editor) === disabled) return;
    readyState.set(editor, disabled);
    appendFileSync(readyLog, `${JSON.stringify({ disabled })}\n`);
  }
  const render = Editor.prototype.render;
  Editor.prototype.render = function (...args) {
    const result = render.apply(this, args);
    recordReady(this);
    return result;
  };
  const handleInput = Editor.prototype.handleInput;
  Editor.prototype.handleInput = function (data) {
    const result = handleInput.call(this, data);
    appendFileSync(log, `${JSON.stringify({ key: data, text: this.getText() })}\n`);
    recordReady(this);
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
