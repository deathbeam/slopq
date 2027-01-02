import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

import MarkdownIt, { type MarkdownIt as MarkdownItInstance, type Token } from 'markdown-it';

import { creatureSvg, iconPaths } from '../packages/extensions/gui/static/creature.ts';

interface Heading {
  id: string;
  level: number;
  text: string;
}

process.chdir(join(import.meta.dirname, '..'));
const outDir = resolve('_site');
const guiRequire = createRequire(resolve('packages/extensions/gui/package.json'));

const fontFiles = [
  ['@fontsource/silkscreen', 'silkscreen-latin-700-normal.woff2'],
  ['@fontsource/atkinson-hyperlegible-next', 'atkinson-hyperlegible-next-latin-400-normal.woff2'],
  ['@fontsource/atkinson-hyperlegible-next', 'atkinson-hyperlegible-next-latin-700-normal.woff2'],
] as const;

const css = `@font-face {
    font-family: 'Silkscreen';
    font-weight: 700;
    font-display: swap;
    src: url('fonts/silkscreen-latin-700-normal.woff2') format('woff2');
}
@font-face {
    font-family: 'Atkinson Hyperlegible Next';
    font-weight: 400;
    font-display: swap;
    src: url('fonts/atkinson-hyperlegible-next-latin-400-normal.woff2') format('woff2');
}
@font-face {
    font-family: 'Atkinson Hyperlegible Next';
    font-weight: 700;
    font-display: swap;
    src: url('fonts/atkinson-hyperlegible-next-latin-700-normal.woff2') format('woff2');
}

/* shortcut: palette copied from the GUI's style.css, read it from there if the two drift apart */
:root {
    color-scheme: light dark;
    --bg: light-dark(#f7f6f9, #0d0b11);
    --side-bg: light-dark(#efedf3, #121018);
    --surface: light-dark(#ffffff, #17141f);
    --surface-2: light-dark(#e9e6ef, #211d2a);
    --line: light-dark(#d7d1e0, #292433);
    --ink: light-dark(#1c1624, #f4eefb);
    --ink-soft: light-dark(#463c55, #c9bfd7);
    --accent: light-dark(#b0146c, #ff7ac8);
    --font-pixel: 'Silkscreen', 'Atkinson Hyperlegible Next', sans-serif;
    --font-body: 'Atkinson Hyperlegible Next', system-ui, sans-serif;
    --font-mono: ui-monospace, monospace;
}

*,
*::before,
*::after {
    box-sizing: border-box;
}
body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font: 400 15px/22px var(--font-body);
}
a {
    color: var(--accent);
}
a:hover {
    color: var(--ink);
}
:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
}
.hero {
    max-width: 1080px;
    margin: 0 auto;
    padding: 32px 24px 0;
    text-align: center;
}
.hero img {
    display: block;
    width: 96px;
    height: 96px;
    margin: 0 auto;
    animation: bob 1.2s steps(2, end) infinite;
}
.hero h1 {
    margin: 16px 0 8px;
    font: 700 48px/1.1 var(--font-pixel);
}
.hero p {
    margin: 0 auto;
}
.layout {
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr);
    gap: 32px;
    max-width: 1080px;
    margin: 0 auto;
    padding: 32px 24px;
}
nav {
    position: sticky;
    top: 32px;
    align-self: start;
    max-height: calc(100vh - 64px);
    overflow-y: auto;
}
nav ul {
    margin: 0;
    padding: 0;
    list-style: none;
}
nav li {
    margin: 0 0 4px;
}
nav a {
    position: relative;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 2px 4px 2px 24px;
    color: var(--ink-soft);
    text-decoration: none;
    font: 700 13px/20px var(--font-pixel);
}
nav a:hover {
    background: var(--surface-2);
    color: var(--ink);
}
.cursor,
.creature {
    display: block;
    flex: none;
    width: 16px;
    height: 16px;
}
.cursor {
    position: absolute;
    left: 0;
    top: 50%;
    color: var(--accent);
    opacity: 0;
    transform: translateY(-50%);
}
.cursor svg,
.creature svg {
    display: block;
    width: 100%;
    height: 100%;
}
nav a:is(:hover, :focus-visible) .cursor {
    opacity: 1;
}
main {
    min-width: 0;
}
h2 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 48px 0 16px;
    font: 700 24px/1.25 var(--font-pixel);
}
p,
ul {
    max-width: 55ch;
    margin: 0 0 16px;
}
.pixel-edge,
main img {
    padding: 2px;
    background: var(--line);
    clip-path: polygon(
        2px 0,
        calc(100% - 2px) 0,
        100% 2px,
        100% calc(100% - 2px),
        calc(100% - 2px) 100%,
        2px 100%,
        0 calc(100% - 2px),
        0 2px
    );
}
.pixel-edge {
    margin: 0 0 16px;
}
.pixel-edge pre {
    margin: 0;
    padding: 12px 16px;
    overflow-x: auto;
    background: var(--surface);
}
code {
    font-family: var(--font-mono);
    font-size: 0.9em;
}
:not(pre) > code {
    padding: 1px 4px;
    background: var(--side-bg);
}
main img {
    display: block;
    max-width: 100%;
    height: auto;
}
main p:has(> img) {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
    max-width: none;
    margin: 0 0 24px;
}
main p:has(> img) img {
    width: 100%;
}
@keyframes bob {
    50% {
        transform: translateY(-2px);
    }
}
.hero img,
nav a:is(:hover, :focus-visible) .creature {
    animation: bob 1.2s steps(2, end) infinite;
}
@media (max-width: 760px) {
    .hero {
        padding: 16px 16px 0;
    }
    .layout {
        grid-template-columns: minmax(0, 1fr);
        gap: 16px;
        padding: 16px;
    }
    nav {
        position: static;
        max-height: none;
        overflow: visible;
    }
    nav ul {
        display: grid;
        grid-template-columns: 1fr 1fr;
        column-gap: 8px;
    }
    main p:has(> img) {
        grid-template-columns: 1fr;
    }
}
@media (prefers-reduced-motion: reduce) {
    *,
    *::before,
    *::after {
        animation: none !important;
    }
}
`;

function inlineText(token: Token | undefined) {
  return (token?.children ?? [])
    .map((child) => (child.type === 'text' || child.type === 'code_inline' ? child.content : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function githubSlug(text: string, seen: Map<string, number>) {
  const base = text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replaceAll(' ', '-');
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function heroEnd(tokens: Token[]) {
  if (tokens[0]?.type !== 'html_block' || !/^\s*<div\b[^>]*>\s*$/i.test(tokens[0].content))
    throw new Error('README.md must start with its centered <div> header');
  const close = tokens.findIndex(
    (token, index) =>
      index > 0 && token.type === 'html_block' && /^\s*<\/div>\s*$/i.test(token.content),
  );
  if (close < 0) throw new Error('README.md header <div> is missing </div>');
  return close + 1;
}

function firstParagraph(tokens: Token[]) {
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].type === 'paragraph_open' && tokens[index + 1]?.type === 'inline')
      return inlineText(tokens[index + 1]);
  }
  return '';
}

function renderToc(headings: Heading[], md: MarkdownItInstance) {
  const arrow = `<svg viewBox="0 0 8 8" aria-hidden="true" focusable="false" shape-rendering="crispEdges">${iconPaths('arrow')}</svg>`;
  const items = [
    ...headings
      .filter((heading) => heading.level === 2)
      .map((heading) => ({ href: `#${heading.id}`, text: heading.text })),
    { href: 'https://github.com/deathbeam/slopq', text: 'GitHub' },
  ];
  return items
    .map(
      (item) =>
        `<li><a href="${md.utils.escapeHtml(item.href)}"><span class="cursor" aria-hidden="true">${arrow}</span><span class="creature" aria-hidden="true">${creatureSvg(item.text)}</span><span>${md.utils.escapeHtml(item.text)}</span></a></li>`,
    )
    .join('\n');
}

const readme = readFileSync('README.md', 'utf8').replace(
  /(<img\b[^>]*\bsrc=["'])[^"']*favicon\.svg(["'])/gi,
  '$1favicon.svg$2',
);

const md = new MarkdownIt({ html: true });
const headings: Heading[] = [];
let description = '';

md.renderer.rules.fence = (tokens, index) => {
  const language = tokens[index].info.trim().split(/\s+/)[0];
  const className = language ? ` class="language-${md.utils.escapeHtml(language)}"` : '';
  return `<div class="pixel-edge"><pre><code${className}>${md.utils.escapeHtml(tokens[index].content)}</code></pre></div>\n`;
};
md.renderer.rules.heading_open = (tokens, index, options, _env, self) => {
  const token = tokens[index];
  if (token.tag !== 'h2') return self.renderToken(tokens, index, options);
  return `<h2${self.renderAttrs(token)}><span class="creature" aria-hidden="true">${creatureSvg(inlineText(tokens[index + 1]))}</span><span>`;
};
md.renderer.rules.heading_close = (tokens, index, options, _env, self) => {
  const token = tokens[index];
  if (token.tag !== 'h2') return self.renderToken(tokens, index, options);
  return '</span></h2>\n';
};
md.core.ruler.push('slopq_site', (state) => {
  description = firstParagraph(state.tokens);
  const seen = new Map<string, number>();
  for (let index = 0; index < state.tokens.length; index++) {
    const token = state.tokens[index];
    if (token.type !== 'heading_open') continue;
    const text = inlineText(state.tokens[index + 1]);
    const id = githubSlug(text, seen);
    token.attrSet('id', id);
    headings.push({ id, level: Number(token.tag.slice(1)), text });
  }
});

const env = {};
const tokens = md.parse(readme, env);
const split = heroEnd(tokens);
const hero = md.renderer.render(tokens.slice(0, split), md.options, env);
const content = md.renderer.render(tokens.slice(split), md.options, env);
const ids = new Set(headings.map((heading) => heading.id));
const broken = new Set<string>();

for (const match of `${hero}${content}`.matchAll(
  /\bhref\s*=\s*(?:"#([^"]*)"|'#([^']*)'|#([^\s>]+))/gi,
)) {
  const fragment = match[1] ?? match[2] ?? match[3];
  if (!ids.has(fragment)) broken.add(`#${fragment}`);
}

if (broken.size > 0) {
  throw new Error(
    `README.md has in-page links with no matching heading ID: ${[...broken].join(', ')}`,
  );
}

const title = headings.find((heading) => heading.level === 1)?.text ?? 'slopq';

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${md.utils.escapeHtml(title)}</title>
    <meta name="description" content="${md.utils.escapeHtml(description)}" />
    <link rel="icon" href="favicon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <header class="hero">
${hero}
    </header>
    <div class="layout">
      <nav aria-label="Table of contents">
        <ul>
${renderToc(headings, md)}
        </ul>
      </nav>
      <main>
${content}
      </main>
    </div>
  </body>
</html>
`;

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, 'fonts'), { recursive: true });

for (const [pkg, file] of fontFiles) {
  const packageDir = dirname(guiRequire.resolve(`${pkg}/latin-400.css`));
  cpSync(join(packageDir, 'files', file), join(outDir, 'fonts', file));
}

cpSync('packages/extensions/gui/static/favicon.svg', join(outDir, 'favicon.svg'));
writeFileSync(join(outDir, 'style.css'), css);
writeFileSync(join(outDir, 'index.html'), html);
