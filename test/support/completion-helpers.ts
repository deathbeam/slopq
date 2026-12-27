import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { attached } from './attach-helpers.ts';
import { type home, until } from './home.ts';

export type EditorInputEvent = {
  seq: number;
  key: string;
  text: string;
  line: number;
  col: number;
  token: number;
  menu: boolean;
};

export type EditorRequest = { text: string; line: number; col: number };

export function editorInput(h: ReturnType<typeof home>, extra = '') {
  const path = join(h.env.HOME, 'editor-input.jsonl');
  const idlePath = join(h.env.HOME, 'editor-idle.jsonl');
  const requestPath = join(h.env.HOME, 'editor-request.jsonl');
  Object.assign(h.env, {
    EDITOR_INPUT_LOG: path,
    EDITOR_IDLE_LOG: idlePath,
    EDITOR_REQUEST_LOG: requestPath,
    EDITOR_TUI: new URL('../../node_modules/@earendil-works/pi-tui/dist/index.js', import.meta.url)
      .href,
  });
  function readLines<T>(file: string): T[] {
    return existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => line.endsWith('}'))
          .map((line) => JSON.parse(line) as T)
      : [];
  }
  function events() {
    return readLines<EditorInputEvent>(path);
  }
  h.preload(`import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    const { Editor, CombinedAutocompleteProvider } = await import(process.env.EDITOR_TUI);
    let editorInputSeq = 0;
    function record(path, value) {
      appendFileSync(path, JSON.stringify(value) + '\\n');
    }
    const originalRunAutocompleteRequest = Editor.prototype.runAutocompleteRequest;
    Editor.prototype.runAutocompleteRequest = async function (
      requestId, controller, snapshotText, snapshotLine, snapshotCol, options
    ) {
      record(process.env.EDITOR_REQUEST_LOG, {
        text: snapshotText, line: snapshotLine, col: snapshotCol,
      });
      return originalRunAutocompleteRequest.call(
        this, requestId, controller, snapshotText, snapshotLine, snapshotCol, options
      );
    };
    const originalHandleInput = Editor.prototype.handleInput;
    Editor.prototype.handleInput = function (data) {
      const seq = ++editorInputSeq;
      const result = originalHandleInput.call(this, data);
      record(process.env.EDITOR_INPUT_LOG, {
        seq,
        key: data,
        text: this.getText(),
        line: this.state.cursorLine,
        col: this.state.cursorCol,
        token: this.autocompleteStartToken,
        menu: this.isShowingAutocomplete(),
      });
      (async () => {
        while (this.autocompleteDebounceTimer) await sleep(10);
        await this.autocompleteRequestTask;
        record(process.env.EDITOR_IDLE_LOG, {
          seq,
          key: data,
          text: this.getText(),
          line: this.state.cursorLine,
          col: this.state.cursorCol,
          token: this.autocompleteStartToken,
          menu: this.isShowingAutocomplete(),
        });
      })();
      return result;
    };
    ${extra}`);
  return {
    events,
    requests: () => readLines<EditorRequest>(requestPath),
    async waitFor(predicate: (event: EditorInputEvent) => boolean, after = 0) {
      let match: EditorInputEvent | undefined;
      await until(() => {
        match = events().find((event) => event.seq > after && predicate(event));
        return match !== undefined;
      });
      if (!match) throw new Error('Missing editor input event');
      return match;
    },
    lastSeq: () => events().at(-1)?.seq ?? 0,
    async waitIdle(after = 0) {
      let match: EditorInputEvent | undefined;
      await until(() => {
        const last = events().at(-1);
        match =
          last && last.seq > after
            ? readLines<EditorInputEvent>(idlePath).find((event) => event.seq === last.seq)
            : undefined;
        return match !== undefined;
      });
      if (!match) throw new Error('Missing editor idle event');
      return match;
    },
  };
}

export async function runs(
  screen: Awaited<ReturnType<typeof attached>>,
  editor: ReturnType<typeof editorInput>,
  text: string,
  output: string,
) {
  const before = screen.text().length;
  const seq = editor.lastSeq();
  screen.type(text);
  await until(() => screen.text().slice(before).includes(text.trimEnd()));
  // Complete input and literal `--` open no menu, so wait for completion to settle before Enter.
  await editor.waitIdle(seq);
  screen.type('\r');
  await until(() => screen.text().slice(before).includes(output));
}
