import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { request, startGui } from '../../../../test/support/gui.ts';
import { localHome } from '../../../../test/support/home.ts';

test('token, Host and Origin guards reject unauthorized requests', async (t) => {
  const h = localHome(t);
  const gui = await startGui(t, h.env);
  const other = await startGui(t, h.env);
  assert.match(gui.token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(gui.token, other.token);

  assert.equal((await request(gui.port, '/api/config')).status, 401);
  assert.equal(
    (await request(gui.port, '/api/config', { headers: { 'x-slopq-token': 'wrong' } })).status,
    401,
  );
  const config = await request(gui.port, '/api/config', {
    headers: { 'x-slopq-token': gui.token },
  });
  assert.equal(config.status, 200);
  const configBody = JSON.parse(config.body) as {
    initialId: string | null;
    cwd: string;
    home: string;
    commands: { name: string }[];
  };
  assert.equal(configBody.initialId, null);
  assert.equal(configBody.cwd, h.env.HOME);
  assert.equal(configBody.home, h.env.HOME);
  assert.ok(Array.isArray(configBody.commands));
  assert.ok(configBody.commands.some((command) => command.name === 'help'));
  assert.ok(!configBody.commands.some((command) => command.name === 'gui'));

  const page = await request(gui.port, '/');
  assert.equal(page.status, 200);
  assert.ok(!page.body.includes(gui.token));
  const csp = String(page.headers['content-security-policy'] ?? '');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /font-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  const importMap = /<script type="importmap">([\s\S]*?)<\/script>/.exec(page.body);
  assert.ok(importMap);
  const hash = createHash('sha256').update(importMap[1]).digest('base64');
  assert.ok(csp.includes(`script-src 'self' 'sha256-${hash}'`), csp);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['access-control-allow-origin'], undefined);

  for (const path of ['/', '/api/config']) {
    const response = await request(gui.port, path, {
      headers: { host: 'evil.example', 'x-slopq-token': gui.token },
    });
    assert.equal(response.status, 403, path);
  }
  assert.equal((await request(gui.port, '/', { headers: { host: '127.0.0.1:1' } })).status, 403);

  const body = JSON.stringify({ id: 'missing', text: 'hello' });
  for (const origin of [undefined, 'http://127.0.0.1:1', 'http://evil.example']) {
    const response = await request(gui.port, '/api/send', {
      method: 'POST',
      headers: {
        'x-slopq-token': gui.token,
        'content-type': 'application/json',
        ...(origin === undefined ? {} : { origin }),
      },
      body,
    });
    assert.equal(response.status, 403, String(origin));
    assert.equal(response.headers['access-control-allow-origin'], undefined);
  }
  const allowedOrigin = await request(gui.port, '/api/send', {
    method: 'POST',
    headers: {
      'x-slopq-token': gui.token,
      origin: gui.origin,
      'content-type': 'application/json',
    },
    body,
  });
  assert.equal(allowedOrigin.status, 400);

  assert.equal((await request(gui.port, '/api/stream?id=missing')).status, 401);
  assert.equal((await request(gui.port, '/api/stream?id=missing&token=wrong')).status, 401);
  assert.equal((await request(gui.port, '/api/sessions/stream')).status, 401);
  assert.equal((await request(gui.port, '/api/sessions/stream?token=wrong')).status, 401);
});

test('static files are a fixed set and request bodies are capped', async (t) => {
  const h = localHome(t);
  const gui = await startGui(t, h.env);
  for (const [path, type, needle] of [
    ['/', 'text/html', '<!doctype html>'],
    ['/app.ts', 'text/javascript', 'function App'],
    ['/state.ts', 'text/javascript', 'reconnect'],
    ['/ui.ts', 'text/javascript', 'function Icon'],
    ['/chat.ts', 'text/javascript', 'function Chat'],
    ['/images.ts', 'text/javascript', 'imageViews'],
    ['/sidebar.ts', 'text/javascript', 'function Sidebar'],
    ['/sessions.ts', 'text/javascript', 'buildSidebar'],
    ['/markdown.ts', 'text/javascript', 'renderMarkdownBlocks'],
    ['/transcript.js', 'text/javascript', 'createTranscript'],
    ['/chat-window.ts', 'text/javascript', 'chatWindow'],
    ['/clock.ts', 'text/javascript', 'createClock'],
    ['/creature.ts', 'text/javascript', 'creatureSvg'],
    ['/style.css', 'text/css', 'light-dark'],
    ['/favicon.svg', 'image/svg+xml', '<svg'],
    ['/vendor/preact.js', 'text/javascript', 'createElement'],
    ['/vendor/preact-hooks.js', 'text/javascript', 'useState'],
    ['/vendor/htm.js', 'text/javascript', 'export default function'],
    ['/vendor/markdown-it.js', 'text/javascript', 'markdown-it'],
  ] as const) {
    const response = await request(gui.port, path);
    assert.equal(response.status, 200, path);
    assert.ok((response.headers['content-type'] ?? '').startsWith(type), path);
    assert.ok(response.body.includes(needle), path);
  }
  for (const font of [
    'silkscreen-latin-400-normal',
    'silkscreen-latin-700-normal',
    'atkinson-hyperlegible-next-latin-400-normal',
    'atkinson-hyperlegible-next-latin-700-normal',
  ]) {
    const response = await request(gui.port, `/fonts/${font}.woff2`);
    assert.equal(response.status, 200, font);
    assert.ok((response.headers['content-type'] ?? '').startsWith('font/woff2'), font);
    assert.ok(response.body.length > 1000, font);
  }
  for (const path of [
    '/package.json',
    '/index.html',
    '/app.js',
    '/htm.d.ts',
    '/static/app.ts',
    '/../package.json',
    '/%2e%2e/package.json',
    '/vendor/../package.json',
    '/vendor/unknown.js',
    '/fonts/unknown.woff2',
    '/api/unknown',
  ]) {
    const response = await request(gui.port, path, {
      headers: { 'x-slopq-token': gui.token },
    });
    assert.equal(response.status, 404, path);
  }
  assert.equal((await request(gui.port, '/', { method: 'POST' })).status, 405);

  const headers = {
    'x-slopq-token': gui.token,
    origin: gui.origin,
    'content-type': 'application/json',
  };
  const huge = JSON.stringify({ id: 'missing', pad: 'a'.repeat(1024 * 1024) });
  assert.equal(
    (await request(gui.port, '/api/interrupt', { method: 'POST', headers, body: huge })).status,
    413,
  );
  assert.equal(
    (
      await request(gui.port, '/api/interrupt', {
        method: 'POST',
        headers: { ...headers, 'transfer-encoding': 'chunked' },
        body: huge,
      })
    ).status,
    413,
  );
  const sendHuge = JSON.stringify({ id: 'missing', text: 'a'.repeat(1024 * 1024) });
  assert.equal(
    (await request(gui.port, '/api/send', { method: 'POST', headers, body: sendHuge })).status,
    400,
  );
  assert.equal(
    (
      await request(gui.port, '/api/send', {
        method: 'POST',
        headers: { ...headers, 'x-slopq-token': 'wrong' },
        body: sendHuge,
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request(gui.port, '/api/send', {
        method: 'POST',
        headers: { ...headers, origin: 'http://evil.example' },
        body: sendHuge,
      })
    ).status,
    403,
  );
  for (const contentType of ['text/plain', 'application/jsonp', 'application/json-extra']) {
    assert.equal(
      (
        await request(gui.port, '/api/send', {
          method: 'POST',
          headers: { ...headers, 'content-type': contentType },
          body: '{}',
        })
      ).status,
      415,
      contentType,
    );
  }
  assert.equal(
    (
      await request(gui.port, '/api/send', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json; charset=utf-8' },
        body: '{}',
      })
    ).status,
    400,
  );
  assert.equal(
    (await request(gui.port, '/api/send', { method: 'POST', headers, body: '{' })).status,
    400,
  );
  assert.equal(
    (
      await request(gui.port, '/api/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: 'missing', text: '   ' }),
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request(gui.port, '/api/new', {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: h.env.HOME, agent: '../bad' }),
      })
    ).status,
    400,
  );
});
