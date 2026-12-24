import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { fauxToolCall, type JsonObject, validateToolArguments } from '@earendil-works/pi-ai';

import { sessionConfig } from '../../src/session.ts';
import { capToolResult } from '../../src/truncate.ts';
import { localHome } from '../home.ts';
import { directTools } from '../tool-helpers.ts';

const base = 'https://api.keenable.ai/v1';
const publicHeaders = { 'Content-Type': 'application/json', 'X-Keenable-Title': 'pi-keenable' };
const privateHeaders = { 'Content-Type': 'application/json', 'X-API-Key': 'fake-key' };
const cap = 50 * 1024;
const marker = '[output truncated]';
const suffix = `\n${marker}`;

function savedPath(text: string) {
  const match = /\[output truncated; full output: ([^\n]+)\]/.exec(text);
  assert.ok(match, text.slice(-300));
  return match[1];
}

async function setup(
  t: TestContext,
  respond: (signal: AbortSignal, url: string) => Response | Promise<Response>,
) {
  const { env } = localHome(t);
  const dir = join(env.HOME, 'spills');
  mkdirSync(dir);
  t.mock.method(os, 'tmpdir', () => dir);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  let reads = 0;
  Object.defineProperty(env, 'KEENABLE_API_KEY', {
    configurable: true,
    get() {
      reads++;
    },
  });
  const calls: object[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { signal, method = 'GET', headers, body } = init;
    assert.ok(signal instanceof AbortSignal);
    calls.push({ url, method, headers, body });
    return respond(signal, url);
  });
  const tools = await directTools(sessionConfig({ model: 'faux/faux-1', cwd: env.HOME }));
  assert.equal(reads, 0, 'registration read the API key');
  delete env.KEENABLE_API_KEY;
  assert.deepEqual(calls, []);
  const search = tools.get('web_search');
  const fetch = tools.get('web_fetch');
  assert.ok(search && fetch);
  const searchTool = search;
  const fetchTool = fetch;
  function run(tool: typeof searchTool, args: JsonObject, signal?: AbortSignal) {
    const prepared = (tool.prepareArguments?.(args) ?? args) as JsonObject;
    const call = fauxToolCall(tool.name, prepared);
    return tool.execute('id', validateToolArguments(tool, call), signal, undefined);
  }
  return {
    dir,
    env,
    calls,
    search: searchTool,
    fetch: fetchTool,
    searchWeb: (args: JsonObject, signal?: AbortSignal) => run(searchTool, args, signal),
    fetchPage: (args: JsonObject, signal?: AbortSignal) => run(fetchTool, args, signal),
  };
}

test('Keenable registers plain schemas with required strings and bounded options', async (t) => {
  const { search, fetch } = await setup(t, () => assert.fail('unexpected fetch'));
  function validate(tool: typeof search, args: JsonObject) {
    return validateToolArguments(
      tool,
      fauxToolCall(tool.name, (tool.prepareArguments?.(args) ?? args) as JsonObject),
    );
  }
  for (const tool of [search, fetch]) {
    assert.deepEqual(tool.parameters, JSON.parse(JSON.stringify(tool.parameters)));
    assert.throws(() => validate(tool, {}), /Validation failed/);
  }
  for (const max_results of [0, 51]) {
    assert.throws(() => validate(search, { query: 'q', max_results }), /max_results/);
  }
  for (const max_results of [1, 50]) validate(search, { query: 'q', max_results });
  validate(fetch, { url: 'u', max_chars: 1, live: true, prompt: 'x'.repeat(2000) });
  assert.throws(() => validate(fetch, { url: 'u', max_chars: 0 }), /max_chars/);
  assert.throws(() => validate(fetch, { url: 'u', live: 'no' }), /live/);
  assert.throws(() => validate(fetch, { url: 'u', prompt: 'x'.repeat(2001) }), /prompt/);
  assert.throws(() => validate(search, { query: 'q', site: {} }), /site/);
  assert.throws(() => validate(search, { query: 'q', site: ['a', 'b'] }), /site/);
  assert.throws(() => validate(search, { query: 'q', max_results: {} }), /max_results/);
  assert.throws(() => validate(search, { query: 'q', max_results: [1, 2] }), /max_results/);
  assert.throws(() => validate(fetch, { url: 'u', prompt: {} }), /prompt/);
  assert.throws(() => validate(fetch, { url: 'u', prompt: ['a', 'b'] }), /prompt/);
  assert.throws(() => validate(fetch, { url: 'u', max_chars: {} }), /max_chars/);
  assert.throws(() => validate(fetch, { url: 'u', live: [true, false] }), /live/);
  assert.deepEqual(validate(search, { query: 'q', max_results: '2' }), {
    query: 'q',
    max_results: 2,
  });
  assert.deepEqual(validate(fetch, { url: 'u', max_chars: '2', live: 'true' }), {
    url: 'u',
    max_chars: 2,
    live: true,
  });
});

test('preparation copies frozen calls without changing required nonblank strings', async (t) => {
  const { calls, searchWeb, fetchPage } = await setup(t, (_signal, url) =>
    Response.json(url.includes('/search') ? {} : { results: [{ url: 'resolved', content: 'ok' }] }),
  );
  const searchArgs = Object.freeze({
    query: ' null ',
    site: ' example.org ',
    published_after: ' ',
    max_results: null,
  });
  const fetchArgs = Object.freeze({ url: ' null ', prompt: ' help ', live: null });
  await searchWeb(searchArgs);
  await fetchPage(fetchArgs);
  assert.deepEqual(searchArgs, {
    query: ' null ',
    site: ' example.org ',
    published_after: ' ',
    max_results: null,
  });
  assert.deepEqual(fetchArgs, { url: ' null ', prompt: ' help ', live: null });
  assert.deepEqual(calls, [
    {
      url: `${base}/search/public`,
      method: 'POST',
      headers: publicHeaders,
      body: '{"query":" null ","site":"example.org"}',
    },
    {
      url: `${base}/fetch/public`,
      method: 'POST',
      headers: publicHeaders,
      body: JSON.stringify({ urls: [' null '], content: { prompt: 'help' } }),
    },
  ]);
});

test('null and whitespace-only required arguments are rejected before fetch', async (t) => {
  const { calls, searchWeb, fetchPage } = await setup(t, () => assert.fail('unexpected fetch'));
  for (const value of [null, '', ' \t\n']) {
    await assert.rejects(async () => searchWeb({ query: value }), /query/);
    await assert.rejects(async () => fetchPage({ url: value }), /url/);
  }
  assert.deepEqual(calls, []);
});

test('web_search posts trimmed filters, preserves query and returns ranked Markdown and details', async (t) => {
  const first = { title: 'Doc', url: 'https://example.org/a' };
  const second = { title: 'Next', url: 'u' };
  const results = [
    { ...first, description: 'About', published_at: '2026-01-02', snippet: '**fact**' },
    { ...second, description: null, published_at: null, snippet: null },
  ];
  const { env, calls, searchWeb } = await setup(t, () => Response.json({ results }));
  const output = await searchWeb({
    query: ' hi ',
    site: ' example.org ',
    max_results: 50,
    published_after: ' 7d',
    published_before: '2026-01-03 ',
  });
  assert.deepEqual(output, {
    content: [
      {
        type: 'text',
        text: '## Doc\nURL: https://example.org/a\nAbout\nPublished: 2026-01-02\n\n**fact**\n\n## Next\nURL: u',
      },
    ],
    details: { results: [first, second] },
  });
  env.KEENABLE_API_KEY = 'fake-key';
  await searchWeb({ query: 'null', site: '  ', published_after: '', published_before: ' null ' });
  assert.deepEqual(calls, [
    {
      url: `${base}/search/public`,
      method: 'POST',
      headers: publicHeaders,
      body: JSON.stringify({
        query: ' hi ',
        site: 'example.org',
        max_results: 50,
        published_after: '7d',
        published_before: '2026-01-03',
      }),
    },
    { url: `${base}/search`, method: 'POST', headers: privateHeaders, body: '{"query":"null"}' },
  ]);
});

test('web_fetch posts nested options without slicing returned content', async (t) => {
  const page = { title: 'Title', url: 'canonical', content: '😀abc' };
  const { env, calls, fetchPage } = await setup(t, () => Response.json({ results: [page] }));
  const output = await fetchPage({
    url: 'https://x/a?b=1&c=#x',
    max_chars: 1,
    live: true,
    prompt: '  a + b?\n',
  });
  assert.deepEqual(output, {
    content: [{ type: 'text', text: '# Title\ncanonical\n\n😀abc' }],
    details: { title: 'Title', chars: 4 },
  });
  env.KEENABLE_API_KEY = 'fake-key';
  await fetchPage({ url: ' null ', live: false, prompt: ' \t ' });
  assert.deepEqual(calls, [
    {
      url: `${base}/fetch/public`,
      method: 'POST',
      headers: publicHeaders,
      body: JSON.stringify({
        urls: ['https://x/a?b=1&c=#x'],
        content: { max_chars: 1, prompt: 'a + b?' },
        retrieval: { max_age_hours: 0 },
      }),
    },
    {
      url: `${base}/fetch`,
      method: 'POST',
      headers: privateHeaders,
      body: JSON.stringify({ urls: [' null '] }),
    },
  ]);
});

test('web_fetch marks pages that Keenable already cut to max_chars', async (t) => {
  let page = {};
  const { fetchPage } = await setup(t, () => Response.json({ results: [{ url: 'u', ...page }] }));
  for (const [content, truncated, expected] of [
    ['abc', true, 'abc\n[output truncated]'],
    ['ab...', true, 'ab...\n[output truncated]'],
    ['abc', false, 'abc'],
  ] as const) {
    page = { content, truncated, total_chars: truncated ? 100 : content.length };
    assert.deepEqual(await fetchPage({ url: 'u', max_chars: content.length }), {
      content: [{ type: 'text', text: `# u\nu\n\n${expected}` }],
      details: { title: 'u', chars: content.length },
    });
  }
});

test('web_fetch throws the code and message from a page error in HTTP 200', async (t) => {
  const { fetchPage } = await setup(t, () =>
    Response.json({
      status: 'failed',
      results: [
        {
          url: 'u',
          status: 'no_content',
          error: {
            status: 404,
            error: 'Not found',
            message: 'The page does not exist.',
            code: 'page_not_found',
            type: 'target_error',
            retryable: false,
          },
        },
      ],
    }),
  );
  await assert.rejects(fetchPage({ url: 'u' }), {
    message: 'Keenable page_not_found: The page does not exist.',
  });
});

test('strict-model nulls omit only optionals; empty responses use source fallbacks', async (t) => {
  const { calls, searchWeb, fetchPage } = await setup(t, (_signal, url) =>
    Response.json(url.includes('/search') ? {} : { results: [{ url: 'resolved', title: null }] }),
  );
  for (const value of [null, 'null', ['null']]) {
    const search = await searchWeb({
      query: 'null',
      site: value,
      max_results: value,
      published_after: value,
      published_before: value,
    });
    const page = await fetchPage({ url: 'null', live: value, prompt: value, max_chars: value });
    assert.deepEqual(search, {
      content: [{ type: 'text', text: 'No results.' }],
      details: { results: [] },
    });
    assert.deepEqual(page, {
      content: [{ type: 'text', text: '# null\nresolved\n\n' }],
      details: { title: 'null', chars: 0 },
    });
    assert.deepEqual(calls.splice(0), [
      {
        url: `${base}/search/public`,
        method: 'POST',
        headers: publicHeaders,
        body: '{"query":"null"}',
      },
      {
        url: `${base}/fetch/public`,
        method: 'POST',
        headers: publicHeaders,
        body: JSON.stringify({ urls: ['null'] }),
      },
    ]);
  }
});

test('HTTP 200 malformed JSON and non-object payloads have concise Keenable errors', async (t) => {
  let body = '{';
  const { searchWeb, fetchPage } = await setup(
    t,
    () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );
  await assert.rejects(searchWeb({ query: 'q' }), /Keenable: invalid JSON/);
  await assert.rejects(fetchPage({ url: 'u' }), /Keenable: invalid JSON/);
  for (const value of [null, [], 'text', 1]) {
    body = JSON.stringify(value);
    await assert.rejects(searchWeb({ query: 'q' }), /Keenable: invalid response/);
    await assert.rejects(fetchPage({ url: 'u' }), /Keenable: invalid response/);
  }
});

test('HTTP 200 search entries and fetch fields are validated before formatting', async (t) => {
  let payload: unknown = {};
  const { dir, searchWeb, fetchPage } = await setup(t, () => Response.json(payload));
  const invalidSearch: unknown[] = [
    { results: null },
    { results: {} },
    { results: [null] },
    { results: [[]] },
    { results: [{ title: 'T' }] },
    { results: [{ url: 'u' }] },
    { results: [{ title: 1, url: 'u' }] },
    { results: [{ title: 'T', url: null }] },
    ...['description', 'published_at', 'snippet'].map((key) => ({
      results: [{ title: 'T', url: 'u', [key]: 42 }],
    })),
  ];
  for (const value of invalidSearch) {
    payload = value;
    await assert.rejects(searchWeb({ query: 'q' }), /Keenable: invalid response/);
  }
  for (const value of [
    {},
    { results: null },
    { results: {} },
    { results: 'no' },
    { results: [] },
    { results: [{ url: 'u' }, { url: 'u' }] },
    { results: [null] },
    { results: [[]] },
    { results: [{}] },
    { results: [{ url: null }] },
    { results: [{ url: 1 }] },
    { results: [{ url: 'u', content: null }] },
    { results: [{ url: 'u', content: 42 }] },
    { results: [{ url: 'u', title: 42 }] },
    { results: [{ url: 'u', title: [] }] },
    { results: [{ url: 'u', content: 'short', truncated: 'true' }] },
    { results: [{ url: 'u', error: null }] },
    { results: [{ url: 'u', error: [] }] },
    { results: [{ url: 'u', error: { code: 'page_not_found' } }] },
    { results: [{ url: 'u', error: { message: 'Missing code' } }] },
  ]) {
    payload = value;
    await assert.rejects(fetchPage({ url: 'u' }), /Keenable: invalid response/);
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('web_fetch trusts the server cap and never spills', async (t) => {
  const content = 'a'.repeat(50000);
  const { dir, calls, fetchPage } = await setup(t, () =>
    Response.json({ results: [{ url: 'u', content, truncated: true, total_chars: 60000 }] }),
  );
  const limitedResult = await fetchPage({ url: 'u' });
  const limited = capToolResult(limitedResult) ?? limitedResult;
  assert.deepEqual(limited, {
    content: [{ type: 'text', text: `# u\nu\n\n${content}${suffix}` }],
    details: { title: 'u', chars: 50000 },
  });
  assert.deepEqual(calls, [
    {
      url: `${base}/fetch/public`,
      method: 'POST',
      headers: publicHeaders,
      body: JSON.stringify({ urls: ['u'] }),
    },
  ]);
  assert.deepEqual(readdirSync(dir), []);
});

test('web_fetch saves over-cap core text once when the page was already shortened', async (t) => {
  const content = 'a'.repeat(60000);
  const { dir, fetchPage } = await setup(t, () =>
    Response.json({
      results: [{ url: 'u', content, truncated: true, total_chars: 70000 }],
    }),
  );
  const result = await fetchPage({ url: 'u' });
  const original = result.content[0];
  assert.ok(original?.type === 'text');
  assert.equal(original.text, `# u\nu\n\n${content}${suffix}`);
  const capped = capToolResult(result) ?? result;
  const part = capped.content[0];
  assert.ok(part.type === 'text');
  assert.ok(part.text.startsWith(`# u\nu\n\n${'a'.repeat(100)}`));
  const path = savedPath(part.text);
  assert.ok(part.text.endsWith(`[output truncated; full output: ${path}]`));
  assert.equal(part.text.split('[output truncated').length - 1, 1);
  const head = part.text.slice(0, part.text.lastIndexOf('\n[output truncated;'));
  assert.equal(Buffer.byteLength(head), cap);
  assert.equal(readFileSync(path, 'utf8'), `# u\nu\n\n${content}${suffix}`);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readdirSync(dir).length, 1);
});

test('HTTP errors include exactly the status and first 300 body characters without retries', async (t) => {
  const body = 'é'.repeat(300);
  const { calls, searchWeb, fetchPage } = await setup(
    t,
    () => new Response(`${body}extra`, { status: 429 }),
  );
  const error = { message: `Keenable 429: ${body}` };
  await assert.rejects(searchWeb({ query: 'q' }), error);
  await assert.rejects(fetchPage({ url: 'u' }), error);
  assert.equal(calls.length, 2);
});

test('caller and 60-second timeout each stop an in-flight request with the original reason', async (t) => {
  const { searchWeb, fetchPage, calls } = await setup(
    t,
    (signal) =>
      new Promise((_, reject) => {
        assert.equal(signal.aborted, false);
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  );
  const timeout = new AbortController();
  const timer = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 60_000);
    return timeout.signal;
  });
  const caller = new AbortController();
  const pending = fetchPage({ url: 'u' }, caller.signal);
  const cancelled = new Error('cancelled');
  caller.abort(cancelled);
  await assert.rejects(pending, (error) => error === cancelled);
  const search = searchWeb({ query: 'q' }, new AbortController().signal);
  const fetch = fetchPage({ url: 'u' });
  const expired = new Error('expired');
  timeout.abort(expired);
  await assert.rejects(search, (error) => error === expired);
  await assert.rejects(fetch, (error) => error === expired);
  assert.equal(timer.mock.callCount(), 3);
  assert.equal(calls.length, 3);
});

const prefix = '## T\nURL: u\n\n';

test('web_search removes the old line cap and creates no temp file', async (t) => {
  const snippet = 'a\n'.repeat(2001);
  const { dir, searchWeb } = await setup(t, () =>
    Response.json({ results: [{ title: 'T', url: 'u', snippet }] }),
  );
  const result = await searchWeb({ query: 'q' });
  const part = result.content[0];
  assert.ok(part.type === 'text');
  assert.equal(part.text, prefix + snippet);
  assert.deepEqual(result.details, { results: [{ title: 'T', url: 'u' }] });
  assert.deepEqual(readdirSync(dir), []);
});

test('web_search uses the shared core cap and saves over-cap text', async (t) => {
  let snippet = '';
  const { dir, searchWeb } = await setup(t, () =>
    Response.json({ results: [{ title: 'T', url: 'u', snippet }] }),
  );
  async function search(value: string) {
    snippet = value;
    const result = await searchWeb({ query: 'q' });
    assert.deepEqual(result.details, { results: [{ title: 'T', url: 'u' }] });
    const capped = capToolResult(result) ?? result;
    const part = capped.content[0];
    assert.ok(part.type === 'text');
    return { result, capped, text: part.text };
  }

  const exact = `${'😀'.repeat(12796)}€`;
  assert.equal(Buffer.byteLength(prefix + exact), cap);
  let current = await search(exact);
  assert.equal(current.capped, current.result);
  assert.equal(current.text, prefix + exact);
  assert.deepEqual(readdirSync(dir), []);

  const extra = 'a'.repeat(2049);
  const source = `${prefix}${exact}${extra}`;
  current = await search(`${exact}${extra}`);
  assert.notEqual(current.capped, current.result);
  const path = savedPath(current.text);
  assert.ok(current.text.endsWith(`[output truncated; full output: ${path}]`));
  const head = current.text.slice(0, current.text.lastIndexOf('\n[output truncated;'));
  assert.equal(Buffer.byteLength(head), cap);
  assert.ok(source.startsWith(head));
  assert.ok(!current.text.includes('\uFFFD'));
  assert.equal(current.text.split('[output truncated').length - 1, 1);
  assert.doesNotMatch(current.text, /Output truncated:|Full output saved|pi-web-search/);
  assert.equal(readFileSync(path, 'utf8'), source);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readdirSync(dir).length, 1);
});
