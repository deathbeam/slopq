import { createOutputCollector, type ExtensionAPI } from 'slopq';

const defaultMaxChars = 50_000;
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
  description?: string | null;
  published_at?: string | null;
  snippet?: string | null;
}

interface FetchArgs {
  url: string;
  max_chars?: number;
  live?: boolean;
  prompt?: string;
}

async function keen(
  path: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const key = process.env.KEENABLE_API_KEY;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const url = new URL(path, 'https://api.keenable.ai');
  if (key) headers['X-API-Key'] = key;
  else {
    headers['X-Keenable-Title'] = 'pi-keenable';
    url.pathname += '/public';
  }
  const timeout = AbortSignal.timeout(60_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(url.toString(), {
    ...init,
    headers,
    signal: requestSignal,
  });
  const body = await res.text();
  requestSignal.throwIfAborted();
  if (!res.ok) throw new Error(`Keenable ${res.status}: ${body.slice(0, 300)}`);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error('Keenable: invalid JSON response');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalidResponse('expected an object');
  }
  return value as Record<string, unknown>;
}

function invalidResponse(detail: string): never {
  throw new Error(`Keenable: invalid response: ${detail}`);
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

function prepareArgs(
  args: unknown,
  required: 'query' | 'url',
  textKeys: string[],
  otherKeys: string[],
) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const params = { ...(args as Record<string, unknown>) };
  const requiredValue = params[required];
  if (requiredValue === null || (typeof requiredValue === 'string' && !requiredValue.trim())) {
    throw new Error(`${required} must be a non-blank string`);
  }
  dropNullOptionals(params, [...textKeys, ...otherKeys]);
  for (const key of textKeys) {
    const value = params[key];
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text || text === 'null') delete params[key];
    else params[key] = text;
  }
  return params;
}

function prepareSearchArgs(args: unknown) {
  return prepareArgs(
    args,
    'query',
    ['site', 'published_after', 'published_before'],
    ['max_results'],
  ) as SearchArgs;
}

function prepareFetchArgs(args: unknown) {
  return prepareArgs(args, 'url', ['prompt'], ['max_chars', 'live']) as FetchArgs;
}

function parseSearchResults(value: unknown): SearchResult[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalidResponse('results must be an array');
  for (const [index, result] of value.entries()) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      invalidResponse(`results[${index}] must be an object`);
    }
    const entry = result as Record<string, unknown>;
    if (typeof entry.title !== 'string' || typeof entry.url !== 'string') {
      invalidResponse(`results[${index}] requires string title and url`);
    }
    for (const key of ['description', 'published_at', 'snippet'] as const) {
      const field = entry[key];
      if (field !== undefined && field !== null && typeof field !== 'string') {
        invalidResponse(`results[${index}].${key} must be a string or null`);
      }
    }
  }
  return value as SearchResult[];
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
      const response = await keen(
        '/v1/search',
        { method: 'POST', body: JSON.stringify(params) },
        signal,
      );
      const results = parseSearchResults(response.results);
      const text = results.length ? results.map(formatSearchResult).join('\n\n') : 'No results.';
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
      const body: {
        urls: string[];
        content?: { max_chars?: number; prompt?: string };
        retrieval?: { max_age_hours: number };
      } = { urls: [params.url] };
      if (params.max_chars !== undefined || params.prompt) {
        body.content = {};
        if (params.max_chars !== undefined) body.content.max_chars = params.max_chars;
        if (params.prompt) body.content.prompt = params.prompt;
      }
      if (params.live) body.retrieval = { max_age_hours: 0 };
      const response = await keen(
        '/v1/fetch',
        { method: 'POST', body: JSON.stringify(body) },
        signal,
      );
      if (!Array.isArray(response.results) || response.results.length !== 1) {
        invalidResponse('fetch results must be an array with one result');
      }
      const result: unknown = response.results[0];
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        invalidResponse('fetch results[0] must be an object');
      }
      const page = result as Record<string, unknown>;
      if (page.error !== undefined) {
        const error = page.error;
        if (!error || typeof error !== 'object' || Array.isArray(error)) {
          invalidResponse('fetch error must be an object');
        }
        const { code, message } = error as Record<string, unknown>;
        if (typeof code !== 'string' || typeof message !== 'string') {
          invalidResponse('fetch error requires string code and message');
        }
        throw new Error(`Keenable ${code}: ${message}`);
      }
      const url = page.url;
      const source = page.content;
      const pageTitle = page.title;
      if (typeof url !== 'string') invalidResponse('fetch url must be a string');
      if (source !== undefined && typeof source !== 'string') {
        invalidResponse('fetch content must be a string');
      }
      if (pageTitle !== undefined && pageTitle !== null && typeof pageTitle !== 'string') {
        invalidResponse('fetch title must be a string or null');
      }
      if (page.truncated != null && typeof page.truncated !== 'boolean') {
        invalidResponse('fetch truncated must be a boolean');
      }
      const content = typeof source === 'string' ? source : '';
      const chars = [...content].length;
      const omitted = page.truncated === true;
      const title = typeof pageTitle === 'string' ? pageTitle : params.url;
      let text = `# ${title}\n${url}\n\n${content}`;
      if (omitted) {
        const output = createOutputCollector();
        output.write(text);
        output.truncate();
        text = output.text();
      }
      return { content: [{ type: 'text', text }], details: { title, chars } };
    },
  });
}
