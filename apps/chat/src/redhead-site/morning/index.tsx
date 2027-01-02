import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MorningPage, type MorningAction, type MorningState } from './MorningPage';

declare global {
  interface Window {
    /** Кладёт приложение (MorningActivity.kt), после каждой замены шлёт событие rl:morning. */
    __rlMorning?: MorningState;
  }
}

const read = () => window.__rlMorning ?? null;
/** Приложение перехватывает эти адреса; моста RedlineNative у страницы нет, токена тоже. */
const act = (a: MorningAction | 'ready') => {
  window.location.href = `redline-morning://${a}`;
};

function Morning() {
  const [state, setState] = useState(read);
  useEffect(() => {
    const on = () => setState(read());
    window.addEventListener('rl:morning', on);
    on();
    return () => window.removeEventListener('rl:morning', on);
  }, []);
  // приложение держит страницу невидимой, пока она не нарисуется с данными
  const drawn = state !== null && (state.page !== null || state.failed);
  useEffect(() => {
    if (!drawn) return;
    const id = requestAnimationFrame(() => requestAnimationFrame(() => act('ready')));
    return () => cancelAnimationFrame(id);
  }, [drawn]);
  return state && <MorningPage state={state} act={act} />;
}

export function renderMorning(): void {
  document.documentElement.dataset.theme = 'dark'; // под цвет окна приложения
  createRoot(document.getElementById('root')!).render(<Morning />);
}
