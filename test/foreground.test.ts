import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { bin, home, until } from './home.ts';

function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`run terminates on ${signal} during extension registration`, async (t) => {
    const { env, fake } = home(t);
    fake();
    const dir = join(env.XDG_CONFIG_HOME, 'slopq/extensions');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'slow.mjs'),
      `export default async () => {
      console.log('registering');
      await new Promise(resolve => process.stdin.once('data', resolve));
    }`,
    );
    const cli = spawn(
      process.execPath,
      [bin, 'run', 'hello', '--agent', 'worker', '--model', 'faux/faux-1'],
      {
        cwd: env.HOME,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
    );
    const closed = once(cli, 'close');
    const stdout = text(cli.stdout);
    cli.stdout.once('data', () => cli.kill(signal));
    await closed;
    assert.equal(await stdout, 'registering\n');
    assert.equal(cli.signalCode, signal);
  });

  test(`run worker cancels the detached bash group on ${signal}`, async (t) => {
    const { env } = home(t);
    env.NODE_OPTIONS = `--import=${new URL('./tools-fixture.ts', import.meta.url)}`;
    const command = `trap '' INT TERM; sleep 20 & echo "$$ $!" > pids; wait`;
    const prompt = JSON.stringify(fauxToolCall('bash', { command }));
    const cli = spawn(
      process.execPath,
      [bin, 'run', prompt, '--agent', 'worker', '--model', 'faux/faux-1'],
      {
        cwd: env.HOME,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
        killSignal: 'SIGKILL',
      },
    );
    const closed = once(cli, 'close');
    const stdout = text(cli.stdout);
    const stderr = text(cli.stderr);
    const file = join(env.HOME, 'pids');
    await until(() => {
      assert.ok(
        cli.exitCode === null && cli.signalCode === null,
        'worker exited before bash started',
      );
      return existsSync(file) && readFileSync(file, 'utf8').includes('\n');
    });
    const [shell, child] = readFileSync(file, 'utf8').trim().split(' ').map(Number);
    try {
      cli.kill(signal);
      await closed;
      assert.ok(!existsSync(`/proc/${shell}`), 'bash survived the worker');
      await until(() => !existsSync(`/proc/${child}`), 1000);
      assert.equal(cli.signalCode, null);
      assert.ok(cli.exitCode !== null && cli.exitCode !== 0);
      assert.equal(await stdout, '');
      assert.match(await stderr, new RegExp(signal));
    } finally {
      killGroup(shell);
    }
  });
}
