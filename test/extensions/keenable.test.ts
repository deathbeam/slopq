import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fauxToolCall, type JsonObject, validateToolArguments } from '@earendil-works/pi-ai';
import { sessionConfig } from '../../src/session.ts';
import { localHome } from '../home.ts';
import { directTools } from '../tool-helpers.ts';

const base = 'https://api.keenable.ai/v1';
const publicHeaders = { 'Content-Type': 'application/json', 'X-Keenable-Title': 'pi-keenable' };
const privateHeaders = { 'Content-Type': 'application/json', 'X-API-Key': 'fake-key' };

async function setup(
  t: TestContext,
  respond: (signal: AbortSignal) => Response | Promise<Response>,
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
    return respond(signal);
  });
  const tools = await directTools(sessionConfig({ model: 'faux/faux-1', cwd: env.HOME }));
  assert.equal(reads, 0, 'registration read the API key');
  delete env.KEENABLE_API_KEY;
  assert.deepEqual(calls, []);
  const search = tools.get('web_search');
  const fetch = tools.get('web_fetch');
  assert.ok(search && fetch);
  const run = (tool: typeof search, args: JsonObject, signal?: AbortSignal) => {
    const prepared = (tool.prepareArguments?.(args) ?? args) as JsonObject;
    const call = fauxToolCall(tool.name, prepared);
    return tool.execute('id', validateToolArguments(tool, call), signal, undefined);
  };
  return {
    dir,
    env,
    calls,
    search,
    fetch,
    searchWeb: (args: JsonObject, signal?: AbortSignal) => run(search, args, signal),
    fetchPage: (args: JsonObject, signal?: AbortSignal) => run(fetch, args, signal),
  };
}

test('Keenable registers plain schemas with required strings and bounded options', async (t) => {
  const { search, fetch } = await setup(t, () => assert.fail('unexpected fetch'));
  const validate = (tool: typeof search, args: JsonObject) =>
    validateToolArguments(
      tool,
      fauxToolCall(tool.name, (tool.prepareArguments?.(args) ?? args) as JsonObject),
    );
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
});

test('web_search posts trimmed filters, preserves query and returns ranked Markdown and details', async (t) => {
  const first = { title: 'Doc', url: 'https://example.org/a' };
  const second = { title: 'Next', url: 'u' };
  const results = [
    { ...first, description: 'About', published_at: '2026-01-02', snippet: '**fact**' },
    { ...second, description: '', published_at: null, snippet: '' },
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

test('web_fetch appends /public before the query and slices content in UTF-16 units', async (t) => {
  const page = { title: 'Title', url: 'canonical', content: '😀abc' };
  const { env, calls, fetchPage } = await setup(t, () => Response.json(page));
  const output = await fetchPage({
    url: 'https://x/a?b=1&c=#x',
    max_chars: 3,
    live: true,
    prompt: '  a + b?\n',
  });
  assert.deepEqual(output, {
    content: [{ type: 'text', text: '# Title\ncanonical\n\n😀a' }],
    details: { title: 'Title', chars: 3 },
  });
  env.KEENABLE_API_KEY = 'fake-key';
  await fetchPage({ url: ' null ', live: false, prompt: ' \t ' });
  assert.deepEqual(calls, [
    {
      url: `${base}/fetch/public?url=https%3A%2F%2Fx%2Fa%3Fb%3D1%26c%3D%23x&max_chars=3&live=true&prompt=a+%2B+b%3F`,
      method: 'GET',
      headers: publicHeaders,
      body: undefined,
    },
    { url: `${base}/fetch?url=+null+`, method: 'GET', headers: privateHeaders, body: undefined },
  ]);
});

test('strict-model nulls omit only optionals; empty responses use source fallbacks', async (t) => {
  const { calls, searchWeb, fetchPage } = await setup(t, () => Response.json({ url: 'resolved' }));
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
        url: `${base}/fetch/public?url=null`,
        method: 'GET',
        headers: publicHeaders,
        body: undefined,
      },
    ]);
  }
});

test('web_fetch defaults to 50000 characters and never applies search limits or spills', async (t) => {
  const content = '€\n'.repeat(30000);
  const { dir, fetchPage } = await setup(t, () => Response.json({ url: 'u', content }));
  for (const chars of [50000, 60000]) {
    const args: JsonObject = { url: 'u' };
    if (chars !== 50000) args.max_chars = chars;
    assert.deepEqual(await fetchPage(args), {
      content: [{ type: 'text', text: `# u\nu\n\n${content.slice(0, chars)}` }],
      details: { title: 'u', chars },
    });
  }
  assert.deepEqual(readdirSync(dir), []);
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

async function snippets(t: TestContext) {
  let snippet = '';
  const { dir, searchWeb } = await setup(t, () =>
    Response.json({ results: [{ title: 'T', url: 'u', snippet }] }),
  );
  async function search(value: string) {
    snippet = value;
    const result = await searchWeb({ query: 'q' });
    assert.deepEqual(result.details, { results: [{ title: 'T', url: 'u' }] });
    const part = result.content[0];
    assert.equal(part.type, 'text');
    return part.text;
  }
  return { dir, search };
}

test('search counts a trailing newline once, keeps 2000 lines and retains a private full copy', async (t) => {
  const { dir, search } = await snippets(t);
  const exact = 'a\n'.repeat(1997);
  assert.equal(await search(exact), prefix + exact);
  assert.deepEqual(readdirSync(dir), []);
  const output = await search(`${exact}b\n`);
  const [name] = readdirSync(dir);
  assert.match(name, /^pi-web-search-[0-9a-f]{16}\.txt$/);
  const path = join(dir, name);
  assert.equal(
    output,
    `${prefix}${exact.slice(0, -1)}\n\n[Output truncated: 2000 of 2001 lines (3.9KB of 3.9KB). Full output saved to: ${path}]`,
  );
  assert.equal(statSync(path).mode & 0o777, 0o600);
  await search('small');
  assert.equal(readFileSync(path, 'utf8'), `${prefix}${exact}b\n`);
});

test('search keeps only complete UTF-8 lines at 50 KiB, including the exact byte boundary', async (t) => {
  const { dir, search } = await snippets(t);
  const exact = `${'😀'.repeat(12796)}€`;
  assert.equal(Buffer.byteLength(prefix + exact), 51200);
  assert.equal(await search(exact), prefix + exact);
  assert.deepEqual(readdirSync(dir), []);
  for (const [extra, head, note] of [
    ['\n', prefix + exact, '4 of 4 lines (50.0KB of 50.0KB)'],
    ['\nend', prefix + exact, '4 of 5 lines (50.0KB of 50.0KB)'],
    ['€', prefix.slice(0, -1), '3 of 4 lines (12B of 50.0KB)'],
  ]) {
    const output = await search(exact + extra);
    const path = /Full output saved to: (.*)\]$/.exec(output)?.[1];
    assert.ok(path);
    assert.equal(output, `${head}\n\n[Output truncated: ${note}. Full output saved to: ${path}]`);
    assert.equal(readFileSync(path, 'utf8'), prefix + exact + extra);
  }
  assert.equal(readdirSync(dir).length, 3);
});

test('an overlong first line returns only the note, with MB sizes and all result details', async (t) => {
  const results = [
    { title: 'x'.repeat(1024 * 1024), url: 'u' },
    { title: 'last', url: 'v' },
  ];
  const { dir, searchWeb } = await setup(t, () => Response.json({ results }));
  const result = await searchWeb({ query: 'q' });
  const path = join(dir, readdirSync(dir)[0]);
  assert.deepEqual(result, {
    content: [
      {
        type: 'text',
        text: `\n\n[Output truncated: 0 of 5 lines (0B of 1.0MB). Full output saved to: ${path}]`,
      },
    ],
    details: { results },
  });
  assert.equal(readFileSync(path, 'utf8'), `## ${results[0].title}\nURL: u\n\n## last\nURL: v`);
});

test('spill collisions, symlinks and write failures preserve existing data and report the failure', async (t) => {
  const { dir, search } = await snippets(t);
  const fixed = '0123456789abcdef';
  t.mock.method(crypto, 'randomBytes', () => Buffer.from(fixed, 'hex'));
  syncBuiltinESMExports();
  const path = join(dir, `pi-web-search-${fixed}.txt`);
  const target = join(dir, 'target');
  writeFileSync(target, 'protected');
  symlinkSync(target, path);
  const note = `${prefix.slice(0, -1)}\n\n[Output truncated: 3 of 4 lines (12B of 50.0KB). Could not save the full output: `;
  const huge = 'x'.repeat(51200);
  const collision = `${note}EEXIST: file already exists, open '${path}']`;
  assert.equal(await search(huge), collision);
  assert.equal(readFileSync(target, 'utf8'), 'protected');
  unlinkSync(path);
  writeFileSync(path, 'kept');
  assert.equal(await search(huge), collision);
  assert.equal(readFileSync(path, 'utf8'), 'kept');
  unlinkSync(path);
  unlinkSync(target);
  rmdirSync(dir);
  assert.equal(await search(huge), `${note}ENOENT: no such file or directory, open '${path}']`);
});
