import assert from 'node:assert/strict';
import test from 'node:test';

import MarkdownIt from 'markdown-it';

import { createMarkdown, renderMarkdownBlocks } from '../../static/markdown.ts';

const md = createMarkdown(MarkdownIt);

test('renders tables, nested lists and code fences as separate top-level blocks', () => {
  const source = [
    '## Heading',
    '',
    '| left | right |',
    '| :--- | ---: |',
    '| one | two |',
    '',
    '- outer',
    '  - inner',
    '    1. deep',
    '',
    '```ts',
    'const a = 1;',
    '',
    'const b = 2;',
    '```',
    '',
    'Tail.',
  ].join('\n');
  const blocks = renderMarkdownBlocks(md, source);
  assert.equal(blocks.length, 5);
  assert.match(blocks[0].html, /<h2>Heading<\/h2>/);
  assert.match(blocks[1].html, /<table>/);
  assert.match(blocks[1].html, /class="align-left"/);
  assert.match(blocks[1].html, /class="align-right"/);
  assert.doesNotMatch(blocks[1].html, /style=/);
  assert.match(blocks[2].html, /<ul>/);
  assert.match(blocks[2].html, /<ol>/);
  assert.match(blocks[3].html, /<code class="language-ts">const a = 1;\n\nconst b = 2;\n<\/code>/);
  assert.match(blocks[4].html, /<p>Tail.<\/p>/);
});

test('escapes hostile HTML and only allows http, https and mailto links', () => {
  const hostile = [
    '<img src=x onerror=alert(1)>',
    '<script>alert(1)</script>',
    '[js](javascript:alert(1))',
    '[data](data:text/html,<script>alert(1)</script>)',
    '[vb](vbscript:msgbox(1))',
    '[file](file:///etc/passwd)',
    '[relative](./local)',
    '[mixed](JaVaScRiPt:alert(1))',
    '[entity](&#106;avascript:alert(1))',
    '[quotes](https://example.test/" onmouseover="alert(1))',
    '[title](https://example.test "a\\" onmouseover=\\"alert(1)")',
    '[ok](https://example.test/a?b=1&c=2)',
    '[mail](mailto:me@example.test)',
    '[upper](HTTPS://example.test/upper)',
    '![alt <b>x</b>](https://example.test/image.png)',
  ].join('\n\n');
  const html = md.render(hostile);
  assert.doesNotMatch(html, /<img|<script/i);
  assert.doesNotMatch(html, /href="(?:javascript|data|vbscript|file|\.\/)/i);
  assert.doesNotMatch(html, /\son\w+\s*=\s*["']/i);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;p&gt;|\[js\]\(javascript:alert\(1\)\)/);
  assert.match(html, /href="https:\/\/example\.test\/a\?b=1&amp;c=2"/);
  assert.match(html, /href="mailto:me@example\.test"/);
  assert.match(html, /href="HTTPS:\/\/example\.test\/upper"/);
  assert.match(html, /alt &lt;b&gt;x&lt;\/b&gt;/);
  assert.match(html, /title="a&quot; onmouseover=&quot;alert\(1\)"/);
  for (const match of html.matchAll(/<a\b[^>]*>/g)) {
    assert.match(match[0], /target="_blank"/);
    assert.match(match[0], /rel="noopener noreferrer"/);
    assert.match(match[0], /href="(?:https?|mailto):/i);
  }
});

test('keeps reference links and linkify safe', () => {
  const html = md.render(
    '[ref][x] and bare https://example.test/path\n\n[x]: https://example.test/ref',
  );
  assert.match(html, /href="https:\/\/example\.test\/ref"/);
  assert.match(html, /href="https:\/\/example\.test\/path"/);
  assert.doesNotMatch(html, /javascript:/);
});
