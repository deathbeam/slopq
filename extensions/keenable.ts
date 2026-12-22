import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from 'slopq';

const defaultMaxChars = 50_000;
const maxLines = 2000;
const maxBytes = 50 * 1024;
const dateDescription = 'Date (YYYY-MM-DD), ISO timestamp, or relative delta like 7d, 30min.';

interface SearchArgs {
  query: string;
  site?: string;
  max_results?: number;
  published_after?: string;
  published_before?: string;
}

interface SearchResult {
  title: string;
  url: string;
  description?: string;
  published_at?: string;
  snippet?: string;
}

interface FetchArgs {
  url: string;
  max_chars?: number;
  live?: boolean;
  prompt?: string;
}

interface Page {
  url: string;
  title?: string;
  content?: string;
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function capText(text: string) {
  const totalBytes = Buffer.byteLength(text);
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  if (lines.length <= maxLines && totalBytes <= maxBytes) return text;

  // Count separators between complete lines only. An oversized first line leaves an empty head.
  let count = 0;
  let bytes = 0;
  while (count < lines.length && count < maxLines) {
    const next = Buffer.byteLength(lines[count]) + (count ? 1 : 0);
    if (bytes + next > maxBytes) break;
    bytes += next;
    count++;
  }

  let note = `Output truncated: ${count} of ${lines.length} lines (${formatSize(bytes)} of ${formatSize(totalBytes)}).`;
  try {
    const path = join(tmpdir(), `pi-web-search-${randomBytes(8).toString('hex')}.txt`);
    writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
    note += ` Full output saved to: ${path}`;
  } catch (error) {
    note += ` Could not save the full output: ${(error as Error).message}`;
  }
  return `${lines.slice(0, count).join('\n')}\n\n[${note}]`;
}

async function keen<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
  const key = process.env.KEENABLE_API_KEY;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const url = new URL(path, 'https://api.keenable.ai');
  if (key) headers['X-API-Key'] = key;
  else {
    headers['X-Keenable-Title'] = 'pi-keenable';
    url.pathname += '/public';
  }
  const timeout = AbortSignal.timeout(60_000);
  const res = await fetch(url.toString(), {
    ...init,
    headers,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`Keenable ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

function argText(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text !== 'null' ? text : undefined;
}

// Strict models can send null, "null" or ["null"] for an omitted optional.
function dropNullOptionals(params: object, keys: string[]) {
  const target = params as Record<string, unknown>;
  for (const key of keys) {
    const value = target[key];
    if (
      value === null ||
      value === 'null' ||
      (Array.isArray(value) && value.length === 1 && value[0] === 'null')
    ) {
      delete target[key];
    }
  }
}

function prepareSearchArgs(args: unknown) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args as SearchArgs;
  const params = args as SearchArgs;
  dropNullOptionals(params, ['max_results']);
  for (const key of ['site', 'published_after', 'published_before'] as const) {
    params[key] = argText(params[key]);
  }
  return params;
}

function prepareFetchArgs(args: unknown) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args as FetchArgs;
  const params = args as FetchArgs;
  dropNullOptionals(params, ['max_chars', 'live']);
  params.prompt = argText(params.prompt);
  return params;
}

function formatSearchResult(result: SearchResult) {
  let text = `## ${result.title}\nURL: ${result.url}`;
  if (result.description) text += `\n${result.description}`;
  if (result.published_at) text += `\nPublished: ${result.published_at}`;
  if (result.snippet) text += `\n\n${result.snippet}`;
  return text;
}

export default function register(api: ExtensionAPI) {
  api.registerTool<SearchArgs>({
    name: 'web_search',
    label: 'Web search',
    description:
      'Search the web and return ranked results with URLs, titles, descriptions, and text snippets.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The search query.' },
        site: {
          type: 'string',
          description: 'Restrict results to a specific site (e.g. "techcrunch.com").',
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Max results (default 10).',
        },
        published_after: {
          type: 'string',
          description: `Pages published at/after this time. ${dateDescription}`,
        },
        published_before: {
          type: 'string',
          description: `Pages published at/before this time. ${dateDescription}`,
        },
      },
      required: ['query'],
    },
    prepareArguments: prepareSearchArgs,
    async execute(_id, params, signal) {
      const response = await keen<{ results?: SearchResult[] }>(
        '/v1/search',
        { method: 'POST', body: JSON.stringify(params) },
        signal,
      );
      const results = response.results ?? [];
      const text = results.length
        ? capText(results.map(formatSearchResult).join('\n\n'))
        : 'No results.';
      return {
        content: [{ type: 'text', text }],
        details: { results: results.map(({ title, url }) => ({ title, url })) },
      };
    },
  });

  api.registerTool<FetchArgs>({
    name: 'web_fetch',
    label: 'Web fetch',
    description: 'Fetch a URL and return its content as clean markdown.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The URL to fetch. By default only indexed URLs are supported.',
        },
        max_chars: {
          type: 'integer',
          minimum: 1,
          description: `Max characters of content (default ${defaultMaxChars}).`,
        },
        live: {
          type: 'boolean',
          description: 'Fetch directly from the source instead of the indexed copy.',
        },
        prompt: {
          type: 'string',
          maxLength: 2000,
          description:
            "LLM extraction instruction (max 2000 chars). Returns only the answer instead of the full page. Example: 'List all pricing tiers with their monthly prices'.",
        },
      },
      required: ['url'],
    },
    prepareArguments: prepareFetchArgs,
    async execute(_id, params, signal) {
      const query = new URLSearchParams({ url: params.url });
      if (params.max_chars !== undefined) query.set('max_chars', String(params.max_chars));
      if (params.live) query.set('live', 'true');
      const prompt = argText(params.prompt);
      if (prompt) query.set('prompt', prompt);
      const page = await keen<Page>(`/v1/fetch?${query}`, {}, signal);
      const content = (page.content ?? '').slice(0, params.max_chars ?? defaultMaxChars);
      const title = page.title ?? params.url;
      const text = `# ${title}\n${page.url}\n\n${content}`;
      return { content: [{ type: 'text', text }], details: { title, chars: content.length } };
    },
  });
}
