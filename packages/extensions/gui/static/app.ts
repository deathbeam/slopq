import { render } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';

import { Chat } from './chat.ts';
import { Sidebar } from './sidebar.ts';
import {
  Connection,
  applyHashChange,
  closeMobile,
  reconnect,
  store,
  token,
  useStore,
} from './state.ts';
import { html } from './ui.ts';

function App() {
  const mobileOpen = useStore(store, (state) => state.mobileOpen);
  const scrollRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const main = scrollRef.current;
    if (main) main.inert = mobileOpen;
  }, [mobileOpen]);
  return html`<${Connection} />
    <div class="app">
      <${Sidebar} />
      <div
        class=${`backdrop${mobileOpen ? ' open' : ''}`}
        id="backdrop"
        aria-hidden="true"
        onClick=${closeMobile}
      ></div>
      <main class="main" id="main" ref=${scrollRef}>
        <${Chat} scrollRef=${scrollRef} />
      </main>
    </div>`;
}

window.addEventListener('hashchange', applyHashChange);
if (token) void reconnect();
render(html`<${App} />`, document.getElementById('root')!);
