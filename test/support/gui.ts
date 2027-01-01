import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { bin, localHome, until } from './home.ts';

export interface GuiProcess {
  child: ChildProcess;
  port: number;
  token: string;
  origin: string;
  errors: () => string;
  stop: () => Promise<number | null>;
}

export interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface SseEvent {
  event: string;
  data: string;
}

export interface Stream {
  status: number;
  headers: IncomingHttpHeaders;
  messages: unknown[];
  events: SseEvent[];
  closed: Promise<void>;
  close: () => void;
}

export function writePrompt(h: ReturnType<typeof localHome>, id: string, text: string) {
  writeFileSync(
    h.path(id, 'messages.jsonl'),
    `${JSON.stringify({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() })}\n`,
  );
}

export async function startGui(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  args: readonly string[] = [],
): Promise<GuiProcess> {
  const child = spawn(process.execPath, [bin, 'gui', '--no-open', ...args], {
    env,
    cwd: env.HOME,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  let stopped = false;
  async function stop() {
    if (!stopped) {
      stopped = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT');
    }
    return Promise.race([
      exit,
      sleep(7000).then(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        return null;
      }),
    ]);
  }
  t.after(async () => {
    await stop();
  });
  let found: string | undefined;
  await until(() => {
    found ??= /http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+/.exec(stdout)?.[0];
    return found !== undefined || child.exitCode !== null;
  }, 15000);
  if (!found || child.exitCode !== null)
    assert.fail(`GUI did not start (exit ${String(child.exitCode)}): ${stderr}`);
  const parsed = new URL(found);
  return {
    child,
    port: Number(parsed.port),
    token: new URLSearchParams(parsed.hash.slice(1)).get('token') ?? '',
    origin: parsed.origin,
    errors: () => stderr,
    stop,
  };
}

export function request(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${port}`,
      ...options.headers,
    };
    const keys = new Set(Object.keys(headers).map((key) => key.toLowerCase()));
    if (options.body !== undefined && !keys.has('content-length') && !keys.has('transfer-encoding'))
      headers['content-length'] = String(Buffer.byteLength(options.body));
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers,
        setHost: false,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', (error) => {
      // The server can answer and close before a rejected large body finishes writing.
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
    });
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

export function postGui(
  gui: Pick<GuiProcess, 'port' | 'token' | 'origin'>,
  path: string,
  body: unknown,
) {
  return request(gui.port, path, {
    method: 'POST',
    headers: {
      'x-slopq-token': gui.token,
      origin: gui.origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

export function getGui(gui: Pick<GuiProcess, 'port' | 'token' | 'origin'>, path: string) {
  return request(gui.port, path, { headers: { 'x-slopq-token': gui.token } });
}

export function openStream(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const messages: unknown[] = [];
    const events: SseEvent[] = [];
    let buffer = '';
    let resolveClosed: () => void = () => {};
    const closed = new Promise<void>((done) => {
      resolveClosed = done;
    });
    let settled = false;
    function parse(block: string) {
      if (!block.trim()) return;
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (!data.length) return;
      const value = data.join('\n');
      events.push({ event, data: value });
      if (event === 'message') {
        try {
          messages.push(JSON.parse(value));
        } catch {}
      }
    }
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { host: `127.0.0.1:${port}`, ...headers },
        setHost: false,
        agent: false,
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let index = buffer.indexOf('\n\n');
          while (index >= 0) {
            parse(buffer.slice(0, index));
            buffer = buffer.slice(index + 2);
            index = buffer.indexOf('\n\n');
          }
        });
        res.on('end', () => {
          if (buffer) parse(buffer);
          resolveClosed();
        });
        res.on('close', () => resolveClosed());
        settled = true;
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          messages,
          events,
          closed,
          close: () => req.destroy(),
        });
      },
    );
    req.on('error', (error) => {
      if (!settled) reject(error);
      resolveClosed();
    });
    req.end();
  });
}
