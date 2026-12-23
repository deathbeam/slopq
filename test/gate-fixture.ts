// Preload shared by observers, senders and workers.
import cp from 'node:child_process';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const home = process.env.HOME;
if (!home) throw new Error('Fixture needs HOME');
export const file = (name: string) => join(home, name);
export const mark = (name: string) => fs.writeFileSync(file(name), '');
export const waiting = (name: string) => fs.existsSync(file(name));

export function pause(name: string) {
  mark(`${name}-ready`);
  const deadline = Date.now() + 10000;
  const word = new Int32Array(new SharedArrayBuffer(4));
  while (waiting(name) && Date.now() < deadline) Atomics.wait(word, 0, 0, 10);
}

const command = process.argv[2];
const observer = command === 'wait' || command === 'last';
cp.spawn = new Proxy(cp.spawn, {
  apply(spawn, _, args: Parameters<typeof cp.spawn>) {
    if (waiting('launch') && args[0] === process.execPath) pause('launch');
    return spawn(...args);
  },
});
if (observer) {
  cp.spawn = () => {
    throw new Error('Observer started a runner');
  };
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
cp.spawnSync = new Proxy(cp.spawnSync, {
  apply(spawnSync, _, params: Parameters<typeof cp.spawnSync>) {
    const [cmd, args, options] = params;
    if (cmd !== 'flock' || !Array.isArray(args)) return spawnSync(...params);
    // Prove actual directory contention before blocking, not just that a CLI was started.
    if (
      args[0] === '-x' &&
      waiting('contend') &&
      spawnSync(cmd, ['-n', '3'], options).status === 1
    ) {
      mark(`${command}-blocked`);
    }
    if (observer && args[0] === '-n' && waiting('probe')) {
      return spawnSync(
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
    const result = spawnSync(cmd, args, options);
    if (args[0] === '-u' && waiting('unlock')) pause('unlock');
    if (observer && args[0] === '-n') {
      if (result.status === 1 && ++busyPolls === 2) mark(`${command}-busy`);
      if (result.status === 0 && waiting('observe')) pause('observe');
    }
    return result;
  },
});
syncBuiltinESMExports();
