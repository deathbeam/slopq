import { join } from 'node:path';

import { contentText } from '@earendil-works/pi-ai/utils/text';

import { isMissing } from './config.ts';
import { readBatches } from './log.ts';
import { type ListSessionsOptions, listSessions } from './runner.ts';
import { type SessionMessage, type SessionSummary, sessionDir } from './session.ts';
import { oneLine, sanitizeText } from './text.ts';

const rank: Record<SearchMatch, number> = { folder: 0, title: 0, user: 1, answer: 2 };
const toolResultPrefix = Buffer.from('{"role":"toolResult"');

/** Where `slopq.search` matched a session, in ranking order: folder or title, then user messages, then answers. `title` is the session title, or the first prompt when untitled. */
export type SearchMatch = 'folder' | 'title' | 'user' | 'answer';

/**
 * One session matched by `slopq.search`, with the same fields as an `slopq ls` row. Results are ranked by
 * `match`: folder or title (the session title, or the first prompt when untitled), then user messages, then
 * answers (including messages with a `sender`); newer `activity` first within a group. `excerpt` is a
 * cleaned single-line snippet around the match in the highest-ranked matching group.
 */
export interface SearchResult extends SessionSummary {
  match: SearchMatch;
  excerpt: string;
}

function escape(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function excerpt(text: string, regex: RegExp) {
  const match = regex.exec(text);
  if (!match) return undefined;
  let start = Math.max(0, match.index - 12);
  const space = start > 0 ? text.slice(0, start).search(/\s\S*$/u) : -1;
  if (space >= 0 && start - space <= 12) start = space + 1;
  const end = Math.min(text.length, match.index + match[0].length + 80);
  const slice = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  const snippet = sanitizeText(oneLine(slice)).trim().replace(/\s+/gu, ' ');
  return `${start > 0 ? '…' : ''}${snippet}${end < text.length ? '…' : ''}`;
}

async function searchMessages(id: string, regex: RegExp, raw: RegExp, signal?: AbortSignal) {
  let user: string | undefined;
  let answer: string | undefined;
  try {
    for await (const { data } of readBatches(join(sessionDir(id), 'messages.jsonl'), { signal })) {
      for (let start = 0; start < data.length;) {
        const end = data.indexOf(10, start);
        if (end === -1) break;
        const next = end + 1;
        const line = data.subarray(start, start + toolResultPrefix.length).equals(toolResultPrefix)
          ? undefined
          : data.toString('utf8', start, end);
        start = next;
        if (line === undefined || !raw.test(line)) continue;
        try {
          const value: unknown = JSON.parse(line);
          if (typeof value !== 'object' || value === null) continue;
          const message = value as SessionMessage;
          if (message.role !== 'user' && message.role !== 'assistant') continue;
          const snippet = excerpt(contentText(message.content), regex);
          if (snippet === undefined) continue;
          if (message.role === 'assistant' || message.sender !== undefined) answer = snippet;
          else user = snippet;
        } catch {
          continue;
        }
      }
    }
    signal?.throwIfAborted();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return { user, answer };
}

export async function searchSessions(
  query: string,
  parentId: string | undefined,
  options: ListSessionsOptions = {},
): Promise<SearchResult[]> {
  options.signal?.throwIfAborted();
  if (typeof query !== 'string' || !query.trim()) throw new TypeError('Expected search text');
  if (query.length > 1000) throw new TypeError('Search text is too long (max 1000 characters)');
  const regex = new RegExp(escape(query), 'iu');
  const raw = new RegExp(escape(JSON.stringify(query).slice(1, -1)), 'iu');
  const summaries = await listSessions(parentId, options);
  const results: SearchResult[] = [];
  for (const summary of summaries) {
    options.signal?.throwIfAborted();
    const folder = excerpt(summary.cwd, regex);
    const title =
      folder === undefined ? excerpt(summary.title ?? summary.prompt, regex) : undefined;
    let result: SearchResult | undefined;
    if (folder !== undefined) result = { ...summary, match: 'folder', excerpt: folder };
    else if (title !== undefined) result = { ...summary, match: 'title', excerpt: title };
    else {
      const { user, answer } = await searchMessages(summary.id, regex, raw, options.signal);
      if (user !== undefined) result = { ...summary, match: 'user', excerpt: user };
      else if (answer !== undefined) result = { ...summary, match: 'answer', excerpt: answer };
    }
    if (result) results.push(result);
  }
  return results.sort(
    (a, b) => rank[a.match] - rank[b.match] || b.activity - a.activity || a.id.localeCompare(b.id),
  );
}
