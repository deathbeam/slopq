#!/usr/bin/env node
import { runAsOwner } from '../src/runner.ts';
import { loadSession } from '../src/session.ts';

runAsOwner(loadSession(process.argv[2]), 'run').catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
