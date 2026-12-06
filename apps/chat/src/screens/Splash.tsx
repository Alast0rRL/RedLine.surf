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

  // экраны, появившиеся под заставкой, берут линии из неё — свой въезд им не нужен (см. RedLines)
  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-splash', '');
    return () => document.documentElement.removeAttribute('data-splash');
  }, []);

  // центр кольца меряем один раз (и при повороте экрана): на выходе содержимое перестраивается в другие
  // панели, и перемер сдвигал кольцо по высоте
  useLayoutEffect(() => {
    measureRing();
    window.addEventListener('resize', measureRing);
    return () => window.removeEventListener('resize', measureRing);
  }, [measureRing]);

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

    if (reduceMotion) {
      setPhase('exit-shutter'); // в reduced-motion это fade через CSS
      fallbackRef.current = window.setTimeout(finish, 260);
      return;
    }

    setPhase('exit-lines');
    fallbackRef.current = window.setTimeout(finish, 4200);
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

      {/* занавес монтируется заранее (с началом выхода) под целой панелью: на телефоне новые слои
          растрируются не сразу, и при монтировании в момент смены был кадр с голым приложением
          и несколько кадров без красных краёв */}
      {exiting && !reduceMotion && (
        <Curtain center={ringCenter} running={shutter} onDone={finish}>
          {content}
          <Waves />
        </Curtain>
      )}

      {exiting && !reduceMotion ? (
        !shutter && (
          <div className="splash-panel splash-panel--full splash-panel--cover">
            {content}
            <Waves />
          </div>
        )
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
const EXIT_MS = 1000;
// линии встречаются в центре через ~0,15 с после того, как хвосты вошли в линию (хвост — 150° на 0,36°/мс)
const MEET_MS = 150 / 0.36 + 150;

const clamp01 = (t: number) => Math.min(1, Math.max(0, t));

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

const toD = (p: Pt[]) =>
  `M${p[0][0]},${p[0][1]} C${p[1][0]},${p[1][1]} ${p[2][0]},${p[2][1]} ${p[3][0]},${p[3][1]} ` +
  `C${p[4][0]},${p[4][1]} ${p[5][0]},${p[5][1]} ${p[6][0]},${p[6][1]}`;

/**
 * Кольцо загрузки из двух красных дуг.
 * intro: две точки плавно появляются, начинают крутиться и вытягиваются в кольцо;
 * spin:  кольцо крутится, пока идёт загрузка;
 * exit:  кольцо замыкается в целый круг, сжимается в точку, из точки по диагонали вытягивается одна линия;
 *        дальше линию раскрывает занавес (две линии расходятся в стороны).
 */
function MorphLines({ center, mode, onIntroDone, onExitDone }: {
  center: { x: number; y: number };
  mode: MorphMode;
  onIntroDone: () => void;
  onExitDone: () => void;
}) {
  const pathA = useRef<SVGPathElement | null>(null);
  const pathB = useRef<SVGPathElement | null>(null);
  const pathL = useRef<SVGPathElement | null>(null);
  // длинная линия выхода — тонкий div (как края занавеса): SVG во весь экран телефон перерисовывал
  // не успевая, и линия пропадала на кадр
  const exitRef = useRef<HTMLDivElement | null>(null);
  const launchRef = useRef<{ ang: number; at: number | null } | null>(null);
  const modeRef = useRef(mode);
  const startRef = useRef(performance.now());
  const angleRef = useRef(0);
  const doneRef = useRef<MorphMode | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  // вращение в режиме spin — анимация браузера (поворот слоя), она идёт и когда JS занят
  const spinAnim = useRef<Animation | null>(null);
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
    const frame = (now: number) => {
      const dt = Math.min(64, Math.max(0, now - last));
      last = now;
      const w = window.innerWidth;
      const h = window.innerHeight;
      const c: Pt = [center.x, center.y];
      const m = modeRef.current;
      const t = Math.max(0, now - startRef.current);
      if (m !== 'spin' && spinAnim.current) {
        const ms = Number(spinAnim.current.currentTime ?? 0);
        angleRef.current += (ms * SPIN_DEG_PER_MS) % 360;
        spinAnim.current.cancel();
        spinAnim.current = null;
      }
      const u: Pt = [Math.SQRT1_2, -Math.SQRT1_2]; // диагональ снизу-слева → вверх-вправо
      const TAIL = 150; // градусов у каждой дуги в кольце

      let tail = TAIL;
      let lineO = 1;
      let width = 3; // толщина дуг: точки толще, в кольце — 3
      let rr = RING_R; // радиус кольца
      let shots = 0; // 0…1 — линии, выстреленные головами дуг (на выходе)
      if (m === 'intro') {
        const x = clamp01(t / INTRO_MS);
        // две точки плавно появляются на месте и начинают вращаться; за каждой остаётся след ровно той
        // длины, сколько она проехала (как у кометы), пока след не станет половиной кольца
        lineO = smooth(x / 0.25);
        angleRef.current += dt * SPIN_DEG_PER_MS * smooth((x - 0.2) / 0.45);
        if (t >= INTRO_MS && doneRef.current !== 'intro') {
          doneRef.current = 'intro';
          cbs.current.onIntroDone();
        }
      } else if (m === 'spin') {
        // кольцо стоит на месте, крутит его слой (см. ниже); дуги рисуем один раз
        const svg = svgRef.current;
        if (svg && !spinAnim.current) {
          svg.style.transformOrigin = `${c[0]}px ${c[1]}px`;
          spinAnim.current = svg.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
            duration: 360 / SPIN_DEG_PER_MS,
            iterations: Infinity,
          });
        } else if (spinAnim.current) {
          raf = requestAnimationFrame(frame);
          return;
        }
      } else {
        // Загрузка окончена: кольцо крутится дальше и, когда головы дуг проходят диагональ, каждая голова
        // выстреливает свою линию (A — ↗, B — ↙). Линии начинаются на кольце, внутри круга дотягиваются
        // друг до друга, наружу улетают к краям; кольцо после выстрела гаснет. Дальше — занавес.
        // крутится только до выстрела: в момент выстрела кольцо замирает, головы стоят на диагонали
        if (!launchRef.current || launchRef.current.at === null) angleRef.current += dt * SPIN_DEG_PER_MS;
        const now0 = angleRef.current;
        if (launchRef.current === null) {
          // голова A (300°+ang) на диагонали ↗ при 315°, голова B (120°+ang) — при 135°: ang ≡ 15 (mod 180)
          const wait = (((15 - now0) % 180) + 180) % 180;
          launchRef.current = { ang: now0 + wait, at: null };
        }
        const L0 = launchRef.current;
        if (L0.at === null && now0 >= L0.ang) {
          L0.at = now;
          angleRef.current = L0.ang; // ровно на диагонали
        }
        const since = L0.at === null ? -1 : now - L0.at;
        const x = since < 0 ? 0 : clamp01(since / EXIT_MS);
        shots = since < 0 ? 0 : x;
        // голова дуги стоит на линии, хвост едет дальше с той же скоростью и втягивается в линию
        if (since >= 0) tail = Math.max(0, TAIL - since * SPIN_DEG_PER_MS);
        if (since >= EXIT_MS && doneRef.current !== 'exit') {
          doneRef.current = 'exit';
          cbs.current.onExitDone();
        }
      }
      const ang = angleRef.current;
      if (m !== 'exit') {
        tail = Math.min(TAIL, ang); // след = пройденный путь
        width = 3 + 2 * (1 - smooth(ang / 40)); // точка чуть крупнее, на ходу вытягивается в линию толщиной 3
      }
      // A и B напротив друг друга; путь B записан по убыванию угла — обе кривые идут в одну сторону
      const a = arcPts(c, Math.max(rr, 0.01), 300 + ang - tail, 300 + ang);
      const b = arcPts(c, Math.max(rr, 0.01), 120 + ang, 120 + ang - tail);
      for (const [el, pts] of [[pathA, a], [pathB, b]] as const) {
        if (!el.current) continue;
        el.current.setAttribute('d', toD(pts));
        el.current.style.opacity = String(tail < 0.5 ? 0 : lineO);
        el.current.style.strokeWidth = String(width);
      }
      if (pathL.current) {
        if (shots > 0) {
          // каждая голова стреляет только ВНУТРЬ: линия идёт от головы к центру, проходит его и летит
          // до края экрана с другой стороны. Наружу от головы лучей нет. Пока хвосты втягиваются, линии
          // ползут к центру и встречаются в нём уже после того, как хвосты вошли (через MEET_MS);
          // дальше разгоняются к краям.
          const ms = shots * EXIT_MS;
          const far = Math.hypot(w, h) * 1.3;
          const len =
            ms < MEET_MS
              ? RING_R * smooth(ms / MEET_MS)
              : RING_R + far * smooth((ms - MEET_MS) / (EXIT_MS - MEET_MS - 30)) ** 1.4;
          const seg = (sg: 1 | -1) => {
            const p0: Pt = [c[0] + sg * u[0] * RING_R, c[1] + sg * u[1] * RING_R];
            const p1: Pt = [c[0] + sg * u[0] * (RING_R - len), c[1] + sg * u[1] * (RING_R - len)];
            return `M${p0[0]},${p0[1]} L${p1[0]},${p1[1]}`;
          };
          const ex = exitRef.current;
          if (len <= RING_R || !ex) {
            // отрезки от голов к центру ещё не сошлись — короткие, рисуем в SVG у кольца
            pathL.current.setAttribute('d', `${seg(1)} ${seg(-1)}`);
            pathL.current.style.opacity = '1';
            if (ex) ex.style.opacity = '0';
          } else {
            // сошлись: это одна линия через центр, половина длины — max(R, len − R)
            pathL.current.style.opacity = '0';
            const EL = 2 * Math.hypot(w, h) + 2 * CORNER_PAD;
            const half = Math.max(RING_R, len - RING_R);
            ex.style.left = `${c[0] - EL / 2}px`;
            ex.style.top = `${c[1] - 1.5}px`;
            ex.style.width = `${EL}px`;
            ex.style.transform = `rotate(-45deg) scaleX(${Math.min(1, (2 * half) / EL)})`;
            ex.style.opacity = '1';
          }
        } else {
          pathL.current.style.opacity = '0';
          if (exitRef.current) exitRef.current.style.opacity = '0';
        }
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      spinAnim.current?.cancel();
      spinAnim.current = null;
    };
  }, [center.x, center.y]);

  return (
    <>
      <svg ref={svgRef} className="splash-morph splash-morph--top" aria-hidden="true" focusable="false">
        <path ref={pathA} className="rl-saber" />
        <path ref={pathB} className="rl-saber" />
        <path ref={pathL} className="rl-saber" />
      </svg>
      <div ref={exitRef} className="splash-edge splash-edge--exit" style={{ opacity: 0 }} aria-hidden="true" />
    </>
  );
}

const CURTAIN_MS = 1000;
const CORNER_PAD = 24; // запас за угол экрана, чтобы свечение края тоже ушло

const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);

/**
 * Занавес после заставки: экран режется ровно по линии, в которую свернулось кольцо (45° через центр кольца).
 * Половины вместе с красными краями расходятся до самых углов экрана и уходят за них.
 */
function Curtain({ center, running, onDone, children }: {
  center: { x: number; y: number } | null;
  /** false — стоит сомкнутым под заставкой (уже отрисован), true — раскрывается. */
  running: boolean;
  onDone: () => void;
  children: React.ReactNode;
}) {
  const sideA = useRef<HTMLDivElement | null>(null);
  const sideB = useRef<HTMLDivElement | null>(null);
  const lineA = useRef<HTMLDivElement | null>(null);
  const lineB = useRef<HTMLDivElement | null>(null);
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
  // край — тонкий div, повёрнутый на -45°: слой толщиной в линию, а не SVG с фильтром на весь экран
  // (телефон не успевал его отрисовать — первые кадры раскрытия были без краёв и с белыми дырами)
  // длина — с запасом на экран в обе стороны от центра; длиннее — огромная текстура и долгая растеризация
  const edgeLen = 2 * Math.hypot(w, h) + 2 * CORNER_PAD;
  // пока занавес ждёт, края почти прозрачны, но на экране — телефон отрисует их заранее
  // (невидимые слои не растрируются, и первые кадры раскрытия были без краёв)
  const edgeStyle = (off: number, second = false): React.CSSProperties => ({
    left: c[0] - edgeLen / 2,
    top: c[1] - 1.5,
    width: edgeLen,
    opacity: running ? (off === 0 && second ? 0 : 1) : 0.002,
    transform: `translate(${n[0] * off}px, ${n[1] * off}px) rotate(-45deg)`,
  });

  useEffect(() => {
    if (!running) return;
    const start = performance.now();
    let raf = 0;
    const move = (el: HTMLElement | null, off: number) => {
      if (el) el.style.transform = `translate(${n[0] * off}px, ${n[1] * off}px) rotate(-45deg)`;
    };
    const frame = (now: number) => {
      const t = now - start;
      const x = clamp01(t / CURTAIN_MS);
      // края расходятся до самых углов экрана (верхний левый и нижний правый — дальние по нормали)
      // и уходят за них вместе с половинами; фоновые линии остаются под ними на своих местах
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const dA = Math.min((0 - c[0]) * n[0] + (0 - c[1]) * n[1], -1) - CORNER_PAD;
      const dB = Math.max((vw - c[0]) * n[0] + (vh - c[1]) * n[1], 1) + CORNER_PAD;
      const e = easeInOut(x);
      const offA = dA * e;
      const offB = dB * e;
      for (const [side, off] of [[sideA.current, offA], [sideB.current, offB]] as const) {
        if (!side) continue;
        side.style.transform = `translate(${n[0] * off}px, ${n[1] * off}px)`;
        // волны половины стоят на месте экрана: под занавесом такие же волны чата (та же высота
        // и фаза), разрез просто открывает их. Раньше волны уезжали с половиной, а на их место
        // въезжал фон без волн — внизу мелькали белые куски и срезы.
        const wv = side.querySelector<HTMLElement>('.waves');
        if (wv) wv.style.transform = `translate(${-n[0] * off}px, ${-n[1] * off}px)`;
      }
      move(lineA.current, offA);
      move(lineB.current, offB);
      // пока края лежат друг на друге, свечение складывалось — линия на миг становилась толще;
      // второй край проявляется по мере расхождения
      if (lineB.current) lineB.current.style.opacity = String(Math.min(1, Math.abs(offB - offA) / 8));
      // края ушли за углы — занавес открыт
      if (x >= 1) {
        done.current();
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [running]);

  return (
    <>
      {([[-1, sideA], [1, sideB]] as const).map(([sgn, ref]) => (
        <div key={sgn} ref={ref} className={`splash-curtain${sgn === 1 ? ' splash-curtain--b' : ''}`} aria-hidden={sgn === 1 ? true : undefined}>
          <div className="splash-panel" style={{ clipPath: poly(sgn) }}>{children}</div>
        </div>
      ))}
      <div ref={lineA} className="splash-edge" style={edgeStyle(0)} aria-hidden="true" />
      <div ref={lineB} className="splash-edge" style={edgeStyle(0, true)} aria-hidden="true" />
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
