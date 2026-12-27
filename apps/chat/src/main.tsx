import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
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
import './styles/app.css';
import './styles/effects.css';
import './styles/motion.css';
import './styles/roles.css';
import './styles/splash.css';
import './styles/attach.css';
import { MatrixProvider } from './state/MatrixContext';
import { App } from './App';
import { initTheme, syncNativeTheme } from './lib/theme';
import { installBubbleOpen } from './lib/bubbleOpen';
import { showUpdateCard } from './lib/updateCard';
import { isCallBusy } from './call/CallManager';
import { getAutoAnswerList } from './lib/autoAnswer';

let swRegistration: ServiceWorkerRegistration | undefined;

/**
 * Переход на новую версию. Раньше шло через updateSW(true) из workbox-window: он шлёт команду
 * «тому» ждущему воркеру, которого увидел первым. Если за это время вышла ещё одна версия, тот
 * воркер уже выброшен, команда уходит в пустоту, перезагрузки нет — вечное «Обновляем…».
 * Теперь: берём свежего ждущего воркера у регистрации, будим его, перезагружаемся по смене
 * контроллера, а через 6 секунд — в любом случае.
 */
async function applyUpdate(): Promise<void> {
  let reloaded = false;
  const reload = () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  };
  navigator.serviceWorker?.addEventListener('controllerchange', reload, { once: true });
  window.setTimeout(reload, 6000);
  const reg = swRegistration ?? (await navigator.serviceWorker?.getRegistration().catch(() => undefined));
  if (!reg) return reload();
  await reg.update().catch(() => {});
  const installing = reg.installing;
  if (installing && !reg.waiting) {
    await new Promise<void>((resolve) => {
      const done = () => {
        if (installing.state === 'installed' || installing.state === 'redundant' || installing.state === 'activated') resolve();
      };
      installing.addEventListener('statechange', done);
      window.setTimeout(resolve, 5000);
    });
  }
  const waiting = reg.waiting;
  if (!waiting) return reload();
  waiting.postMessage({ type: 'SKIP_WAITING' });
}

/**
 * Веб: новая версия ставится сама, без окна «Обновить». Ждём момента, когда не идёт звонок и
 * человек не занят: вкладка скрыта или минуту не было ввода. «Домашний экран» (автоответ) — сразу,
 * как только нет звонка: там некому нажимать кнопки.
 */
let autoUpdateArmed = false;
function autoUpdateWhenIdle(): void {
  if (autoUpdateArmed) return;
  autoUpdateArmed = true;
  let lastInput = Date.now();
  for (const ev of ['keydown', 'pointerdown', 'input', 'wheel', 'touchstart']) {
    window.addEventListener(ev, () => { lastInput = Date.now(); }, { capture: true, passive: true });
  }
  let done = false;
  const tick = () => {
    if (done || isCallBusy()) return;
    const homeScreen = getAutoAnswerList().length > 0;
    const idle = document.visibilityState === 'hidden' || Date.now() - lastInput > 60 * 1000;
    if (homeScreen || idle) {
      done = true;
      window.clearInterval(timer);
      void applyUpdate();
    }
  };
  const timer = window.setInterval(tick, 5000);
  document.addEventListener('visibilitychange', tick);
  tick();
}

registerSW({
  onNeedRefresh() {
    if ((window as any).RedlineNative) {
      // в приложении: обновляемся сами — сразу, если окно скрыто, иначе при следующем сворачивании
      if (document.visibilityState === 'hidden') return void applyUpdate();
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void applyUpdate(); }, { once: true });
      showUpdateCard(() => void applyUpdate());
      return;
    }
    // на экранах входа терять нечего — обновляемся сразу, иначе старая версия живёт до закрытия всех вкладок
    let signedIn = true;
    try {
      signedIn = !!localStorage.getItem('rl.session');
    } catch {
      /* хранилище недоступно — спросим */
    }
    if (!signedIn) return void applyUpdate();
    autoUpdateWhenIdle();
  },
  onRegisteredSW(_url, registration) {
    if (!registration) return;
    swRegistration = registration;
    // приложение на телефоне неделями живёт в фоне без перезагрузки — проверяем sw.js при каждом возврате
    let lastCheck = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      if (Date.now() - lastCheck < 60 * 1000) return;
      lastCheck = Date.now();
      void registration.update().catch(() => {});
    });
  },
});

initTheme();
syncNativeTheme();
installBubbleOpen();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MatrixProvider>
      <App />
    </MatrixProvider>
  </StrictMode>,
);
