import { useId, useLayoutEffect, useRef } from 'react';
import { usePager, type PagerFrame } from './ListPager';
import { SPRING } from '../lib/motion';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

type Drop = { x: number; v: number; k: number; c: number; size: number };

/**
 * Капля рисуется из положения ленты (ListPager): тянешь пальцем — она перетекает ровно на столько же.
 * Собрана из двух кругов-концов и середины: концы только едут, середина растягивается scaleX —
 * в каждом кадре меняется лишь transform (раньше менялась ширина, это пересчёт раскладки каждый кадр).
 * Посередине пути капля вытягивается мостиком и чуть тоньшает, у края дорожки сплющивается.
 * За ней на пружинках (общая пружина жестов, без раскачки) тянутся две капельки и сливаются с ней (SVG «goo»).
 * Белый текст — второй слой, обрезанный по капле: буквы «заливаются» там, где она лежит.
 */
function dropRenderer(track: HTMLElement) {
  const [capL, mid, capR] = ['l', 'm', 'r'].map((k) => track.querySelector<HTMLElement>(`.chat-switch__blob--${k}`)!);
  const drops = [...track.querySelectorAll<HTMLElement>('.chat-switch__blob--drop')];
  const glow = track.querySelector<HTMLElement>('.chat-switch__glow');
  const lit = track.querySelector<HTMLElement>('.chat-switch__lit');
  let geo = { ax: 0, aw: 0, bx: 0, bw: 0, h: 0, top: 0, tw: 0 };
  const measure = () => {
    const tabs = track.querySelectorAll<HTMLElement>('.chat-switch__tab');
    geo = {
      ax: tabs[0]?.offsetLeft ?? 0,
      aw: tabs[0]?.offsetWidth ?? 0,
      bx: tabs[1]?.offsetLeft ?? 0,
      bw: tabs[1]?.offsetWidth ?? 0,
      h: capL.offsetHeight || 34,
      top: capL.parentElement?.offsetTop ?? 3,
      tw: track.clientWidth,
    };
  };
  measure();
  // капельки — на критическом затухании от общей пружины: догоняют без колебаний
  const state: Drop[] = drops.map((d, i) => {
    const k = SPRING.stiffness * (i ? 0.75 : 1.2);
    return { x: NaN, v: 0, k, c: 2 * Math.sqrt(k), size: d.offsetWidth || 14 };
  });

  const draw = (f: PagerFrame): boolean => {
    const { ax, aw, bx, bw, h, top, tw } = geo;
    if (!aw) return false;
    const q = clamp(f.p, 0, 1);
    const over = f.p < 0 ? f.p : f.p > 1 ? f.p - 1 : 0;
    const ac = ax + aw / 2;
    const dist = bx + bw / 2 - ac;
    const bell = Math.sin(Math.PI * q);
    const speed = Math.min(1, Math.abs(f.v) / 3.5);
    // жидкий мостик: длиннее и тоньше к середине пути, но без «сосиски» на всю дорожку
    const stretch = dist * bell * (0.18 + 0.08 * speed);
    let w = aw + (bw - aw) * q + stretch;
    let center = ac + dist * q;
    let sy = 1 - 0.1 * bell - 0.04 * speed;
    if (over) {
      // упёрлась в край дорожки — сплющилась
      const o = Math.min(1, Math.abs(over) * 9);
      w *= 1 - 0.18 * o;
      sy *= 1 + 0.1 * o;
      center = clamp(center + Math.sign(over) * w * 0.1 * o, w / 2, tw - w / 2);
    }
    w = Math.max(w, h);
    const left = center - w / 2;
    const ys = sy.toFixed(4);
    capL.style.transform = `translate3d(${left.toFixed(2)}px,0,0) scaleY(${ys})`;
    capR.style.transform = `translate3d(${(left + w - h).toFixed(2)}px,0,0) scaleY(${ys})`;
    mid.style.transform = `translate3d(${(left + h / 2).toFixed(2)}px,0,0) scale(${((w - h) / 100).toFixed(4)},${ys})`;
    if (lit) {
      const inset = top + ((1 - sy) * h) / 2;
      lit.style.clipPath = `inset(${inset.toFixed(2)}px ${(tw - left - w).toFixed(2)}px ${inset.toFixed(2)}px ${left.toFixed(2)}px round 999px)`;
    }
    if (glow) {
      glow.style.transform = `translate3d(${(center - 40).toFixed(2)}px,0,0) scaleX(${(1 + stretch / 80).toFixed(3)})`;
      glow.style.opacity = (0.15 + 0.5 * Math.max(speed, bell * 0.6)).toFixed(3);
    }
    // капельки догоняют центр; отстали — видны, догнали — растворились в капле
    let busy = false;
    const dt = f.dt || 0;
    state.forEach((s, i) => {
      // dt = 0 — мгновенная установка (первый показ, jump после перезагрузки, ресайз): анимации
      // следом не будет, и отставшая капелька так и висела бы над чужой вкладкой
      if (Number.isNaN(s.x) || dt <= 0) {
        s.x = center;
        s.v = 0;
      } else {
        const a = -s.k * (s.x - center) - s.c * s.v;
        s.v += a * dt;
        s.x += s.v * dt;
      }
      const gap = Math.abs(s.x - center);
      if (gap > 1 || Math.abs(s.v) > 15) busy = true;
      else {
        s.x = center;
        s.v = 0;
      }
      const sc = clamp(gap / (w * 0.3), 0, 1) * (1 - i * 0.18);
      drops[i].style.transform = `translate3d(${(s.x - s.size / 2).toFixed(2)}px,0,0) scale(${sc.toFixed(3)})`;
      drops[i].style.opacity = clamp(sc * 4, 0, 1).toFixed(3);
    });
    return busy;
  };
  return { draw, measure };
}

/** «Чаты | Telegram» — переключатель показываем только при подключённом Telegram. */
export function ChatSwitch() {
  const pager = usePager();
  const track = useRef<HTMLDivElement>(null);
  const filterId = `rl-goo-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const engine = pager?.engine;
  const on = !!pager?.multi;

  useLayoutEffect(() => {
    const t = track.current;
    if (!t || !engine) return;
    const r = dropRenderer(t);
    const unsub = engine.subscribe(r.draw);
    const ro = new ResizeObserver(() => {
      r.measure();
      r.draw({ p: engine.p, v: 0, dt: 0, moving: false });
    });
    ro.observe(t);
    return () => {
      unsub();
      ro.disconnect();
    };
  }, [engine, on]);

  if (!pager || !on) return null;
  const onTg = pager.tab === 'tg';
  const labels = (
    <>
      <span>Чаты</span>
      <span>Telegram</span>
    </>
  );
  return (
    <nav className="chat-switch" aria-label="Чаты">
      <div ref={track} className="chat-switch__track">
        <svg className="chat-switch__defs" aria-hidden="true" focusable="false">
          <filter id={filterId}>
            <feGaussianBlur in="SourceGraphic" stdDeviation="5" result="blur" />
            <feColorMatrix in="blur" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -8" result="goo" />
            <feComposite in="SourceGraphic" in2="goo" operator="atop" />
          </filter>
        </svg>
        <span className="chat-switch__glow" aria-hidden="true" />
        <span className="chat-switch__goo" aria-hidden="true" style={{ filter: `url(#${filterId})` }}>
          <span className="chat-switch__blob chat-switch__blob--l" />
          <span className="chat-switch__blob chat-switch__blob--m" />
          <span className="chat-switch__blob chat-switch__blob--r" />
          <span className="chat-switch__blob chat-switch__blob--drop" />
          <span className="chat-switch__blob chat-switch__blob--drop" />
        </span>
        <button type="button" className={`chat-switch__tab${!onTg ? ' is-active' : ''}`} aria-pressed={!onTg} onClick={() => pager.go('chats')}>
          Чаты
        </button>
        <button type="button" className={`chat-switch__tab${onTg ? ' is-active' : ''}`} aria-pressed={onTg} onClick={() => pager.go('tg')}>
          Telegram
        </button>
        <span className="chat-switch__lit" aria-hidden="true">{labels}</span>
      </div>
    </nav>
  );
}
