import { creatureSvg, iconPaths } from '/creature.js';
import { stateView } from '/sessions.js';
import htm from '/vendor/htm.js';
import { h } from 'preact';

export const html = htm.bind(h);

const markupCache = new Map();

function cachedMarkup(kind, key, build) {
  const id = `${kind}:${key}`;
  let markup = markupCache.get(id);
  if (!markup) {
    markup = { __html: build(key) };
    markupCache.set(id, markup);
  }
  return markup;
}

export function Icon({ name, class: extra = '' }) {
  return html`<svg
    class=${`icon ${extra}`.trim()}
    viewBox="0 0 8 8"
    aria-hidden="true"
    focusable="false"
    shape-rendering="crispEdges"
    dangerouslySetInnerHTML=${cachedMarkup('icon', name, iconPaths)}
  ></svg>`;
}

export function Line({ tag: Tag = 'div', class: extra = '', children, ...props }) {
  return html`<${Tag} class=${`row ${extra}`.trim()} ...${props}>${children}</${Tag}>`;
}

export function Button({ variant = '', class: extra = '', type = 'button', children, ...props }) {
  const className = ['btn', variant, extra].filter(Boolean).join(' ');
  return html`<button type=${type} class=${className} ...${props}>${children}</button>`;
}

export function Marker({ state, sr, showLabel = false, class: extra = '', ...props }) {
  const info = stateView(state);
  if (!info.marker && !showLabel) return null;
  const spoken = sr ?? info.label;
  return html`<span
    class=${`marker ${extra}`.trim()}
    data-state=${state ?? undefined}
    data-tone=${info.tone}
    title=${props.title ?? info.label}
    ...${props}
  >
    ${info.marker ? html`<${Icon} name=${info.marker} />` : null}
    <span class=${showLabel ? undefined : 'sr-only'}>${spoken}</span>
  </span>`;
}

export function Creature({ name, class: extra = '' }) {
  const className = `creature-slot ${extra}`.trim();
  return html`<span
    class=${className}
    aria-hidden="true"
    dangerouslySetInnerHTML=${cachedMarkup('creature', name || 'default', creatureSvg)}
  ></span>`;
}
