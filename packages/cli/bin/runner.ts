#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runAsOwner } from '../src/runner.ts';
import { loadSession, sessionDir } from '../src/session.ts';

const id = process.argv[2];
const handoverPath = join(sessionDir(id), 'handover');

const handover = process.argv[3]
  ? (JSON.parse(readFileSync(handoverPath, 'utf8')) as { message: string; blocked: string[] })
  : undefined;

if (handover !== undefined) rmSync(handoverPath, { force: true });
let done = false;

function fail(error: unknown) {
  if (done) process.exit(1);
  done = true;
  const message = (error instanceof Error ? error.message : String(error)) || 'Runner failed';
  const blocked = readdirSync(join(sessionDir(id), 'inbox'));
  writeFileSync(handoverPath, JSON.stringify({ message, blocked }));
  spawn(process.execPath, [import.meta.filename, id, 'handover'], {
    detached: true,
    stdio: ['ignore', 'ignore', 2, 3],
  }).unref();
  console.error(error);
  process.exit(1);
}

if (handover === undefined) {
  process.on('SIGTERM', () => process.exit(1));
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
}

runAsOwner(loadSession(id), 'run', undefined, undefined, handover)
  .catch((error) => {
    if (handover === undefined) console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    done = true;
  });
