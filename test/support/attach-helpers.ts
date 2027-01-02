import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { stripVTControlCharacters as plain } from 'node:util';

import { type SessionMessage, writeJsonAtomic } from '../../packages/cli/src/session.ts';
import { bin, firstText, holdRunnerLock, home, until } from './home.ts';

export { plain };

export const fullRedraw = '\x1b[2J\x1b[H\x1b[3J';

type InputEvent = { key: string; text: string; raw?: string };

function quoteArg(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function userTexts(messages: SessionMessage[]) {
  return messages.filter((message) => message.role === 'user').map((message) => firstText(message));
}

export function holdReasoning(
  t: TestContext,
  path: ReturnType<typeof home>['path'],
  id: string,
  text: string,
) {
  writeJsonAtomic(path(id), 'status.json', { state: 'running', runId: 'held', pid: process.pid });
  writeJsonAtomic(path(id), 'live.json', { runId: 'held', blocks: [{ id: 'm1:0', text }] });
  appendFileSync(
    path(id, 'events.jsonl'),
    `${JSON.stringify({ type: 'thinking_start', id: 'm1:0' })}\n`,
  );
  return holdRunnerLock(t, path(id, 'lock'));
}

export function tty(
  t: TestContext,
  env: ReturnType<typeof home>['env'],
  id: string,
  rows = 10,
  args?: readonly string[],
  columns = 70,
) {
  const invocation = (args ?? (id ? ['attach', id] : ['attach'])).map(quoteArg).join(' ');
  const command = `stty rows ${rows} cols ${columns}; before=$(stty -g)
    sh -c 'echo $$ > pid; exec "$NODE" "$BIN" "$@"' sh ${invocation}; code=$?
    test "$(stty -g)" = "$before" || exit 99; exit "$code"`;
  const inputLog = join(env.HOME, 'tty-input.jsonl');
  const readyLog = join(env.HOME, 'tty-ready.jsonl');
  const inputFixture = new URL('./tty-input-fixture.ts', import.meta.url).href;
  const child = spawn('script', ['-qec', command, '/dev/null'], {
    env: {
      ...env,
      NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --import=${inputFixture}`.trim(),
      TTY_INPUT_LOG: inputLog,
      TTY_READY_LOG: readyLog,
      NODE: process.execPath,
      BIN: bin,
      PI_HYPERLINKS: '1',
    },
    cwd: env.HOME,
    timeout: 60000,
  });
  const closed = once(child, 'close');
  t.after(() => child.kill());
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  function inputEvents() {
    return existsSync(inputLog)
      ? readFileSync(inputLog, 'utf8')
          .split('\n')
          .filter((line) => line.endsWith('}'))
          .map((line) => JSON.parse(line) as InputEvent)
      : [];
  }
  async function waitForInput(predicate: (event: InputEvent) => boolean, after = 0) {
    let match: InputEvent | undefined;
    await until(() => {
      match = inputEvents().slice(after).find(predicate);
      return match !== undefined;
    });
    if (!match) throw new Error('Missing input event');
    return match;
  }
  function readyEvents() {
    return existsSync(readyLog)
      ? readFileSync(readyLog, 'utf8')
          .split('\n')
          .filter((line) => line.endsWith('}'))
          .map((line) => JSON.parse(line) as { disabled: boolean })
      : [];
  }
  // A command keeps submit disabled until its task settles, so Enter sent before that is dropped.
  async function ready() {
    await until(() => readyEvents().at(-1)?.disabled === false);
  }
  async function press(key: string) {
    const after = inputEvents().length;
    child.stdin.write(key);
    await waitForInput((event) => event.key === key, after);
  }
  async function after(trigger: () => unknown, expected: string | RegExp) {
    const before = plain(output).length;
    await trigger();
    await until(() => {
      const added = plain(output).slice(before);
      return typeof expected === 'string' ? added.includes(expected) : expected.test(added);
    });
    return plain(output).slice(before);
  }
  async function shows(input: string, expected: string | RegExp) {
    return after(() => child.stdin.write(input), expected);
  }
  // Input typed between two screens is lost, so wait for output after the new one enables paste mode.
  async function switches(input: string, expected = ' · ') {
    const before = output.length;
    child.stdin.write(input);
    await until(() => {
      const start = output.indexOf('\x1b[?2004h', before);
      return start >= 0 && plain(output.slice(start)).includes(expected);
    });
  }
  return {
    text: () => output,
    after,
    shows,
    switches,
    frame: () => {
      const start = output.lastIndexOf(fullRedraw);
      return plain(output.slice(start < 0 ? 0 : start + fullRedraw.length));
    },
    rawFrame: () => {
      const start = output.lastIndexOf(fullRedraw);
      return output.slice(start < 0 ? 0 : start + fullRedraw.length);
    },
    type: (text: string) => child.stdin.write(text),
    press,
    waitForInput,
    ready,
    inputCount: () => inputEvents().length,
    pressEscape: () => press('\x1b'),
    async resize(rows: number, columns: number) {
      const before = output.length;
      const pid = Number(readFileSync(join(env.HOME, 'pid'), 'utf8'));
      const terminal = execFileSync('ps', ['-o', 'tty=', '-p', String(pid)], {
        encoding: 'utf8',
      }).trim();
      execFileSync('stty', [
        '-F',
        `/dev/${terminal}`,
        'rows',
        String(rows),
        'cols',
        String(columns),
      ]);
      process.kill(pid, 'SIGWINCH');
      // stty sets rows and columns separately, so a frame with the old width can come first.
      await until(() => {
        const start = output.lastIndexOf(fullRedraw);
        const frame = output.slice(start);
        return (
          start >= before &&
          frame.includes('\x1b[?2026l') &&
          plain(frame)
            .split(/[\r\n]+/)
            .includes('─'.repeat(columns))
        );
      });
    },
    async done(code = 0) {
      assert.deepEqual(await closed, [code, null], output);
      assert.ok(!child.killed, `PTY timed out after 60 s\n${output}`);
      assert.match(output, /\x1b\[\?25h/);
      assert.match(output, /\x1b\[\?2004l/);
      assert.doesNotMatch(
        output.replaceAll(fullRedraw, ''),
        /\x1b\[3J|\x1b\[\?1049h|\x1b\]8;;[^\x07]/,
      );
    },
  };
}

export function holdDirectoryGate(t: TestContext, dir: string, cwd: string) {
  const gate = join(cwd, 'directory-gate');
  const ready = join(cwd, 'directory-gate-ready');
  writeFileSync(gate, '');
  const child = spawn(
    'flock',
    [
      '-x',
      dir,
      'sh',
      '-c',
      'printf "" > "$1"; while test -e "$2"; do sleep 0.02; done',
      'sh',
      ready,
      gate,
    ],
    { cwd, stdio: 'ignore' },
  );
  const closed = once(child, 'close');
  t.after(() => {
    rmSync(gate, { force: true });
    child.kill();
  });
  return {
    ready,
    async release() {
      rmSync(gate, { force: true });
      await closed;
    },
  };
}

export async function attached(t: TestContext, env: ReturnType<typeof home>['env'], id: string) {
  const screen = tty(t, env, id);
  await screen.shows('', ' · ');
  return { ...screen, text: () => plain(screen.text()) };
}

export async function erase(screen: Awaited<ReturnType<typeof attached>>) {
  await screen.press('\x1b');
  await screen.press('\x15');
}

export function attachFixture(h: ReturnType<typeof home>) {
  const fixture = new URL('./attach-fixture.ts', import.meta.url).href;
  h.env.NODE_OPTIONS = `${h.env.NODE_OPTIONS ?? ''} --import=${fixture}`.trim();
  h.env.TUI_FETCH_LOG = join(h.env.HOME, 'fetch-log');
  h.env.TUI_FETCH_MODE = join(h.env.HOME, 'fetch-mode');
  h.env.MISTRAL_API_KEY = 'fake-mistral-secret';
}
