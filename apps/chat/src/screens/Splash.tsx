import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Waves } from '../components/Waves';

type SplashPhase = 'intro' | 'loading' | 'exit-lines' | 'exit-shutter' | 'done';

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
 * Загрузочный оверлей поверх приложения.
 * Интро: диагонали схлопываются в кольцо. Выход: кольцо -> линия -> затвор.
 */
export function SplashOverlay({ text, error, ready, onExited }: SplashOverlayProps) {
  const reduceMotion = usePrefersReducedMotion();
  const [phase, setPhase] = useState<SplashPhase>(() => (reduceMotion ? 'loading' : 'intro'));
  const exitStarted = useRef(false);
  const exited = useRef(false);
  const fallbackRef = useRef<number | null>(null);
  const ringRef = useRef<HTMLDivElement | null>(null);
  const [ringCenter, setRingCenter] = useState<{ x: number; y: number } | null>(null);

  const measureRing = useCallback(() => {
    const el = ringRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setRingCenter({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  }, []);

  useLayoutEffect(() => {
    measureRing();
    window.addEventListener('resize', measureRing);
    return () => window.removeEventListener('resize', measureRing);
  }, [measureRing, phase]);

  const finish = useCallback(() => {
    if (exited.current) return;
    exited.current = true;
    if (fallbackRef.current !== null) window.clearTimeout(fallbackRef.current);
    onExited();
  }, [onExited]);

  // Старт выхода, когда приложение готово (и нет ошибки).
  useEffect(() => {
    if (!ready || error || exitStarted.current) return;
    exitStarted.current = true;
    measureRing();

    if (reduceMotion) {
      setPhase('exit-shutter'); // в reduced-motion это fade через CSS
      fallbackRef.current = window.setTimeout(finish, 260);
      return;
    }

    setPhase('exit-lines');
    fallbackRef.current = window.setTimeout(finish, 1500);
  }, [ready, error, reduceMotion, finish, measureRing]);

  useEffect(() => () => {
    if (fallbackRef.current !== null) window.clearTimeout(fallbackRef.current);
  }, []);

  // Интро заканчивается само — переходим в обычную загрузку.
  const onIntroEnd = useCallback(() => {
    setPhase((p) => (p === 'intro' ? 'loading' : p));
  }, []);

  const onExitLinesEnd = useCallback(() => {
    setPhase((p) => (p === 'exit-lines' ? 'exit-shutter' : p));
  }, []);

  const onShutterEnd = useCallback((e: React.AnimationEvent<HTMLDivElement>) => {
    // Ловим только окончание анимации панели, не всплытие от детей.
    if (e.target !== e.currentTarget) return;
    if (phase === 'exit-shutter') finish();
  }, [phase, finish]);

  if (phase === 'done') return null;

  const exiting = phase === 'exit-lines' || phase === 'exit-shutter';
  const shutter = phase === 'exit-shutter';
  const ringMode: 'intro' | 'spin' | 'exit' =
    phase === 'intro' ? 'intro' : phase === 'exit-lines' || phase === 'exit-shutter' ? 'exit' : 'spin';

  const content = (
    <div className="splash__content">
      <div className="splash__logo">Redline</div>
      <div className="splash__status" aria-live="polite">
        {error ? (
          <p className="splash__error" role="alert">{error}</p>
        ) : (
          <>
            <div ref={ringRef} className="splash-ring-anchor">
              <SplashRing mode={ringMode} />
            </div>
            {text && <p className="splash__text">{text}</p>}
          </>
        )}
      </div>
    </div>
  );

  const overlayClass = [
    'splash-overlay',
    exiting ? 'splash-overlay--exiting' : '',
    shutter ? 'splash-overlay--shutter' : '',
    reduceMotion ? 'splash-overlay--reduce' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={overlayClass} aria-busy={!error && !exiting}>
      {!reduceMotion && phase === 'intro' && ringCenter && (
        <IntroLines center={ringCenter} onDone={onIntroEnd} />
      )}
      {!reduceMotion && phase === 'exit-lines' && ringCenter && (
        <ExitLine center={ringCenter} onDone={onExitLinesEnd} />
      )}

      {shutter ? (
        <>
          <div className="splash-panel splash-panel--tl" onAnimationEnd={onShutterEnd}>
            {content}
            <Waves />
            <div className="splash-cutline" aria-hidden="true" />
          </div>
          <div className="splash-panel splash-panel--br" aria-hidden="true">
            {content}
            <Waves />
            <div className="splash-cutline" aria-hidden="true" />
          </div>
        </>
      ) : (
        <div className="splash-panel splash-panel--full">
          {content}
          <Waves />
        </div>
      )}
    </div>
  );
}

/** Кольцо из двух дуг — заменяет .rl-spinner. */
function SplashRing({ mode }: { mode: 'intro' | 'spin' | 'exit' }) {
  // Две дуги по ~150° с зазорами.
  const r = 22;
  const c = 2 * Math.PI * r;
  const arc = c * (150 / 360);
  const gap = c - arc;

  return (
    <svg
      className={`splash-ring splash-ring--${mode}`}
      viewBox="0 0 50 50"
      width="52"
      height="52"
      aria-hidden="true"
      focusable="false"
    >
      <g className="splash-ring__rotor">
        <circle
          className="splash-ring__arc"
          cx="25"
          cy="25"
          r={r}
          style={{ strokeDasharray: `${arc} ${gap}` }}
        />
        <circle
          className="splash-ring__arc"
          cx="25"
          cy="25"
          r={r}
          style={{ strokeDasharray: `${arc} ${gap}` }}
          transform="rotate(180 25 25)"
        />
      </g>
    </svg>
  );
}

/**
 * Интро: две диагональные линии (45°), схлопываются к центру кольца.
 */
function IntroLines({ center, onDone }: { center: { x: number; y: number }; onDone: () => void }) {
  const doneRef = useRef(false);
  const finish = useCallback(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone();
  }, [onDone]);

  useEffect(() => {
    const t = window.setTimeout(finish, 650);
    return () => window.clearTimeout(t);
  }, [finish]);

  return (
    <div className="splash-intro-lines" aria-hidden="true" onAnimationEnd={finish}>
      <div
        className="splash-intro-line splash-intro-line--a"
        style={{ left: center.x, top: center.y }}
      />
      <div
        className="splash-intro-line splash-intro-line--b"
        style={{ left: center.x, top: center.y }}
      />
    </div>
  );
}

/** Выход: одна диагональ из центра на весь экран. */
function ExitLine({ center, onDone }: { center: { x: number; y: number }; onDone: () => void }) {
  const doneRef = useRef(false);
  const finish = useCallback((e?: React.AnimationEvent<HTMLDivElement>) => {
    if (e && e.target !== e.currentTarget) return;
    if (doneRef.current) return;
    doneRef.current = true;
    onDone();
  }, [onDone]);

  useEffect(() => {
    const t = window.setTimeout(() => finish(), 450);
    return () => window.clearTimeout(t);
  }, [finish]);

  return (
    <div className="splash-exit-line" aria-hidden="true">
      <div
        className="splash-exit-line__line"
        style={{ left: center.x, top: center.y }}
        onAnimationEnd={finish}
      />
    </div>
  );
}

function usePrefersReducedMotion(): boolean {
  const [reduce, setReduce] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent) => setReduce(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return reduce;
}
