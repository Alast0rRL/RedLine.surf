// Redline ID — единый вход на сайты Redline (home, Dockge и др.). Та же дизайн-система и то же окно,
// что у входа в чат (components/LoginShell). Сервер — apps/auth/server.mjs, страница — /auth/.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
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
import { initTheme } from '../lib/theme';
import { AuthLogin } from './AuthLogin';

initTheme();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthLogin />
  </StrictMode>,
);
