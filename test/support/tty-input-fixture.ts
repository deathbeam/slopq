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
}
