import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  createCompleter,
  readStoredImage,
  requireDirectory,
  resolvePath,
  saveImages,
  type ExtensionAPI,
  type RegisteredCommand,
  type SearchResult,
  type Session,
  type SessionState,
  type SessionSummary,
  type SessionUpdate,
  shortenText,
  type Slopq,
  sessionsDir,
} from '@slopq/cli';

import { completionSetup, executeCommand, listCommands, maxCommandChars } from './commands.ts';

const host = '127.0.0.1';
const maxBodyBytes = 1024 * 1024;
// shortcut: 32 MiB caps one send request, raise it if larger multi-image messages are needed.
const maxSendBodyBytes = 32 * 1024 * 1024;
const imageRoutes = new Set(['/api/send', '/api/command']);
const storedImageRoute = '/api/images/';
const maxPromptChars = 640;
const activeStates = new Set<SessionState>(['running', 'pending', 'waiting']);
const staticDir = join(import.meta.dirname, '..', 'static');

const importMap = `{
  "imports": {
    "@slopq/cli/transcript": "/transcript.js",
    "htm": "/vendor/htm.js",
    "markdown-it/browser": "/vendor/markdown-it.js",
    "preact": "/vendor/preact.js",
    "preact/hooks": "/vendor/preact-hooks.js"
  }
}`;

const staticTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const packageFiles: Record<string, { package: string; type: string }> = {
  '/transcript.js': { package: '@slopq/cli/transcript', type: 'text/javascript; charset=utf-8' },
  '/fonts/silkscreen-latin-400-normal.woff2': {
    package: '@fontsource/silkscreen/files/silkscreen-latin-400-normal.woff2',
    type: 'font/woff2',
  },
  '/fonts/silkscreen-latin-700-normal.woff2': {
    package: '@fontsource/silkscreen/files/silkscreen-latin-700-normal.woff2',
    type: 'font/woff2',
  },
  '/fonts/atkinson-hyperlegible-next-latin-400-normal.woff2': {
    package:
      '@fontsource/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-400-normal.woff2',
    type: 'font/woff2',
  },
  '/fonts/atkinson-hyperlegible-next-latin-700-normal.woff2': {
    package:
      '@fontsource/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-700-normal.woff2',
    type: 'font/woff2',
  },
  '/vendor/preact.js': { package: 'preact', type: 'text/javascript; charset=utf-8' },
  '/vendor/preact-hooks.js': {
    package: 'preact/hooks',
    type: 'text/javascript; charset=utf-8',
  },
  '/vendor/htm.js': { package: 'htm', type: 'text/javascript; charset=utf-8' },
  '/vendor/markdown-it.js': {
    package: 'markdown-it/browser',
    type: 'text/javascript; charset=utf-8',
  },
};

function buildCsp() {
  const hash = createHash('sha256').update(importMap).digest('base64');
  return `default-src 'none'; script-src 'self' 'sha256-${hash}'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

const chromiumCommands = [
  'chromium',
  'chromium-browser',
  'google-chrome',
  'google-chrome-stable',
  'brave-browser',
  'microsoft-edge',
  'microsoft-edge-stable',
];

interface GuiOptions {
  slopq: Slopq;
  registry: ExtensionAPI['registry'];
  cwd: string;
  initialId?: string;
  signal: AbortSignal;
  commands: readonly RegisteredCommand[];
  print(message: string): void;
  open: boolean;
}

interface SessionRow {
  id: string;
  parentId?: string;
  agent: string;
  cwd: string;
  activity: number;
  state: SessionState;
  prompt: string;
  title?: string;
  model: string;
}

interface SessionClient {
  res: ServerResponse;
  needsSnapshot: boolean;
}

function statusError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function shortPrompt(prompt: string) {
  return shortenText(prompt.replace(/\s+/g, ' ').trim(), maxPromptChars);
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
  };
}

function operationError(error: unknown): never {
  const current = error as (NodeJS.ErrnoException & { status?: number }) | undefined;
  const status = current?.status ?? (current?.code === 'ENOENT' ? 404 : 400);
  throw statusError(status, errorMessage(error));
}

function folderError(error: unknown, folder: string) {
  const notFound = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  return statusError(400, `${notFound ? 'Folder not found' : 'Cannot open folder'}: ${folder}`);
}

function securityHeaders(res: ServerResponse, csp: string) {
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res: ServerResponse, status: number, value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function stringField(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim())
    throw statusError(400, `${name} must be nonempty text`);
  return value;
}

async function drainRequest(req: IncomingMessage) {
  if (req.complete) return;
  req.resume();
  await once(req, 'end', { signal: AbortSignal.timeout(1000) }).catch(() => {});
}

async function readJson(
  req: IncomingMessage,
  limit = maxBodyBytes,
): Promise<Record<string, unknown>> {
  const contentType = req.headers['content-type'];
  const mediaType =
    typeof contentType === 'string' ? contentType.split(';', 1)[0].trim().toLowerCase() : '';
  if (mediaType !== 'application/json') throw statusError(415, 'Expected application/json');
  const length = req.headers['content-length'];
  if (length !== undefined) {
    const bytes = Number(length);
    if (!Number.isInteger(bytes) || bytes < 0) throw statusError(400, 'Invalid Content-Length');
    if (bytes > limit) throw statusError(413, 'Request body too large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((size += buffer.length) > limit) throw statusError(413, 'Request body too large');
    chunks.push(buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw statusError(400, 'Invalid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw statusError(400, 'Expected a JSON object');
  return parsed as Record<string, unknown>;
}

function decodeImages(body: Record<string, unknown>) {
  if (body.images === undefined) return undefined;
  if (
    !Array.isArray(body.images) ||
    !body.images.every((image): image is string => typeof image === 'string')
  )
    throw statusError(400, 'images must be an array of base64 strings');
  return body.images.map((image) => Buffer.from(image, 'base64'));
}

function withoutImageData(update: SessionUpdate): SessionUpdate {
  if (update.type !== 'message') return update;
  const { message } = update;
  if (!Array.isArray(message.content) || !message.content.some((block) => block.type === 'image'))
    return update;
  const saved = saveImages(message, { refresh: false });
  const content = (saved.content as typeof message.content).map((block) =>
    block.type === 'image' ? { ...block, data: null } : block,
  );
  return { ...update, message: { ...saved, content } } as SessionUpdate;
}

function expandEnv(value: string) {
  return value.replace(
    /\$\{([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|(\$\{)/g,
    (_match, braced: string | undefined, bare: string | undefined, open: string | undefined) => {
      if (open !== undefined) throw statusError(400, 'Unclosed ${ in folder path');
      const name = braced ?? bare ?? '';
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
        throw statusError(400, `Invalid environment variable in folder path: ${name || '${}'}`);
      const env = process.env[name];
      if (!env) throw statusError(400, `Environment variable ${name} is not set`);
      return env;
    },
  );
}

function stripTypes(source: string) {
  const emit = process.emitWarning;
  // stripTypeScriptTypes is synchronous; hide only its ExperimentalWarning.
  process.emitWarning = function (warning: string | Error, ...rest: unknown[]) {
    const [first] = rest;
    const type =
      typeof first === 'string'
        ? first
        : first && typeof first === 'object'
          ? (first as { type?: unknown }).type
          : undefined;
    if (type === 'ExperimentalWarning') return;
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    return stripTypeScriptTypes(source);
  } finally {
    process.emitWarning = emit;
  }
}

function readAsset(source: string, label: string) {
  try {
    return source.endsWith('.ts')
      ? Buffer.from(stripTypes(readFileSync(source, 'utf8')))
      : readFileSync(source);
  } catch (error) {
    throw new Error(`Missing GUI asset ${label}: ${errorMessage(error)}`);
  }
}

function loadAssets() {
  const assets = new Map<string, { type: string; body: Buffer }>();
  for (const entry of readdirSync(staticDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith('.d.ts')) continue;
    const dot = entry.name.lastIndexOf('.');
    if (dot < 0) continue;
    const type = staticTypes[entry.name.slice(dot)];
    if (!type) continue;
    const path = entry.name === 'index.html' ? '/' : `/${entry.name}`;
    assets.set(path, {
      type,
      body: readAsset(join(staticDir, entry.name), entry.name),
    });
  }
  for (const [path, entry] of Object.entries(packageFiles)) {
    const source = fileURLToPath(import.meta.resolve(entry.package));
    assets.set(path, { type: entry.type, body: readAsset(source, entry.package) });
  }
  const page = assets.get('/');
  if (!page) throw new Error('GUI index.html is missing');
  const entry = assets.has('/app.ts') ? '/app.ts' : assets.has('/app.js') ? '/app.js' : undefined;
  if (!entry) throw new Error('GUI entry app.ts or app.js is missing');
  const html = page.body.toString('utf8');
  if (!html.includes('<!--importmap-->') || !html.includes('<!--entry-->'))
    throw new Error('GUI index.html is missing its import map or entry');
  page.body = Buffer.from(
    html
      .replace('<!--importmap-->', `<script type="importmap">${importMap}</script>`)
      .replace('<!--entry-->', entry),
  );
  return assets;
}

function executable(name: string) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

function launchBrowser(url: string) {
  const chromium = chromiumCommands.map(executable).find(Boolean);
  const opener =
    chromium ??
    (process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'cmd'
        : executable('xdg-open'));
  if (!opener) return;
  const args = chromium
    ? [`--app=${url}`]
    : process.platform === 'win32'
      ? ['/c', 'start', '', url]
      : [url];
  try {
    spawn(opener, args, { detached: true, stdio: 'ignore' })
      .on('error', () => {})
      .unref();
  } catch {}
}

export async function runGui(options: GuiOptions): Promise<void> {
  const { slopq, registry, cwd, initialId, signal, commands, print, open } = options;
  signal.throwIfAborted();
  function resolvedFolder(value: string) {
    const expanded = expandEnv(value);
    try {
      return requireDirectory(resolvePath(cwd, expanded));
    } catch (error) {
      throw folderError(error, value);
    }
  }
  const extras = new Map<string, SessionRow>();
  function addExtra(id: string) {
    const session = slopq.session(id);
    const row = sessionRow({ ...session, activity: Date.now(), state: 'idle', prompt: '' });
    extras.set(id, row);
    return row;
  }
  const initialSessions = await slopq.ls({ signal });
  let start = initialId ?? initialSessions.find(({ parentId }) => parentId === undefined)?.id;
  if (start !== undefined && !initialSessions.some(({ id }) => id === start)) addExtra(start);
  const assets = loadAssets();
  const csp = buildCsp();
  const commandList = listCommands(slopq, commands, cwd, signal);
  let completionState:
    | {
        session: Session;
        completer: ReturnType<typeof createCompleter>;
        menu: ReturnType<typeof completionSetup>['menu'];
      }
    | undefined;
  function completionFor(session: Session) {
    if (!completionState || !isDeepStrictEqual(completionState.session, session)) {
      const { context, menu } = completionSetup(slopq, commands, session, signal);
      completionState = { session, menu, completer: createCompleter(context, registry) };
    }
    return completionState;
  }
  function resetCompletion(id: string) {
    if (completionState?.session.id === id) completionState.completer.resetCache();
  }
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest();
  const controllers = new Set<AbortController>();
  const streams = new Set<Promise<void>>();
  let port = 0;
  let origin = '';
  let hostHeader = '';
  function checkToken(value: string | undefined) {
    if (value === undefined) return false;
    const candidate = createHash('sha256').update(value).digest();
    return timingSafeEqual(tokenHash, candidate);
  }
  function requestToken(req: IncomingMessage, url: URL) {
    const header = req.headers['x-slopq-token'];
    if (typeof header === 'string') return header;
    if (
      req.method === 'GET' &&
      (url.pathname === '/api/stream' ||
        url.pathname === '/api/sessions/stream' ||
        url.pathname.startsWith(storedImageRoute))
    )
      return url.searchParams.get('token') ?? undefined;
    return undefined;
  }
  const sessionClients = new Set<SessionClient>();
  let sessionRows = new Map<string, SessionRow>();
  let refreshPromise: Promise<void> | undefined;
  let refreshQueued = false;
  let refreshTimer: NodeJS.Timeout | undefined;
  let searchQueue: Promise<unknown> = Promise.resolve();
  let lastKey: string | undefined;
  async function sessionKey() {
    const root = sessionsDir();
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      return '';
    }
    const entries = await Promise.all(
      names.map(async (name) => {
        try {
          return `${name}:${(await stat(join(root, name))).mtimeMs}`;
        } catch {
          return `${name}:0`;
        }
      }),
    );
    return entries.join('|');
  }
  async function refreshOnce() {
    const active = [...sessionRows.values()].some(({ state }) => activeStates.has(state));
    const key = active ? undefined : await sessionKey();
    if (!active && key === lastKey) return;
    let sessions: SessionSummary[];
    try {
      sessions = await slopq.ls({ signal });
    } catch {
      return;
    }
    if (key !== undefined && !refreshQueued) lastKey = key;
    const next = new Map<string, SessionRow>();
    for (const summary of sessions) {
      extras.delete(summary.id);
      next.set(summary.id, sessionRow(summary));
    }
    for (const [id, extra] of extras) {
      try {
        slopq.session(id);
      } catch {
        extras.delete(id);
        continue;
      }
      next.set(id, extra);
    }
    const upsert: SessionRow[] = [];
    const remove: string[] = [];
    for (const [id, row] of next) {
      const previous = sessionRows.get(id);
      if (!previous || !isDeepStrictEqual(previous, row)) upsert.push(row);
    }
    for (const id of sessionRows.keys()) if (!next.has(id)) remove.push(id);
    sessionRows = next;
    const changed = upsert.length > 0 || remove.length > 0;
    for (const client of sessionClients) {
      if (client.res.destroyed || client.res.writableEnded) {
        sessionClients.delete(client);
        continue;
      }
      try {
        if (client.needsSnapshot) {
          client.needsSnapshot = false;
          client.res.write(
            `data: ${JSON.stringify({ type: 'sessions', upsert: [...next.values()], remove: [], full: true })}\n\n`,
          );
        } else if (changed) {
          client.res.write(`data: ${JSON.stringify({ type: 'sessions', upsert, remove })}\n\n`);
        }
      } catch {
        sessionClients.delete(client);
      }
    }
  }
  function scheduleSessionRefresh() {
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
    if (signal.aborted || sessionClients.size === 0) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void requestSessionRefresh(false);
    }, 2000);
  }
  function requestSessionRefresh(reset = true): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    if (reset) lastKey = undefined;
    refreshQueued = true;
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
    refreshPromise ??= (async () => {
      try {
        while (refreshQueued) {
          refreshQueued = false;
          await refreshOnce();
        }
      } finally {
        refreshPromise = undefined;
        scheduleSessionRefresh();
      }
    })();
    return refreshPromise;
  }
  async function sendAndRefresh(id: string, text: string, images?: Uint8Array[]) {
    await slopq.send(id, text, images?.length ? { images } : undefined);
    void requestSessionRefresh();
  }
  function addSessionClient(res: ServerResponse) {
    const client: SessionClient = { res, needsSnapshot: true };
    sessionClients.add(client);
    function cleanup() {
      if (!sessionClients.delete(client) || sessionClients.size > 0) return;
      if (refreshTimer !== undefined) clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
    res.on('close', cleanup).on('error', cleanup);
    void requestSessionRefresh();
  }
  async function streamSession(id: string, res: ServerResponse) {
    const controller = new AbortController();
    controllers.add(controller);
    let timer: NodeJS.Timeout | undefined;
    let writing: Promise<void> = Promise.resolve();
    // waitDrain only resolves on a later abort, so closed ends flushes after shutdown already aborted.
    const closed = new Promise<void>((resolve) => {
      function done() {
        resolve();
      }
      res.once('close', done);
      controller.signal.addEventListener('abort', done, { once: true });
    });
    function waitDrain() {
      return new Promise<void>((resolve) => {
        function done() {
          res.off('drain', done);
          controller.signal.removeEventListener('abort', done);
          resolve();
        }
        res.once('drain', done);
        controller.signal.addEventListener('abort', done, { once: true });
      });
    }
    let batch = '';
    async function flush() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!batch || res.destroyed || res.writableEnded) return;
      const chunk = batch;
      batch = '';
      if (!res.write(chunk)) await Promise.race([waitDrain(), closed]);
    }
    function queueFlush() {
      writing = writing.then(flush).catch(() => controller.abort());
      return writing;
    }
    function watchEnd(error?: unknown): { error: string; missing?: boolean } {
      try {
        slopq.session(id);
      } catch {
        return { error: 'Session was deleted', missing: true };
      }
      return {
        error:
          error === undefined
            ? 'Session watch ended'
            : `Session watch failed: ${errorMessage(error)}`,
      };
    }
    function scheduleFlush() {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void queueFlush();
      }, 20);
    }
    const task = (async () => {
      res.on('close', () => controller.abort());
      let end: { error: string; missing?: boolean } | undefined;
      try {
        for await (const update of slopq.watch(id, { signal: controller.signal })) {
          if (controller.signal.aborted || res.destroyed || res.writableEnded) break;
          batch += `data: ${JSON.stringify(withoutImageData(update))}\n\n`;
          if (batch.length >= 16 * 1024) await queueFlush();
          else scheduleFlush();
        }
        if (!controller.signal.aborted) end = watchEnd();
      } catch (error) {
        end = watchEnd(error);
      } finally {
        await queueFlush();
        if (end && !controller.signal.aborted && !res.destroyed && !res.writableEnded) {
          res.write(`event: end\ndata: ${JSON.stringify(end)}\n\n`);
          void requestSessionRefresh();
        }
        if (timer !== undefined) clearTimeout(timer);
        controllers.delete(controller);
        if (!res.writableEnded) res.end();
      }
    })().finally(() => streams.delete(task));
    streams.add(task);
  }
  function openEventStream(res: ServerResponse) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
  }
  type RouteHandler = (url: URL, res: ServerResponse, body: Record<string, unknown>) => unknown;
  interface ApiRoute {
    method: 'GET' | 'POST';
    handle: RouteHandler;
  }
  function get(handle: RouteHandler): ApiRoute {
    return { method: 'GET', handle };
  }
  function post(handle: RouteHandler): ApiRoute {
    return { method: 'POST', handle };
  }
  const routes: Record<string, ApiRoute> = {
    '/api/config': get(() => ({
      initialId: start ?? null,
      cwd,
      home: process.env.HOME || homedir(),
      commands: commandList,
    })),
    '/api/sessions': get(async () => (await requestSessionRefresh(), [...sessionRows.values()])),
    '/api/sessions/stream': get((_url, res) => {
      openEventStream(res);
      addSessionClient(res);
    }),
    '/api/search': get(async (url, res) => {
      const q = url.searchParams.get('q') ?? '';
      if (!q.trim()) throw statusError(400, 'q must be nonempty text');
      const controller = new AbortController();
      const abort = controller.abort.bind(controller);
      res.on('close', abort);
      try {
        const requestSignal = AbortSignal.any([signal, controller.signal]);
        const next = searchQueue.then(() => {
          requestSignal.throwIfAborted();
          return slopq.search(q, { signal: requestSignal });
        });
        searchQueue = next.catch(() => {});
        const results = await next;
        return results.map((result: SearchResult) => ({
          ...result,
          prompt: shortPrompt(result.prompt),
          ...(result.title === undefined ? {} : { title: shortPrompt(result.title) }),
        }));
      } catch (error) {
        if (!controller.signal.aborted && !signal.aborted) operationError(error);
      } finally {
        res.off('close', abort);
      }
    }),
    '/api/agents': get((url) => {
      const cwdParam = url.searchParams.get('cwd') ?? cwd;
      if (cwdParam.length > 4096) throw statusError(400, 'cwd is too long');
      try {
        return slopq
          .agents({ cwd: resolvedFolder(cwdParam) })
          .map(({ id, description, model }) => ({
            id,
            description,
            ...(model === undefined ? {} : { model }),
          }));
      } catch (error) {
        operationError(error);
      }
    }),
    '/api/models': get(async () => {
      await registry.refresh({ allowNetwork: false, signal }).catch(() => {});
      signal.throwIfAborted();
      const models = await registry.getAvailable(undefined, { signal });
      return models.map((model) => `${model.provider}/${model.id}`).sort();
    }),
    '/api/complete': post(async (_url, _res, body) => {
      const id = stringField(body.id, 'id');
      const text = stringField(body.text, 'text');
      if (text.length > maxCommandChars) throw statusError(400, 'text is too long');
      let session: ReturnType<Slopq['session']>;
      try {
        session = slopq.session(id);
      } catch (error) {
        operationError(error);
      }
      const { completer, menu } = completionFor(session);
      const result = await completer.complete(text, menu);
      return result && result !== 'fallback' && result.items.length
        ? { items: result.items, prefix: result.prefix }
        : {};
    }),
    '/api/command': post(async (_url, _res, body) => {
      const id = stringField(body.id, 'id');
      resetCompletion(id);
      const text = stringField(body.command, 'command');
      if (!text.startsWith('/')) throw statusError(400, 'command must start with /');
      const images = decodeImages(body);
      let session: ReturnType<Slopq['session']>;
      try {
        session = slopq.session(id);
      } catch (error) {
        operationError(error);
      }
      const controller = new AbortController();
      controllers.add(controller);
      const commandSignal = AbortSignal.any([signal, controller.signal]);
      try {
        if (text.startsWith('//')) {
          await sendAndRefresh(id, text.slice(1), images);
          return { sent: true };
        }
        const result = await executeCommand({
          slopq,
          commands,
          session,
          signal: commandSignal,
          text,
        });
        if (result.kind === 'prompt') {
          await sendAndRefresh(id, text, images);
          return { sent: true };
        }
        let row: SessionRow | undefined;
        if (result.sessionId) {
          if (!extras.has(result.sessionId) && !sessionRows.has(result.sessionId)) {
            try {
              addExtra(result.sessionId);
            } catch {}
          }
          row = sessionRows.get(result.sessionId) ?? extras.get(result.sessionId);
        }
        void requestSessionRefresh();
        return {
          ...(result.output ? { output: result.output } : {}),
          ...(result.error ? { error: result.error } : {}),
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(row ? { row } : {}),
        };
      } catch (error) {
        operationError(error);
      } finally {
        controllers.delete(controller);
      }
    }),
    '/api/stream': get((url, res) => {
      const id = url.searchParams.get('id');
      if (!id) throw statusError(400, 'Missing session id');
      openEventStream(res);
      addSessionClient(res);
      streamSession(id, res);
    }),
    '/api/send': post(async (_url, _res, body) => {
      const id = stringField(body.id, 'id');
      resetCompletion(id);
      const text = stringField(body.text, 'text');
      const images = decodeImages(body);
      try {
        await sendAndRefresh(id, text, images);
        return {};
      } catch (error) {
        operationError(error);
      }
    }),
    '/api/interrupt': post((_url, _res, body) => {
      const id = stringField(body.id, 'id');
      try {
        slopq.interrupt(id);
      } catch (error) {
        operationError(error);
      }
      return {};
    }),
    '/api/new': post(async (_url, _res, body) => {
      const cwdValue = stringField(body.cwd, 'cwd');
      const agent = stringField(body.agent, 'agent');
      if (cwdValue.length > 4096) throw statusError(400, 'cwd is too long');
      if (!/^[\w-]+$/.test(agent)) throw statusError(400, 'Invalid agent name');
      if (body.model !== undefined && typeof body.model !== 'string')
        throw statusError(400, 'model must be text');
      const model = body.model?.trim();
      try {
        const id = await slopq.new({
          cwd: resolvedFolder(cwdValue),
          agent,
          ...(model ? { model } : {}),
        });
        const row = addExtra(id);
        void requestSessionRefresh();
        return { id, row };
      } catch (error) {
        operationError(error);
      }
    }),
  };
  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (url.pathname.startsWith(storedImageRoute)) {
      if (req.method !== 'GET') throw statusError(405, 'Method not allowed');
      try {
        const { body, type } = readStoredImage(url.pathname.slice(storedImageRoute.length));
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Length': String(body.length),
        });
        res.end(body);
      } catch (error) {
        operationError(error);
      }
      return;
    }
    const route = routes[url.pathname];
    if (!route) throw statusError(404, 'Not found');
    if (req.method !== route.method) throw statusError(405, 'Method not allowed');
    const body =
      route.method === 'POST'
        ? await readJson(req, imageRoutes.has(url.pathname) ? maxSendBodyBytes : maxBodyBytes)
        : {};
    const result = await route.handle(url, res, body);
    if (result !== undefined) sendJson(res, 200, result);
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    securityHeaders(res, csp);
    let url: URL | undefined;
    try {
      if (req.headers.host !== hostHeader) throw statusError(403, 'Forbidden');
      url = new URL(req.url ?? '/', origin);
      if (url.pathname.startsWith('/api/')) {
        if (!checkToken(requestToken(req, url))) throw statusError(401, 'Unauthorized');
        if (req.method === 'POST' && req.headers.origin !== origin)
          throw statusError(403, 'Forbidden');
        await handleApi(req, res, url);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD')
        throw statusError(405, 'Method not allowed');
      const asset = assets.get(url.pathname);
      if (!asset) throw statusError(404, 'Not found');
      res.writeHead(200, {
        'Content-Type': asset.type,
        'Content-Length': String(asset.body.length),
      });
      res.end(asset.body);
    } catch (error) {
      const status =
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        typeof error.status === 'number'
          ? error.status
          : 500;
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (status === 413) res.setHeader('Connection', 'close');
      // Drain unread request bodies so the client can receive the error instead of a write failure.
      await drainRequest(req);
      if (url?.pathname.startsWith('/api/')) sendJson(res, status, { error: errorMessage(error) });
      else {
        const body = Buffer.from(
          status === 403 || status === 401 ? 'Forbidden' : errorMessage(error),
        );
        res.writeHead(status, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(body.length),
        });
        res.end(body);
      }
    }
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('GUI server did not get a port'));
        return;
      }
      port = address.port;
      hostHeader = `${host}:${port}`;
      origin = `http://${hostHeader}`;
      resolve();
    });
  });
  const url = `${origin}/#${token}`;
  print(url);
  if (open) launchBrowser(url);
  async function stop() {
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
    for (const client of sessionClients) {
      if (!client.res.writableEnded) client.res.end();
    }
    sessionClients.clear();
    for (const controller of controllers) controller.abort();
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await Promise.allSettled([...streams, refreshPromise, closed]);
  }
  try {
    if (!signal.aborted)
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
  } finally {
    await stop();
  }
}
