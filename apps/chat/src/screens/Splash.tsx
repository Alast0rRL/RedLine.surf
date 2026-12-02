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
    fallbackRef.current = window.setTimeout(finish, 1800);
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

type Pt = [number, number];
type MorphMode = 'intro' | 'spin' | 'exit';

const RING_R = 22;
const SPIN_DEG_PER_MS = 0.36; // один оборот ~1 с
const INTRO_MS = 1300;
const EXIT_MS = 700;

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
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
 * Дуга кольца (центр c, радиус r, середина midDeg, размах sweepDeg со знаком), «согнутая» на долю bend:
 * bend=0 — прямой отрезок той же длины, касательный к кольцу в середине дуги; bend=1 — сама дуга.
 * Длина и середина не меняются, растёт только кривизна — линия честно скручивается в дугу.
 */
function bentArc(c: Pt, r: number, midDeg: number, sweepDeg: number, bend: number): Pt[] {
  const m = (midDeg * Math.PI) / 180;
  const e: Pt = [Math.cos(m), Math.sin(m)];
  const mid: Pt = [c[0] + r * e[0], c[1] + r * e[1]];
  if (bend < 0.002) {
    const half = (r * Math.abs(sweepDeg) * Math.PI) / 360;
    const s = Math.sign(sweepDeg);
    const t: Pt = [-e[1] * s, e[0] * s];
    return linePts([mid[0] - t[0] * half, mid[1] - t[1] * half], [mid[0] + t[0] * half, mid[1] + t[1] * half]);
  }
  const R = r / bend;
  const cb: Pt = [mid[0] - e[0] * R, mid[1] - e[1] * R];
  const span = (sweepDeg * bend) / 2;
  return arcPts(cb, R, midDeg - span, midDeg + span);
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
 * Две красные линии, которые по-настоящему скручиваются в кольцо из двух дуг и обратно.
 * intro: две длинные параллельные диагонали подъезжают к центру и укорачиваются до длины дуг (прямые),
 *        затем изгибаются (кривизна 0 → 1/r) в кольцо, и кольцо разгоняется;
 * spin:  кольцо крутится;
 * exit:  дуги распрямляются в два коротких отрезка и вытягиваются в одну диагональ через центр
 *        (её подхватывает шторка).
 */
function MorphLines({ center, mode, onIntroDone, onExitDone }: {
  center: { x: number; y: number };
  mode: MorphMode;
  onIntroDone: () => void;
  onExitDone: () => void;
}) {
  const pathA = useRef<SVGPathElement | null>(null);
  const pathB = useRef<SVGPathElement | null>(null);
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
    const frame = (now: number) => {
      const dt = Math.min(64, Math.max(0, now - last));
      last = now;
      const w = window.innerWidth;
      const h = window.innerHeight;
      const c: Pt = [center.x, center.y];
      const m = modeRef.current;
      const t = Math.max(0, now - startRef.current);
      // диагональ «снизу-слева → вверх-вправо» (как на сайте), длиннее экрана
      const len = Math.hypot(w, h) * 0.75;
      const u: Pt = [Math.SQRT1_2, -Math.SQRT1_2];
      const n: Pt = [Math.SQRT1_2, Math.SQRT1_2];
      const off = Math.min(w, h) * 0.28;

      if (m === 'spin') angleRef.current += dt * SPIN_DEG_PER_MS;
      else if (m === 'exit') {
        // выход: докручиваем кольцо вперёд до угла, где распрямлённые отрезки лягут по диагонали
        if (!exitFromRef.current) {
          const from = angleRef.current;
          let to = Math.ceil(from / 180) * 180;
          if (to - from < 20) to += 180;
          exitFromRef.current = { from, to };
        }
        const { from, to } = exitFromRef.current;
        const q = clamp01(t / (EXIT_MS * 0.45));
        angleRef.current = from + (to - from) * (1 - (1 - q) * (1 - q)); // без остановки: сразу продолжает вращение и плавно тормозит
      }
      const ang = angleRef.current % 360;
      // A: верхняя-левая дуга 150°→300° (середина 225°), B: нижняя-правая 120°→−30° (середина 45°).
      // При ang=0 касательные в серединах обеих дуг смотрят по диагонали u — как исходные линии.
      const arc = (bend: number) => [
        bentArc(c, RING_R, 225 + ang, 150, bend),
        bentArc(c, RING_R, 45 + ang, -150, bend),
      ];

      let a: Pt[];
      let b: Pt[];
      if (m === 'intro') {
        // Одно непрерывное движение: каждая линия скользит вдоль себя (A — к верху-справа, B — к низу-слева),
        // на ходу укорачивается, сближается с кольцом и закручивается. В конце её скорость равна скорости
        // вращения кольца, поэтому кольцо просто продолжает движение линий.
        const x = clamp01(t / INTRO_MS);
        const g = 1 - (1 - x) ** 3; // длина: быстро в начале, мягко в конце
        const near = easeInOut(x); // сближение
        const bend = (() => {
          const q = clamp01((x - 0.3) / 0.7);
          return q * q * (3 - 2 * q);
        })();
        const vEnd = (RING_R * SPIN_DEG_PER_MS * Math.PI) / 180; // px/мс на кольце
        const slide = len * 0.6 * (1 - x) ** 3 + vEnd * INTRO_MS * (1 - x);
        const arcLen = (RING_R * 150 * Math.PI) / 180;
        const L = len * 2 + (arcLen - len * 2) * g;
        const k = bend / RING_R;
        const strand = (midDeg: number, shift: number, dir: 1 | -1): Pt[] => {
          const mr = (midDeg * Math.PI) / 180;
          const mf: Pt = [c[0] + RING_R * Math.cos(mr), c[1] + RING_R * Math.sin(mr)];
          const nu: Pt = [-Math.cos(mr), -Math.sin(mr)];
          const o: Pt = [w / 2 + n[0] * shift, h / 2 + n[1] * shift];
          const dn = (o[0] - mf[0]) * n[0] + (o[1] - mf[1]) * n[1];
          const back = (1 - near) * dn;
          const mid: Pt = [mf[0] + n[0] * back - u[0] * slide * dir, mf[1] + n[1] * back - u[1] * slide * dir];
          return curvePts(mid, u, nu, L, k);
        };
        a = strand(225, -off, 1);
        b = strand(45, off, -1);
        if (t >= INTRO_MS && doneRef.current !== 'intro') {
          doneRef.current = 'intro';
          cbs.current.onIntroDone();
        }
      } else if (m === 'exit') {
        const ep = t / EXIT_MS;
        if (ep < 0.45) {
          [a, b] = arc(1 - easeInOut(clamp01(ep / 0.45)));
        } else {
          const p = easeInOut(clamp01((ep - 0.45) / 0.55));
          const [sa, sb] = arc(0);
          const line = linePts([c[0] - u[0] * len * 1.4, c[1] - u[1] * len * 1.4], [c[0] + u[0] * len * 1.4, c[1] + u[1] * len * 1.4]);
          // цель в том же направлении, что и отрезок, иначе он «выворачивается» через ноль
          const toward = (sg: Pt[]) =>
            (sg[6][0] - sg[0][0]) * u[0] + (sg[6][1] - sg[0][1]) * u[1] >= 0 ? line : [...line].reverse();
          const la = toward(sa);
          const lb = toward(sb);
          a = sa.map((pt, i) => lerp(pt, la[i], p));
          b = sb.map((pt, i) => lerp(pt, lb[i], p));
        }
        if (t >= EXIT_MS && doneRef.current !== 'exit') {
          doneRef.current = 'exit';
          cbs.current.onExitDone();
        }
      } else {
        [a, b] = arc(1);
      }
      pathA.current?.setAttribute('d', toD(a));
      pathB.current?.setAttribute('d', toD(b));
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [center.x, center.y]);

  return (
    <svg className="splash-morph" aria-hidden="true" focusable="false">
      <path ref={pathA} className="splash-morph__line" />
      <path ref={pathB} className="splash-morph__line" />
    </svg>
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
