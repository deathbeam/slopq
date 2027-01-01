import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  readStoredImage,
  requireDirectory,
  resolvePath,
  suggestFolders,
  withoutImageData,
  type ExtensionAPI,
  type RegisteredCommand,
  type SearchResult,
  type Session,
  type SessionDetails,
  type Slopq,
} from '@slopq/cli';

import { createGuiCommands, executeCommand, maxCommandChars } from './commands.ts';
import { createSessionFeed, shortPrompt, type SessionRow } from './session-feed.ts';

const host = '127.0.0.1';
const maxBodyBytes = 1024 * 1024;
const maxFolderEntries = 100;
// shortcut: 32 MiB caps one send request, raise it if larger multi-image messages are needed.
const maxSendBodyBytes = 32 * 1024 * 1024;
const imageRoutes = new Set(['/api/send', '/api/command']);
const storedImageRoute = '/api/images/';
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

function statusError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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
  const feed = await createSessionFeed({ slopq, signal, initialId });
  function resolvedFolder(value: string) {
    const expanded = expandEnv(value);
    try {
      return requireDirectory(resolvePath(cwd, expanded));
    } catch (error) {
      throw folderError(error, value);
    }
  }
  const assets = loadAssets();
  const csp = buildCsp();
  const commandList = createGuiCommands(slopq, registry, commands, cwd, signal, {
    // Page commands always run in a chat, so list their attached forms even before one exists.
    id: 'attached',
    agent: '',
    model: '',
    tools: [],
    systemPrompt: '',
    cwd,
  }).list;
  let completionState:
    | {
        session: Session;
        commands: ReturnType<typeof createGuiCommands>;
      }
    | undefined;
  function completionFor(session: SessionDetails) {
    const {
      activity: _activity,
      state: _state,
      prompt: _prompt,
      error: _error,
      ...metadata
    } = session;
    if (!completionState || !isDeepStrictEqual(completionState.session, metadata)) {
      completionState = {
        session: metadata,
        commands: createGuiCommands(slopq, registry, commands, session.cwd, signal, metadata),
      };
    }
    return completionState;
  }
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest();
  const controllers = new Set<AbortController>();
  const streams = new Set<Promise<void>>();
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
    async function watchEnd(error?: unknown): Promise<{ error: string; missing?: boolean }> {
      try {
        await slopq.get(id);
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
        for await (const update of slopq.logs(id, {
          watch: true,
          signal: controller.signal,
        })) {
          if (controller.signal.aborted || res.destroyed || res.writableEnded) break;
          batch += `data: ${JSON.stringify(withoutImageData(update))}\n\n`;
          if (batch.length >= 16 * 1024) await queueFlush();
          else scheduleFlush();
        }
        if (!controller.signal.aborted) end = await watchEnd();
      } catch (error) {
        end = await watchEnd(error);
      } finally {
        await queueFlush();
        if (end && !controller.signal.aborted && !res.destroyed && !res.writableEnded) {
          res.write(`event: end\ndata: ${JSON.stringify(end)}\n\n`);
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
      initialId: feed.start ?? null,
      cwd,
      home: process.env.HOME || homedir(),
      commands: commandList,
    })),
    '/api/sessions/stream': get((_url, res) => {
      openEventStream(res);
      feed.addClient(res);
    }),
    '/api/search': get(async (url, res) => {
      const q = url.searchParams.get('q') ?? '';
      if (!q.trim()) throw statusError(400, 'q must be nonempty text');
      const controller = new AbortController();
      const abort = controller.abort.bind(controller);
      res.on('close', abort);
      try {
        const requestSignal = AbortSignal.any([signal, controller.signal]);
        const results = await slopq.search(q, { signal: requestSignal });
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
    '/api/agents': get(async (url) => {
      const cwdParam = url.searchParams.get('cwd') ?? cwd;
      if (cwdParam.length > 4096) throw statusError(400, 'cwd is too long');
      try {
        return (await slopq.agents({ cwd: resolvedFolder(cwdParam) })).map(
          ({ id, description, model }) => ({
            id,
            description,
            ...(model === undefined ? {} : { model }),
          }),
        );
      } catch (error) {
        operationError(error);
      }
    }),
    '/api/folders': get(async (url) => {
      const text = url.searchParams.get('text') ?? '';
      if (text.length > 4096) throw statusError(400, 'text is too long');
      try {
        return (await suggestFolders(text, () => feed.rows(), resolvedFolder)).slice(
          0,
          maxFolderEntries,
        );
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
      let session: SessionDetails;
      try {
        session = await slopq.get(id);
      } catch (error) {
        operationError(error);
      }
      const { commands: sessionCommands } = completionFor(session);
      const result = await sessionCommands.complete(text);
      return result && result !== 'fallback' && result.items.length
        ? { items: result.items, prefix: result.prefix }
        : {};
    }),
    '/api/command': post(async (_url, _res, body) => {
      const id = stringField(body.id, 'id');
      const text = stringField(body.command, 'command');
      if (!text.startsWith('/')) throw statusError(400, 'command must start with /');
      const images = decodeImages(body);
      let session: Session;
      try {
        session = await slopq.get(id);
      } catch (error) {
        operationError(error);
      }
      const controller = new AbortController();
      controllers.add(controller);
      const commandSignal = AbortSignal.any([signal, controller.signal]);
      try {
        if (text.startsWith('//')) {
          await slopq.send(id, text.slice(1), { images });
          return { sent: true };
        }
        const result = await executeCommand({
          slopq,
          registry,
          commands,
          session,
          signal: commandSignal,
          text,
        });
        if (result.kind === 'prompt') {
          await slopq.send(id, text, { images });
          return { sent: true };
        }
        completionState = undefined;
        let row: SessionRow | undefined;
        if (result.sessionId) {
          try {
            row = await feed.addExtra(result.sessionId);
          } catch {}
        }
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
      feed.addClient(res);
      streamSession(id, res);
    }),
    '/api/send': post(async (_url, _res, body) => {
      const id = stringField(body.id, 'id');
      const text = stringField(body.text, 'text');
      const images = decodeImages(body);
      try {
        await slopq.send(id, text, { images });
        return {};
      } catch (error) {
        operationError(error);
      }
    }),
    '/api/cancel': post((_url, _res, body) => {
      const id = stringField(body.id, 'id');
      try {
        slopq.cancel(id);
      } catch (error) {
        operationError(error);
      }
      return {};
    }),
    '/api/settle': post(async (_url, _res, body) => {
      const id = stringField(body.id, 'id');
      try {
        await slopq.settle(id);
        return {};
      } catch (error) {
        operationError(error);
      }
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
        const row = await feed.addExtra(id);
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
  server.listen(1337, host);
  try {
    await once(server, 'listening');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    server.listen(0, host);
    await once(server, 'listening');
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('GUI server did not get a port');
  const port = address.port;
  hostHeader = `${host}:${port}`;
  origin = `http://${hostHeader}`;
  const url = `${origin}/#token=${token}`;
  print(url);
  if (open) launchBrowser(url);
  async function stop() {
    const feedStopped = feed.stop();
    for (const controller of controllers) controller.abort();
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await Promise.allSettled([...streams, feedStopped, closed]);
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
