import { useEffect, useRef, useState } from 'react';
import type { RedHeadSleepPhase, RedHeadSleepQuality } from '../api';
import './sleep-chart.css';

/** Сверху вниз — от бодрствования к самому глубокому сну. */
const ROWS: { id: RedHeadSleepPhase; label: string }[] = [
  { id: 'awake', label: 'Не спал' },
  { id: 'rem', label: 'Быстрый' },
  { id: 'light', label: 'Лёгкий' },
  { id: 'deep', label: 'Глубокий' },
];
const LEVEL: Record<RedHeadSleepPhase, number> = { awake: 0, rem: 1, light: 2, deep: 3 };
const W = 1000;
const ROW = 56;
const BLOCK = 28;
const H = ROW * ROWS.length;
const HOLD_MS = 180;

const toMin = (s: string) => {
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
};
const hhmm = (min: number) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(Math.round(min) % 60).padStart(2, '0')}`;
export const lasted = (min: number) =>
  min < 60 ? `${min} мин` : min % 60 ? `${Math.floor(min / 60)} ч ${min % 60} мин` : `${min / 60} ч`;

/** Ночь по времени: ступенька — фаза, ширина — сколько она длилась. Нажатие или удержание показывает фазу и часы. */
export function SleepChart({ q, start, end }: { q: RedHeadSleepQuality; start: string; end: string }) {
  const plot = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const from = toMin(start);
  const { stages, span } = q;
  const x = (min: number) => (min / span) * W;

  // палец: короткое движение листает страницу, удержание ведёт по графику
  useEffect(() => {
    const el = plot.current;
    if (!el) return;
    let timer = 0;
    let held = false;
    let at = { x: 0, y: 0 };
    const pick = (clientX: number) => {
      const box = el.getBoundingClientRect();
      const min = Math.min(Math.max((clientX - box.left) / box.width, 0), 1) * span;
      let best = 0;
      let far = Infinity;
      stages.forEach(([a, len], i) => {
        const d = min < a ? a - min : min > a + len ? min - a - len : 0;
        if (d < far) [best, far] = [i, d];
      });
      setPicked(best);
    };
    const down = (e: TouchEvent) => {
      window.clearTimeout(timer);
      held = false;
      at = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      if (e.touches.length > 1) return;
      timer = window.setTimeout(() => {
        held = true;
        pick(at.x);
      }, HOLD_MS);
    };
    const move = (e: TouchEvent) => {
      const t = e.touches[0];
      if (held) {
        e.preventDefault();
        pick(t.clientX);
      } else if (Math.hypot(t.clientX - at.x, t.clientY - at.y) > 8) window.clearTimeout(timer);
    };
    const up = () => window.clearTimeout(timer);
    const click = (e: MouseEvent) => pick(e.clientX);
    el.addEventListener('touchstart', down, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', up);
    el.addEventListener('touchcancel', up);
    el.addEventListener('click', click);
    return () => {
      up();
      el.removeEventListener('touchstart', down);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', up);
      el.removeEventListener('touchcancel', up);
      el.removeEventListener('click', click);
    };
  }, [stages, span]);

  const hours: number[] = [];
  for (let t = Math.ceil(from / 60) * 60; t < from + span; t += 60) hours.push(t);
  const stage = picked === null ? null : stages[picked];
  const top = (phase: RedHeadSleepPhase) => LEVEL[phase] * ROW + (ROW - BLOCK) / 2;

  return (
    <div className="sc">
      <p className="sc__now" aria-live="polite">
        {stage ? (
          <>
            <i className={`is-${stage[2]}`} />
            <b>
              {hhmm(from + stage[0])}–{hhmm(from + stage[0] + stage[1])}
            </b>
            {ROWS[LEVEL[stage[2]]].label.toLowerCase()}, {lasted(stage[1])}
          </>
        ) : (
          'Нажми на график, покажу время и фазу'
        )}
      </p>
      <div className="sc__rows">
        <div className="sc__names">
          {ROWS.map(({ id, label }) => (
            <div key={id} className={`is-${id}${stage && stage[2] !== id ? ' is-dim' : ''}`}>
              <b>{label}</b>
              <span>{lasted(q[id])}</span>
            </div>
          ))}
        </div>
        <div className="sc__plot" ref={plot} role="img" aria-label={`Фазы сна с ${start} до ${end}`}>
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
            <defs>
              {ROWS.map(({ id }) => (
                <linearGradient key={id} id={`sc-${id}`} x1="0" y1={top(id)} x2="0" y2={H} gradientUnits="userSpaceOnUse">
                  <stop offset="0" className={`sc__stop is-${id}`} stopOpacity="0.38" />
                  <stop offset="1" className={`sc__stop is-${id}`} stopOpacity="0.04" />
                </linearGradient>
              ))}
            </defs>
            {hours.map((t) => (
              <line key={t} className="sc__hour" x1={x(t - from)} x2={x(t - from)} y1="0" y2={H} />
            ))}
            {stages.map(([a, len, phase], i) => (
              <rect key={i} x={x(a)} width={x(len)} y={top(phase) + BLOCK} height={H - top(phase) - BLOCK} fill={`url(#sc-${phase})`} />
            ))}
            {stages.slice(1).map(([a, , phase], i) => {
              const [hi, lo] = [top(stages[i][2]), top(phase)].sort((m, n) => m - n);
              return <line key={i} className="sc__step" x1={x(a)} x2={x(a)} y1={hi + BLOCK} y2={lo} />;
            })}
          </svg>
          {stage && <i className={`sc__beam is-${stage[2]}`} style={{ left: `${(stage[0] / span) * 100}%`, width: `${(stage[1] / span) * 100}%` }} />}
          {/* блоки — HTML: у растянутого SVG скругления сплющились бы */}
          {stages.map(([a, len, phase], i) => (
            <i
              key={i}
              className={`sc__block is-${phase}${picked !== null && picked !== i ? ' is-dim' : ''}`}
              style={{ left: `${(a / span) * 100}%`, width: `${(len / span) * 100}%`, top: top(phase), height: BLOCK }}
            />
          ))}
        </div>
      </div>
      <div className="sc__time" aria-hidden="true">
        <span>{start}</span>
        {hours
          .filter((t) => t % 120 === 0 && t - from > 95 && from + span - t > 95)
          .map((t) => (
            <span key={t} className="is-mid" style={{ left: `${((t - from) / span) * 100}%` }}>
              {hhmm(t)}
            </span>
          ))}
        <span>{end}</span>
      </div>
    </div>
  );
}
