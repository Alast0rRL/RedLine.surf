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
import { SiteApp } from './SiteApp';

// Отдельный сайт RedHead без Matrix: экранам нужен только getAccessToken (его нет — вход по токену сайта)
const STUB = { getAccessToken: () => null } as unknown as MatrixClient;

initTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RedHeadClientContext.Provider value={{ client: STUB, standalone: true }}>
      <SiteApp />
    </RedHeadClientContext.Provider>
  </StrictMode>,
);
