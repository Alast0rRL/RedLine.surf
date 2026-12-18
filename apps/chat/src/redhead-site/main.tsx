import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { MatrixClient } from 'matrix-js-sdk';
import '@fontsource/montserrat/latin-700.css';
import '@fontsource/montserrat/latin-900.css';
import '@fontsource/montserrat/cyrillic-700.css';
import '@fontsource/montserrat/cyrillic-900.css';
import '@fontsource/open-sans/latin-400.css';
import '@fontsource/open-sans/latin-600.css';
import '@fontsource/open-sans/cyrillic-400.css';
import '@fontsource/open-sans/cyrillic-600.css';
import '@redline/ui/index.css';
import '@redline/ui/red-lines.js';
import '../styles/app.css';
import '../styles/effects.css';
import '../styles/motion.css';
import '../styles/roles.css';
import '../styles/splash.css';
import '../styles/attach.css';
import { initTheme } from '../lib/theme';
import { RedHeadClientContext } from '../redhead/clientContext';
import { isEmbedded, isParentOrigin, postToParent } from '../lib/embed';
import { SiteApp } from './SiteApp';

const embedded = isEmbedded();
// Во фрейме чата токен Matrix владельца приходит от родителя (rl:redhead-token); вне фрейма — вход по cookie Redline ID
let embedToken: string | null = null;
const STUB = { getAccessToken: () => embedToken } as unknown as MatrixClient;

initTheme();

/** Не во фрейме: первый запрос к API без доступа или с сетевой ошибкой — на страницу входа Redline ID. */
function guardFirstApiCall(): void {
  const orig = window.fetch.bind(window);
  let first = true;
  const toLogin = () => {
    window.location.href = 'https://home.redline.surf/auth/?rd=' + encodeURIComponent(location.href);
  };
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const watch = first && url.includes('/mari/');
    if (watch) first = false;
    try {
      const res = await orig(input, init);
      if (watch && res.status === 401) toLogin();
      return res;
    } catch (e) {
      if (watch && e instanceof TypeError) toLogin();
      throw e;
    }
  };
}

function render(): void {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <RedHeadClientContext.Provider value={{ client: STUB, standalone: true, embedded }}>
        <SiteApp />
      </RedHeadClientContext.Provider>
    </StrictMode>,
  );
}

if (!embedded) {
  guardFirstApiCall();
  render();
} else {
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    render();
  };
  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window.parent || !isParentOrigin(e.origin)) return;
    const d = e.data as { type?: string; token?: unknown } | null;
    if (d?.type === 'rl:redhead-token' && typeof d.token === 'string' && d.token) {
      embedToken = d.token;
      start();
    }
  });
  postToParent({ type: 'rl:redhead-hello' });
  // чат не ответил за 4 с — показываем сайт как есть
  window.setTimeout(start, 4000);
}
