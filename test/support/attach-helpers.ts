import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters as plain } from 'node:util';

import type { SessionMessage } from '../../src/session.ts';
import { bin, holdRunnerLock, home, until } from './home.ts';

export { plain };

export const fullRedraw = '\x1b[2J\x1b[H\x1b[3J';

export function firstUserText(messages: SessionMessage[]) {
  const block = messages.find((m) => m.role === 'user')?.content[0];
  assert.ok(block && typeof block !== 'string' && block.type === 'text');
  return block.text;
}

export function userTexts(messages: SessionMessage[]) {
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => firstUserText([message]));
}

export function listedIds(output: string) {
  return output
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((row) => row.split('\t')[0])
    .sort();
}

export function holdReasoning(
  t: TestContext,
  path: ReturnType<typeof home>['path'],
  id: string,
  text: string,
) {
  writeFileSync(
    path(id, 'status.json'),
    JSON.stringify({ state: 'running', runId: 'held', pid: process.pid }),
  );
  writeFileSync(path(id, 'thinking.json'), JSON.stringify({ runId: 'held', text }));
  return holdRunnerLock(t, path(id, 'lock'));
}

export function tty(
  t: TestContext,
  env: ReturnType<typeof home>['env'],
  id: string,
  redirect = false,
  rows = 10,
) {
  const command = `stty rows ${rows} cols 70; before=$(stty -g)
    sh -c 'echo $$ > pid; exec "$NODE" "$BIN" attach ${id}'${redirect ? ' >out' : ''}; code=$?
    test "$(stty -g)" = "$before" || exit 99; exit "$code"`;
  const child = spawn('script', ['-qec', command, '/dev/null'], {
    env: { ...env, NODE: process.execPath, BIN: bin, PI_HYPERLINKS: '1' },
    cwd: env.HOME,
    timeout: 60000,
  });
  const closed = once(child, 'close');
  t.after(() => child.kill());
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  async function shows(input: string, expected: string) {
    const before = plain(output).length;
    child.stdin.write(input);
    await until(() => plain(output).slice(before).includes(expected));
  }
  // Input typed between two screens is lost, so wait for output after the new one enables paste mode.
  async function switches(input: string, expected = 'Ctrl+C detach') {
    const before = output.length;
    child.stdin.write(input);
    await until(() => {
      const start = output.indexOf('\x1b[?2004h', before);
      return start >= 0 && plain(output.slice(start)).includes(expected);
    });
  }
  return {
    text: () => output,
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
    // Let Escape render before forcing a full redraw.
    async pressEscape() {
      child.stdin.write('\x1b');
      await sleep(100);
    },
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
      if (redirect) return;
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

export function wrapFlock(h: ReturnType<typeof home>, name: string, probe: string) {
  const dir = join(h.env.HOME, `${name}-bin`);
  mkdirSync(dir);
  const real = execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'flock'), `#!/bin/sh\n${probe}\nexec ${JSON.stringify(real)} "$@"\n`, {
    mode: 0o755,
  });
  h.env.PATH = `${dir}:${h.env.PATH}`;
}

export async function attached(t: TestContext, env: ReturnType<typeof home>['env'], id: string) {
  const screen = tty(t, env, id);
  await screen.shows('', 'Ctrl+C detach');
  return { ...screen, text: () => plain(screen.text()) };
}

export async function erase(screen: Awaited<ReturnType<typeof attached>>) {
  for (const key of ['\x1b', '\x15']) {
    screen.type(key);
    await sleep(50);
  }
}

export function attachFixture(h: ReturnType<typeof home>) {
  const fixture = new URL('./attach-fixture.ts', import.meta.url).href;
  h.env.NODE_OPTIONS = `${h.env.NODE_OPTIONS ?? ''} --import=${fixture}`.trim();
  h.env.TUI_FETCH_LOG = join(h.env.HOME, 'fetch-log');
  h.env.TUI_FETCH_MODE = join(h.env.HOME, 'fetch-mode');
  h.env.MISTRAL_API_KEY = 'fake-mistral-secret';
}
