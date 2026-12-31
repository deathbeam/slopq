// Preload shared by observers, senders and workers.
import cp from 'node:child_process';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const home = process.env.HOME;
if (!home) throw new Error('Fixture needs HOME');
const fixtureHome = home;

export function file(name: string) {
  return join(fixtureHome, name);
}

export function mark(name: string) {
  return fs.writeFileSync(file(name), '');
}

export function waiting(name: string) {
  return fs.existsSync(file(name));
}

export function pause(name: string) {
  mark(`${name}-ready`);
  const deadline = Date.now() + 60000;
  const word = new Int32Array(new SharedArrayBuffer(4));
  while (waiting(name) && Date.now() < deadline) Atomics.wait(word, 0, 0, 10);
}

const command = process.argv[2];
const observer = command === 'wait' || command === 'result';

if (observer) {
  registerHooks({
    resolve(specifier, context, next) {
      if (/\/(agent|registry)\.ts$|pi-agent-core/.test(specifier)) {
        throw new Error(`Observer loaded ${specifier}`);
      }
      return next(specifier, context);
    },
  });
}

let busyPolls = 0;
cp.spawn = new Proxy(cp.spawn, {
  apply(spawn, _, params: Parameters<typeof cp.spawn>) {
    const [cmd, args, options] = params;
    if (cmd !== 'flock' || !Array.isArray(args)) {
      if (observer) throw new Error('Observer started a runner');
      if (waiting('launch') && cmd === process.execPath) pause('launch');
      return spawn(...params);
    }
    // Prove actual directory contention before blocking, not just that a CLI was started.
    if (
      args[0] === '-x' &&
      waiting('contend') &&
      cp.spawnSync(cmd, ['-n', '3'], { stdio: options.stdio }).status === 1
    ) {
      mark(`${command}-blocked`);
    }
    if (observer && args[0] === '-n' && waiting('probe')) {
      return spawn(
        'sh',
        [
          '-c',
          `
      flock -n 3 || exit 1
      echo $$ > probe-ready
      kill -KILL ${process.pid}
      i=0; while test -e probe && test "$i" -lt 500; do sleep 0.02; i=$((i+1)); done
    `,
        ],
        options,
      );
    }
    const result = spawn(cmd, args, options);
    result.once('close', (code) => {
      if (args[0] === '-u' && waiting('unlock')) pause('unlock');
      if (observer && args[0] === '-n') {
        if (code === 1 && ++busyPolls === 2) mark(`${command}-busy`);
        if (code === 0 && waiting('observe')) pause('observe');
      }
    });
    return result;
  },
});
syncBuiltinESMExports();
