import { Chat } from '/chat.js';
import { Sidebar } from '/sidebar.js';
import { Connection, closeMobile, reconnect, store, token, useStore } from '/state.js';
import { html } from '/ui.js';
import { render } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';

function App() {
  const mobileOpen = useStore(store, (state) => state.mobileOpen);
  const scrollRef = useRef(null);
  useLayoutEffect(() => {
    scrollRef.current.inert = mobileOpen;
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

if (token) void reconnect();
render(html`<${App} />`, document.getElementById('root'));
