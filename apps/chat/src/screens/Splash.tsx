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
    if (phase === 'intro') return; // сначала линии должны собраться в кольцо
    exitStarted.current = true;
    measureRing();

    if (reduceMotion) {
      setPhase('exit-shutter'); // в reduced-motion это fade через CSS
      fallbackRef.current = window.setTimeout(finish, 260);
      return;
    }

    setPhase('exit-lines');
    fallbackRef.current = window.setTimeout(finish, 3200);
  }, [ready, error, phase, reduceMotion, finish, measureRing]);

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
            <div ref={ringRef} className="splash-ring-anchor" style={{ width: 52, height: 52 }}>
              {reduceMotion && <SplashRing mode={ringMode} />}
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
      {!reduceMotion && !shutter && ringCenter && (
        <MorphLines
          center={ringCenter}
          mode={phase === 'intro' ? 'intro' : phase === 'exit-lines' ? 'exit' : 'spin'}
          onIntroDone={onIntroEnd}
          onExitDone={onExitLinesEnd}
        />
      )}

      {shutter && !reduceMotion ? (
        <Curtain center={ringCenter} onDone={finish}>
          {content}
          <Waves />
        </Curtain>
      ) : shutter ? (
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

type Pt = [number, number];
type MorphMode = 'intro' | 'spin' | 'exit';

const RING_R = 22;
const SPIN_DEG_PER_MS = 0.36; // один оборот ~1 с
const INTRO_MS = 1100;
const EXIT_MS = 800;

const clamp01 = (t: number) => Math.min(1, Math.max(0, t));
const lerp = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/** 7 точек прямой (M + две кубические кривые) от a до b — прямая, записанная как кривая. */
function linePts(a: Pt, b: Pt): Pt[] {
  return Array.from({ length: 7 }, (_, i) => lerp(a, b, i / 6));
}

/** 7 точек дуги окружности (две кубические кривые) от угла from до to, градусы. */
function arcPts(c: Pt, r: number, from: number, to: number): Pt[] {
  const out: Pt[] = [];
  const mid = (from + to) / 2;
  for (const [a0, a1] of [[from, mid], [mid, to]] as const) {
    const a = (a0 * Math.PI) / 180;
    const b = (a1 * Math.PI) / 180;
    const k = (4 / 3) * Math.tan((b - a) / 4);
    const p0: Pt = [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)];
    const p3: Pt = [c[0] + r * Math.cos(b), c[1] + r * Math.sin(b)];
    const p1: Pt = [p0[0] - k * r * Math.sin(a), p0[1] + k * r * Math.cos(a)];
    const p2: Pt = [p3[0] + k * r * Math.sin(b), p3[1] - k * r * Math.cos(b)];
    if (!out.length) out.push(p0);
    out.push(p1, p2, p3);
  }
  return out;
}

/**
 * Кривая длины len с серединой mid, касательной tau (единичный вектор, направление пути) и кривизной k,
 * изогнутая в сторону nu (единичная нормаль). k≈0 — прямой отрезок.
 */
function curvePts(mid: Pt, tau: Pt, nu: Pt, len: number, k: number): Pt[] {
  const theta = Math.min(len * k, Math.PI * 1.95);
  if (theta < 1e-3) {
    const h = len / 2;
    return linePts([mid[0] - tau[0] * h, mid[1] - tau[1] * h], [mid[0] + tau[0] * h, mid[1] + tau[1] * h]);
  }
  const R = len / theta;
  const cc: Pt = [mid[0] + nu[0] * R, mid[1] + nu[1] * R];
  const rx = mid[0] - cc[0];
  const ry = mid[1] - cc[1];
  const alpha = (Math.atan2(ry, rx) * 180) / Math.PI;
  const sigma = rx * tau[1] - ry * tau[0] >= 0 ? 1 : -1;
  const half = ((theta / 2) * 180) / Math.PI;
  return arcPts(cc, R, alpha - sigma * half, alpha + sigma * half);
}

const toD = (p: Pt[]) =>
  `M${p[0][0]},${p[0][1]} C${p[1][0]},${p[1][1]} ${p[2][0]},${p[2][1]} ${p[3][0]},${p[3][1]} ` +
  `C${p[4][0]},${p[4][1]} ${p[5][0]},${p[5][1]} ${p[6][0]},${p[6][1]}`;

/**
 * Две светящиеся красные точки — «кометы» на одной окружности, напротив друг друга.
 * intro: точки вспыхивают на белом фоне и разгоняются, за каждой растёт хвост-дуга — вместе они замыкают кольцо;
 * spin:  кольцо из двух комет крутится, пока идёт загрузка;
 * exit:  не останавливаясь, хвосты распрямляются, кольцо раскрывается в одну красную линию по диагонали
 *        через центр (её подхватывает шторка), точки гаснут.
 */
function MorphLines({ center, mode, onIntroDone, onExitDone }: {
  center: { x: number; y: number };
  mode: MorphMode;
  onIntroDone: () => void;
  onExitDone: () => void;
}) {
  const pathA = useRef<SVGPathElement | null>(null);
  const pathB = useRef<SVGPathElement | null>(null);
  const coreA = useRef<SVGPathElement | null>(null);
  const coreB = useRef<SVGPathElement | null>(null);
  const dotA = useRef<SVGCircleElement | null>(null);
  const dotB = useRef<SVGCircleElement | null>(null);
  const modeRef = useRef(mode);
  const startRef = useRef(performance.now());
  const angleRef = useRef(0);
  const exitFromRef = useRef<{ from: number; to: number } | null>(null);
  const doneRef = useRef<MorphMode | null>(null);
  const cbs = useRef({ onIntroDone, onExitDone });
  cbs.current = { onIntroDone, onExitDone };

  if (modeRef.current !== mode) {
    modeRef.current = mode;
    startRef.current = performance.now();
  }

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const smooth = (x: number) => {
      const q = clamp01(x);
      return q * q * (3 - 2 * q);
    };
    const setDot = (el: SVGCircleElement | null, p: Pt, r: number, o: number) => {
      if (!el) return;
      el.setAttribute('cx', String(p[0]));
      el.setAttribute('cy', String(p[1]));
      el.setAttribute('r', String(Math.max(0, r)));
      el.style.opacity = String(o);
    };
    const frame = (now: number) => {
      const dt = Math.min(64, Math.max(0, now - last));
      last = now;
      const w = window.innerWidth;
      const h = window.innerHeight;
      const c: Pt = [center.x, center.y];
      const m = modeRef.current;
      const t = Math.max(0, now - startRef.current);
      const u: Pt = [Math.SQRT1_2, -Math.SQRT1_2]; // диагональ снизу-слева → вверх-вправо
      const DOT = 4.5;
      const TAIL = 150; // градусов хвоста у каждой кометы в кольце

      let a: Pt[];
      let b: Pt[];
      let headA: Pt;
      let headB: Pt;
      let dotR = DOT;
      let dotO = 1;
      let lineO = 1;

      if (m !== 'exit') {
        let tail = TAIL;
        if (m === 'intro') {
          const x = clamp01(t / INTRO_MS);
          // точки вспыхивают (с лёгким перелётом размера), затем разгоняются, хвосты растут до полукольца
          const pop = clamp01(x / 0.25);
          dotR = DOT * (pop < 1 ? 1.6 * Math.sin((pop * Math.PI) / 2) - 0.6 * pop * pop * pop : 1);
          dotO = smooth(x / 0.15);
          angleRef.current += dt * SPIN_DEG_PER_MS * smooth((x - 0.1) / 0.6);
          tail = TAIL * smooth((x - 0.15) / 0.85);
          lineO = smooth((x - 0.15) / 0.2);
          if (t >= INTRO_MS && doneRef.current !== 'intro') {
            doneRef.current = 'intro';
            cbs.current.onIntroDone();
          }
        } else {
          angleRef.current += dt * SPIN_DEG_PER_MS;
        }
        const ang = angleRef.current;
        // голова A — 300°+ang, хвост назад по кругу; B — напротив (120°+ang). Путь B идёт по убыванию угла,
        // как в выходе, чтобы обе кривые были записаны в одну сторону.
        a = arcPts(c, RING_R, 300 + ang - tail, 300 + ang);
        b = arcPts(c, RING_R, 120 + ang, 120 + ang - tail);
        headA = a[6];
        headB = b[0];
      } else {
        // Выход одним движением: кольцо докручивается до диагонали и тормозит, хвосты распрямляются,
        // отрезки сходятся к центру и вытягиваются в одну линию через весь экран.
        const x = clamp01(t / EXIT_MS);
        if (!exitFromRef.current) {
          const from = angleRef.current;
          let to = Math.ceil(from / 180) * 180;
          if (to - from < 30) to += 180;
          exitFromRef.current = { from, to };
        }
        const { from, to } = exitFromRef.current;
        const q = clamp01(x / 0.6);
        const ang = from + (to - from) * (1 - (1 - q) ** 3); // без остановки: та же скорость, плавное торможение
        angleRef.current = ang;
        const unbend = smooth(x / 0.6);
        const merge = smooth((x - 0.3) / 0.7);
        const grow = smooth((x - 0.25) / 0.75);
        const arcLen = (RING_R * TAIL * Math.PI) / 180;
        const full = Math.hypot(w, h) * 2.2;
        const L = arcLen + (full - arcLen) * grow;
        // общий угол изгиба только убывает (150° → 0), как бы ни росла длина — без гигантских дуг
        const k = (((TAIL * Math.PI) / 180) * (1 - unbend)) / L;
        const strand = (midDeg: number): Pt[] => {
          const mr = (midDeg * Math.PI) / 180;
          const e: Pt = [Math.cos(mr), Math.sin(mr)];
          const rr = RING_R * (1 - merge);
          const mid: Pt = [c[0] + e[0] * rr, c[1] + e[1] * rr];
          const ar = ((ang % 360) * Math.PI) / 180;
          const tau: Pt = [u[0] * Math.cos(ar) - u[1] * Math.sin(ar), u[0] * Math.sin(ar) + u[1] * Math.cos(ar)];
          return curvePts(mid, tau, [-e[0], -e[1]], L, k);
        };
        a = strand(225 + ang);
        b = strand(45 + ang);
        headA = a[6];
        headB = b[0];
        dotO = 1 - smooth(x / 0.45);
        if (t >= EXIT_MS && doneRef.current !== 'exit') {
          doneRef.current = 'exit';
          cbs.current.onExitDone();
        }
      }

      for (const [el, pts] of [[pathA, a], [pathB, b], [coreA, a], [coreB, b]] as const) {
        el.current?.setAttribute('d', toD(pts));
        if (el.current) el.current.style.opacity = String(lineO);
      }
      setDot(dotA.current, headA, dotR, dotO);
      setDot(dotB.current, headB, dotR, dotO);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [center.x, center.y]);

  return (
    <svg className="splash-morph" aria-hidden="true" focusable="false">
      <path ref={pathA} className="rl-saber" />
      <path ref={pathB} className="rl-saber" />
      <path ref={coreA} className="rl-saber__core" />
      <path ref={coreB} className="rl-saber__core" />
      <circle ref={dotA} className="rl-saber__dot" r="0" />
      <circle ref={dotB} className="rl-saber__dot" r="0" />
    </svg>
  );
}

const CURTAIN_MS = 1250;
const CURTAIN_GAP = 26; // «привычное» расстояние между линиями, px

/**
 * Занавес после заставки: экран режется ровно по линии, в которую свернулось кольцо (45° через центр кольца).
 * Половины вместе со своими светящимися краями сначала расходятся на привычное расстояние — приоткрывают
 * приложение узкой щелью, чуть задерживаются, — затем разъезжаются полностью.
 */
function Curtain({ center, onDone, children }: {
  center: { x: number; y: number } | null;
  onDone: () => void;
  children: React.ReactNode;
}) {
  const sideA = useRef<HTMLDivElement | null>(null);
  const sideB = useRef<HTMLDivElement | null>(null);
  const done = useRef(onDone);
  done.current = onDone;
  const w = window.innerWidth;
  const h = window.innerHeight;
  const c: Pt = center ? [center.x, center.y] : [w / 2, h / 2];
  const D = Math.hypot(w, h) * 2;
  const u: Pt = [Math.SQRT1_2, -Math.SQRT1_2];
  const n: Pt = [Math.SQRT1_2, Math.SQRT1_2];
  const p1: Pt = [c[0] - u[0] * D, c[1] - u[1] * D];
  const p2: Pt = [c[0] + u[0] * D, c[1] + u[1] * D];
  const poly = (sgn: 1 | -1) => {
    const q = (p: Pt) => `${p[0] + sgn * n[0] * D}px ${p[1] + sgn * n[1] * D}px`;
    return `polygon(${p1[0]}px ${p1[1]}px, ${p2[0]}px ${p2[1]}px, ${q(p2)}, ${q(p1)})`;
  };
  const edge = `M${p1[0]},${p1[1]} L${p2[0]},${p2[1]}`;

  useEffect(() => {
    const start = performance.now();
    const far = Math.hypot(window.innerWidth, window.innerHeight);
    const smooth = (x: number) => {
      const q = clamp01(x);
      return q * q * (3 - 2 * q);
    };
    let raf = 0;
    const frame = (now: number) => {
      const x = clamp01((now - start) / CURTAIN_MS);
      const peek = smooth(x / 0.3) * (CURTAIN_GAP / 2);
      const q = clamp01((x - 0.5) / 0.5);
      const open = q * q * q * far * 1.1; // разгон, как у тяжёлой шторы
      const off = peek + open;
      if (sideA.current) sideA.current.style.transform = `translate(${-n[0] * off}px, ${-n[1] * off}px)`;
      if (sideB.current) sideB.current.style.transform = `translate(${n[0] * off}px, ${n[1] * off}px)`;
      if (x >= 1) {
        done.current();
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <>
      {([[-1, sideA], [1, sideB]] as const).map(([sgn, ref]) => (
        <div key={sgn} ref={ref} className="splash-curtain" aria-hidden={sgn === 1 ? true : undefined}>
          <div className="splash-panel" style={{ clipPath: poly(sgn) }}>{children}</div>
          <svg className="splash-morph" aria-hidden="true" focusable="false">
            <path className="rl-saber" d={edge} />
            <path className="rl-saber__core" d={edge} />
          </svg>
        </div>
      ))}
    </>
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
