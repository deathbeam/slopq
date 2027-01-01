import { join } from 'node:path';

import { contentText } from '@earendil-works/pi-ai/utils/text';

import { isMissing } from './config.ts';
import { readBatches } from './log.ts';
import { type ListSessionsOptions, listSessions } from './runner.ts';
import { type Sender, type SessionMessage, type SessionSummary, sessionDir } from './session.ts';
import { oneLine, sanitizeText } from './text.ts';
import { blockId, userItemId } from './transcript.ts';

const rank: Record<SearchMatch, number> = { folder: 0, title: 0, user: 1, answer: 2 };
const toolResultPrefix = Buffer.from('{"role":"toolResult"');

/** Why a session matched, best first; folder and title rank equally. `user` is a message from a person, `answer` an assistant message or one with a `sender`. `title` falls back to the first prompt. */
export type SearchMatch = 'folder' | 'title' | 'user' | 'answer';

/**
 * One matching message shown under a `slopq.search` result. `role` and `sender` feed the speaker label.
 * `itemId` is the transcript item id of the match (for an assistant message, the text block that matched) and is omitted when saved logs have no stable id for it.
 */
export interface SearchMessageMatch {
  role: 'user' | 'assistant';
  sender?: Sender;
  excerpt: string;
  itemId?: string;
}

/**
 * An `slopq ls` row with its matches, sorted by `match`, then newest `activity`. `excerpt` is a one-line snippet of the best match.
 * `matches` has up to three messages, user messages first, then newest, and `matches[0]` is the message `excerpt` comes from when `match` is `user` or `answer`. `total` counts all matching messages.
 */
export interface SearchResult extends SessionSummary {
  match: SearchMatch;
  excerpt: string;
  matches: SearchMessageMatch[];
  total: number;
}

function escape(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchItemId(message: SessionMessage, regex: RegExp, text: string) {
  if (message.role === 'user')
    return typeof message.requestId === 'string' && message.requestId
      ? userItemId(message.requestId)
      : undefined;
  if (message.role !== 'assistant' || !message.id) return undefined;
  if (typeof message.content === 'string') return undefined;
  const match = regex.exec(text);
  if (!match) return undefined;
  let offset = 0;
  for (const [index, block] of message.content.entries()) {
    if (block.type !== 'text') continue;
    if (match.index < offset + block.text.length) return blockId(message.id, index);
    offset += block.text.length + 1;
  }
  return undefined;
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
  const user: SearchMessageMatch[] = [];
  const answer: SearchMessageMatch[] = [];
  let total = 0;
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
          const text = contentText(message.content);
          const snippet = excerpt(text, regex);
          if (snippet === undefined) continue;
          const sender = message.role === 'user' ? message.sender : undefined;
          const itemId = matchItemId(message, regex, text);
          const match: SearchMessageMatch = {
            role: message.role,
            ...(sender === undefined ? {} : { sender }),
            excerpt: snippet,
            ...(itemId === undefined ? {} : { itemId }),
          };
          const bucket = message.role === 'assistant' || sender !== undefined ? answer : user;
          bucket.push(match);
          if (bucket.length > 3) bucket.shift();
          total += 1;
        } catch {
          continue;
        }
      }
    }
    signal?.throwIfAborted();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return {
    matches: [...user.toReversed(), ...answer.toReversed()].slice(0, 3),
    total,
    hasUser: user.length > 0,
  };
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
    const found = await searchMessages(summary.id, regex, raw, options.signal);
    const base = { ...summary, matches: found.matches, total: found.total };
    let result: SearchResult | undefined;
    if (folder !== undefined) result = { ...base, match: 'folder', excerpt: folder };
    else if (title !== undefined) result = { ...base, match: 'title', excerpt: title };
    else if (found.matches.length)
      result = {
        ...base,
        match: found.hasUser ? 'user' : 'answer',
        excerpt: found.matches[0].excerpt,
      };
    if (result) results.push(result);
  }
  return results.sort(
    (a, b) => rank[a.match] - rank[b.match] || b.activity - a.activity || a.id.localeCompare(b.id),
  );
}
