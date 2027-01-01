import type { ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import {
  shortenText,
  type SessionListUpdate,
  type SessionState,
  type SessionSummary,
  type Slopq,
} from '@slopq/cli';

const maxPromptChars = 640;
const watchRetryMs = 1000;

export interface SessionRow {
  id: string;
  parentId?: string;
  agent: string;
  cwd: string;
  activity: number;
  state: SessionState;
  prompt: string;
  title?: string;
  model: string;
  active: boolean;
}

function sessionRow(summary: SessionSummary): SessionRow {
  return {
    id: summary.id,
    ...(summary.parentId === undefined ? {} : { parentId: summary.parentId }),
    agent: summary.agent,
    cwd: summary.cwd,
    activity: summary.activity,
    state: summary.state,
    prompt: shortPrompt(summary.prompt),
    ...(summary.title === undefined ? {} : { title: shortPrompt(summary.title) }),
    model: summary.model,
    active: summary.active,
  };
}

export function shortPrompt(prompt: string) {
  return shortenText(prompt.replace(/\s+/g, ' ').trim(), maxPromptChars);
}

export async function createSessionFeed(options: {
  slopq: Slopq;
  signal: AbortSignal;
  initialId?: string;
}) {
  const { slopq, signal, initialId } = options;
  const extras = new Map<string, SessionRow>();
  const sessionClients = new Set<ServerResponse>();
  let sessionRows = new Map<string, SessionRow>();
  function sendSession(res: ServerResponse, update: unknown) {
    if (res.destroyed || res.writableEnded) return;
    try {
      res.write(`data: ${JSON.stringify(update)}\n\n`);
    } catch {}
  }
  function sendRows(upsert: SessionRow[], remove: string[] = []) {
    for (const res of sessionClients) sendSession(res, { type: 'sessions', upsert, remove });
  }
  async function addExtra(id: string) {
    const session = await slopq.get(id);
    const existing = sessionRows.get(id) ?? extras.get(id);
    if (existing) return existing;
    const row = sessionRow({
      ...session,
      activity: Date.now(),
      state: 'idle',
      prompt: '',
      active: false,
    });
    extras.set(id, row);
    sessionRows.set(id, row);
    sendRows([row]);
    return row;
  }
  const initialSessions = await Array.fromAsync(slopq.ls({ signal }));
  for (const summary of initialSessions) sessionRows.set(summary.id, sessionRow(summary));
  let start = initialId ?? initialSessions.find(({ parentId }) => parentId === undefined)?.id;
  if (start !== undefined && !initialSessions.some(({ id }) => id === start)) await addExtra(start);
  let watchController: AbortController | undefined;
  let watchTask: Promise<void> | undefined;
  async function applyRound(items: readonly SessionListUpdate[], replace: boolean) {
    const updated = new Set(items.flatMap((item) => ('removed' in item ? [] : [item.id])));
    for (const id of Array.from(extras.keys())) {
      if (updated.has(id)) continue;
      try {
        await slopq.get(id);
      } catch {
        extras.delete(id);
      }
    }
    const next = replace ? new Map<string, SessionRow>() : new Map(sessionRows);
    for (const item of items) {
      if ('removed' in item) next.delete(item.id);
      else {
        next.set(item.id, sessionRow(item));
        extras.delete(item.id);
      }
    }
    for (const [id, row] of extras) next.set(id, row);
    const upsert = [...next].flatMap(([id, row]) =>
      isDeepStrictEqual(sessionRows.get(id), row) ? [] : [row],
    );
    const remove = [...sessionRows.keys()].filter((id) => !next.has(id));
    sessionRows = next;
    if (upsert.length > 0 || remove.length > 0) sendRows(upsert, remove);
  }
  function addSessionClient(res: ServerResponse) {
    sessionClients.add(res);
    function cleanup() {
      if (!sessionClients.delete(res) || sessionClients.size > 0) return;
      watchController?.abort();
      watchController = undefined;
    }
    res.on('close', cleanup).on('error', cleanup);
    sendSession(res, {
      type: 'sessions',
      upsert: [...sessionRows.values()],
      remove: [],
      full: true,
    });
    startSessionWatch();
  }
  function startSessionWatch() {
    if (signal.aborted || watchController) return;
    const controller = new AbortController();
    watchController = controller;
    const watchSignal = AbortSignal.any([signal, controller.signal]);
    watchTask = (async () => {
      while (!watchSignal.aborted) {
        try {
          await applyRound(await Array.fromAsync(slopq.ls({ signal: watchSignal })), true);
        } catch {}
        let round: SessionListUpdate[] = [];
        let flushing = Promise.resolve();
        function flush() {
          if (watchSignal.aborted || !round.length) return;
          const items = round;
          round = [];
          flushing = flushing.then(() => applyRound(items, false)).catch(() => {});
        }
        try {
          for await (const item of slopq.ls({ watch: true, signal: watchSignal })) {
            round.push(item);
            if (round.length === 1) setImmediate(flush);
          }
        } catch {}
        flush();
        await flushing;
        if (watchSignal.aborted) break;
        await sleep(watchRetryMs, undefined, { signal: watchSignal }).catch(() => {});
      }
      if (watchController === controller) watchController = undefined;
    })();
  }
  async function stop() {
    watchController?.abort();
    for (const res of sessionClients) {
      if (!res.writableEnded) res.end();
    }
    sessionClients.clear();
    await watchTask;
  }
  return {
    start,
    addExtra,
    addClient: addSessionClient,
    rows: () => sessionRows.values(),
    stop,
  };
}
