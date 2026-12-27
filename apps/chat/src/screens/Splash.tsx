import { useEffect, useRef } from 'react';
// заставка — общая для всех сайтов Redline (дизайн-система): точки → кольцо → линия → занавес
import { showSplash, type SplashController } from '@redline/ui/splash.js';

export interface SplashOverlayProps {
  /** Текст статуса под кольцом. */
  text?: string;
  /** Ошибка — показываем вместо кольца/статуса, выход не запускаем. */
  error?: string | null;
  /** Когда true, сплэш проигрывает выход и потом вызывает onExited. */
  ready: boolean;
  /** Вызывается, когда оверлей полностью завершил выход. */
  onExited: () => void;
}

/**
 * Загрузочный оверлей поверх приложения — обёртка над общей заставкой (@redline/ui/splash.js).
 * Рисует её сама дизайн-система (вне React), здесь только передаём текст, ошибку и готовность.
 */
export function SplashOverlay({ text, error, ready, onExited }: SplashOverlayProps) {
  const splash = useRef<SplashController | null>(null);
  const exited = useRef(onExited);
  exited.current = onExited;

  useEffect(() => {
    const s = showSplash({ text: text ?? '' });
    splash.current = s;
    let alive = true;
    void s.done.then(() => { if (alive) exited.current(); });
    return () => {
      alive = false;
      s.destroy();
      splash.current = null;
    };
    // заставка создаётся один раз за монтирование; текст и состояние — в эффектах ниже
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { splash.current?.setText(text ?? ''); }, [text]);
  useEffect(() => { if (error) splash.current?.fail(error); }, [error]);
  useEffect(() => { if (ready && !error) splash.current?.ready(); }, [ready, error]);

  return null;
}
