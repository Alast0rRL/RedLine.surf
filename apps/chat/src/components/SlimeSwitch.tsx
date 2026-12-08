import { useId, useLayoutEffect, useRef } from 'react';
import { SPRING, reducedMotion, springDamping } from '../lib/motion';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

export type SlimeTab<T extends string> = { id: T; label: string };

type Geo = { xs: number[]; ws: number[]; h: number; top: number; tw: number };
type Drop = { x: number; v: number; k: number; c: number; size: number };

/**
 * «Слайм»-переключатель на любое число вкладок — тот же вид, что «Чаты | Telegram» (ChatSwitch.tsx,
 * классы .chat-switch* в app.css), но без привязки к ленте: значение и onChange снаружи.
 *
 * Положение капли — дробный номер вкладки p (0 … N-1). При смене значения p едет к новому номеру на
 * общей пружине жестов (SPRING); капля рисуется между вкладками floor(p) и ceil(p): по пути вытягивается
 * мостиком и тоньшает, за ней на своих пружинках догоняют две капельки и сливаются (SVG-фильтр goo).
 * Белый текст — второй слой, обрезанный по капле: буквы «заливаются» там, где она лежит.
 */
export function SlimeSwitch<T extends string>({
  tabs,
  value,
  onChange,
  label,
  className,
}: {
  tabs: SlimeTab<T>[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  className?: string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const filterId = `rl-slime-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const index = Math.max(0, tabs.findIndex((t) => t.id === value));
  // живое состояние анимации — вне React: каждый кадр меняет только transform
  const anim = useRef<{ p: number; v: number; target: number; raf: number; draw: ((p: number, v: number, dt: number) => boolean) | null }>({
    p: index,
    v: 0,
    target: index,
    raf: 0,
    draw: null,
  });

  // Отрисовщик: меряет вкладки, на каждый кадр ставит капле положение и ширину.
  useLayoutEffect(() => {
    const t = track.current;
    if (!t) return;
    const [capL, mid, capR] = ['l', 'm', 'r'].map((k) => t.querySelector<HTMLElement>(`.chat-switch__blob--${k}`)!);
    const drops = [...t.querySelectorAll<HTMLElement>('.chat-switch__blob--drop')];
    const glow = t.querySelector<HTMLElement>('.chat-switch__glow');
    const lit = t.querySelector<HTMLElement>('.chat-switch__lit');
    let geo: Geo = { xs: [], ws: [], h: 34, top: 3, tw: 0 };
    const measure = () => {
      const els = [...t.querySelectorAll<HTMLElement>('.chat-switch__tab')];
      geo = {
        xs: els.map((e) => e.offsetLeft),
        ws: els.map((e) => e.offsetWidth),
        h: capL.offsetHeight || 34,
        top: capL.parentElement?.offsetTop ?? 3,
        tw: t.clientWidth,
      };
    };
    // капельки — на критическом затухании: догоняют центр без колебаний
    const state: Drop[] = drops.map((d, i) => {
      const k = SPRING.stiffness * (i ? 0.75 : 1.2);
      return { x: NaN, v: 0, k, c: 2 * Math.sqrt(k), size: d.offsetWidth || 14 };
    });
    const draw = (p: number, v: number, dt: number): boolean => {
      const { xs, ws, h, top, tw } = geo;
      if (!ws.length) return false;
      const n = ws.length;
      const pc = clamp(p, 0, n - 1);
      const a = Math.floor(pc);
      const b = Math.min(n - 1, a + 1);
      const q = pc - a; // доля пути между вкладками a и b
      const ac = xs[a] + ws[a] / 2;
      const dist = xs[b] + ws[b] / 2 - ac;
      const bell = Math.sin(Math.PI * q); // 0 на вкладке, 1 посередине пути
      const speed = Math.min(1, Math.abs(v) / 3.5);
      // жидкий мостик: длиннее и тоньше к середине пути
      const stretch = Math.abs(dist) * bell * (0.18 + 0.08 * speed);
      let w = ws[a] + (ws[b] - ws[a]) * q + stretch;
      let center = ac + dist * q;
      let sy = 1 - 0.1 * bell - 0.04 * speed;
      const over = p < 0 ? p : p > n - 1 ? p - (n - 1) : 0;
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
      let busy = false;
      state.forEach((s, i) => {
        // dt = 0 — мгновенная установка (первый показ, ресайз): капельки сразу на месте
        if (Number.isNaN(s.x) || dt <= 0) {
          s.x = center;
          s.v = 0;
        } else {
          const acc = -s.k * (s.x - center) - s.c * s.v;
          s.v += acc * dt;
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
    measure();
    anim.current.draw = draw;
    draw(anim.current.p, 0, 0);
    const ro = new ResizeObserver(() => {
      measure();
      draw(anim.current.p, 0, 0);
    });
    ro.observe(t);
    return () => {
      ro.disconnect();
      anim.current.draw = null;
      cancelAnimationFrame(anim.current.raf);
    };
  }, [tabs.length]);

  // Смена значения: пружина везёт p к новому номеру вкладки (единица p — одна вкладка).
  useLayoutEffect(() => {
    const a = anim.current;
    a.target = index;
    cancelAnimationFrame(a.raf);
    if (reducedMotion()) {
      a.p = index;
      a.v = 0;
      a.draw?.(a.p, 0, 0);
      return;
    }
    const damping = springDamping();
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(0.032, (now - last) / 1000); // не больше 2 кадров за шаг: без рывков после паузы
      last = now;
      const acc = -SPRING.stiffness * (a.p - a.target) - damping * a.v;
      a.v += acc * dt;
      a.p += a.v * dt;
      const settled = Math.abs(a.p - a.target) < 0.001 && Math.abs(a.v) < 0.01;
      if (settled) {
        a.p = a.target;
        a.v = 0;
      }
      const dropsBusy = a.draw?.(a.p, a.v, dt) ?? false;
      if (!settled || dropsBusy) a.raf = requestAnimationFrame(step);
    };
    a.raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(a.raf);
  }, [index]);

  return (
    <nav className={`chat-switch slime-switch${className ? ` ${className}` : ''}`} aria-label={label}>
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
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`chat-switch__tab${t.id === value ? ' is-active' : ''}`}
            aria-pressed={t.id === value}
            onClick={() => t.id !== value && onChange(t.id)}
          >
            {t.label}
          </button>
        ))}
        <span className="chat-switch__lit" aria-hidden="true">
          {tabs.map((t) => (
            <span key={t.id}>{t.label}</span>
          ))}
        </span>
      </div>
    </nav>
  );
}
