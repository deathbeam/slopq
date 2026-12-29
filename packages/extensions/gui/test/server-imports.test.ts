import assert from 'node:assert/strict';
import test from 'node:test';

import { request, startGui } from '../../../../test/support/gui.ts';
import { localHome } from '../../../../test/support/home.ts';

const importPattern = /^\s*import\s+(?:[^'"]*?\bfrom\s+)?['"]([^'"]+)['"]/gm;
const scriptPattern = /<script\b[^>]*\bsrc=["']([^"']+)["']/g;

test('every script the GUI loads answers with JavaScript', async (t) => {
  const h = localHome(t);
  const gui = await startGui(t, h.env);
  const page = await request(gui.port, '/');
  assert.equal(page.status, 200);
  const importMap = /<script type="importmap">([\s\S]*?)<\/script>/.exec(page.body);
  assert.ok(importMap);
  const imports = (JSON.parse(importMap[1]!) as { imports?: Record<string, string> }).imports ?? {};
  const pending = [...page.body.matchAll(scriptPattern)].map((match) => match[1]!);
  assert.ok(pending.includes('/app.js'));
  const seen = new Set<string>();
  while (pending.length > 0) {
    const path = pending.pop()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const response = await request(gui.port, path);
    assert.equal(response.status, 200, path);
    const type = String(response.headers['content-type'] ?? '')
      .split(';', 1)[0]!
      .trim()
      .toLowerCase();
    assert.ok(type === 'text/javascript' || type === 'application/javascript', `${path}: ${type}`);
    for (const match of response.body.matchAll(importPattern)) {
      const specifier = match[1]!;
      const mapped =
        specifier.startsWith('/') || specifier.startsWith('.') ? specifier : imports[specifier];
      assert.ok(mapped, `${path}: unresolved import ${specifier}`);
      const url = new URL(mapped, `${gui.origin}${path}`);
      assert.equal(url.origin, gui.origin, `${path}: external import ${specifier}`);
      pending.push(`${url.pathname}${url.search}`);
    }
  }
});
