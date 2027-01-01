import type { ChatImage } from '@slopq/cli/transcript';
import htm from 'htm';
import { type ComponentChildren, h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

import { creatureSvg, iconPaths } from './creature.ts';
import { imageViews, type ImageView } from './images.ts';
import { stateView, type StateView } from './sessions.ts';

export const html = htm.bind(h);

const markupCache = new Map<string, { __html: string }>();

interface IconProps {
  name: string;
  class?: string;
}

interface LineProps {
  tag?: string;
  class?: string;
  children?: ComponentChildren;
  [key: string]: unknown;
}

interface ButtonProps {
  variant?: string;
  class?: string;
  type?: string;
  children?: ComponentChildren;
  [key: string]: unknown;
}

interface MarkerProps {
  state?: string;
  info?: StateView;
  sr?: string;
  showLabel?: boolean;
  class?: string;
  title?: string;
  [key: string]: unknown;
}

interface CreatureProps {
  name?: string;
  class?: string;
}

interface ImageGalleryProps {
  images?: readonly ChatImage[];
  label: string;
  token: string;
}

interface MenuButtonProps {
  id?: string;
  open?: boolean;
  onClick: () => void;
}

function cachedMarkup(kind: string, key: string, build: (key: string) => string) {
  const id = `${kind}:${key}`;
  let markup = markupCache.get(id);
  if (!markup) {
    markup = { __html: build(key) };
    markupCache.set(id, markup);
  }
  return markup;
}

export function Icon({ name, class: extra = '' }: IconProps) {
  return html`<svg
    class=${`icon ${extra}`.trim()}
    viewBox="0 0 8 8"
    aria-hidden="true"
    focusable="false"
    shape-rendering="crispEdges"
    dangerouslySetInnerHTML=${cachedMarkup('icon', name, iconPaths)}
  ></svg>`;
}

export function Line({ tag: Tag = 'div', class: extra = '', children, ...props }: LineProps) {
  return html`<${Tag} class=${`row ${extra}`.trim()} ...${props}>${children}</${Tag}>`;
}

export function Button({
  variant = '',
  class: extra = '',
  type = 'button',
  children,
  ...props
}: ButtonProps) {
  const className = ['btn', variant, extra].filter(Boolean).join(' ');
  return html`<button type=${type} class=${className} ...${props}>${children}</button>`;
}

export function MenuButton({ id, open = false, onClick }: MenuButtonProps) {
  return html`<button
    class="menu-btn"
    id=${id}
    type="button"
    aria-label=${open ? 'Hide sessions' : 'Show sessions'}
    aria-controls="sidebar"
    aria-expanded=${open ? 'true' : 'false'}
    onClick=${onClick}
  >
    <${Icon} name="menu" />
  </button>`;
}

export function Marker({
  state,
  info: provided,
  sr,
  showLabel = false,
  class: extra = '',
  ...props
}: MarkerProps) {
  const info = provided ?? stateView(state);
  if (!info || (!info.marker && !showLabel)) return null;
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

export function Creature({ name, class: extra = '' }: CreatureProps) {
  const className = `creature-slot ${extra}`.trim();
  return html`<span
    class=${className}
    aria-hidden="true"
    dangerouslySetInnerHTML=${cachedMarkup('creature', name || 'default', creatureSvg)}
  ></span>`;
}

export function ImageGallery({ images, label, token }: ImageGalleryProps) {
  const views = imageViews(images, label, token);
  const [opened, setOpened] = useState<ImageView | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!opened || !dialog) return;
    const opener = openerRef.current;
    if (opener?.isConnected) opener.focus();
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (opener?.isConnected) opener.focus();
    };
  }, [opened]);
  if (!views.length && !opened) return null;
  function close() {
    dialogRef.current?.close();
    setOpened(null);
  }
  return html`<div class="images">
    ${views.map(
      (view) =>
        html`<button
          type="button"
          class="image-button"
          key=${view.key}
          aria-label=${`Open ${view.alt}`}
          onClick=${(event: MouseEvent) => {
            openerRef.current = event.currentTarget as HTMLButtonElement;
            setOpened(view);
          }}
        >
          <img class="image-thumb" src=${view.src} alt=${view.alt} loading="lazy" />
        </button>`,
    )}
    ${
      opened
        ? html`<dialog
            class="image-dialog"
            aria-label=${opened.alt}
            ref=${dialogRef}
            onClick=${(event: MouseEvent) => {
              if (event.target === event.currentTarget) close();
            }}
            onCancel=${(event: Event) => {
              event.preventDefault();
              close();
            }}
            onKeyDown=${(event: KeyboardEvent) => {
              if (event.key === 'Escape') event.stopPropagation();
            }}
          >
            <div class="image-dialog-body">
              <button
                type="button"
                class="btn quiet image-dialog-close"
                aria-label="Close image"
                onClick=${close}
              >
                Close
              </button>
              <img class="image-full" src=${opened.src} alt=${opened.alt} />
            </div>
          </dialog>`
        : null
    }
  </div>`;
}
