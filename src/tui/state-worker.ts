import { parentPort, workerData } from 'node:worker_threads';
import { readSessionState } from '../runner.ts';
import type { Session } from '../session.ts';

const port = parentPort;
if (!port) throw new Error('State worker needs a parent port');
const session = workerData as Session;
port.on('message', (id: number) => {
  try {
    port.postMessage({ id, state: readSessionState(session, { nonblocking: true }) });
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
