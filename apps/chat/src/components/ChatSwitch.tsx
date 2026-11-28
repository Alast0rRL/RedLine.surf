import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { navigate, useHashRoute } from '../hooks/useHashRoute';
import { isTgConnected } from '../tg/client';
import { useTgVersion } from '../tg/hooks';

type Tab = 'chats' | 'tg';
const ORDER: Tab[] = ['chats', 'tg'];
const SWIPE_LOCK_PX = 12;
const SWIPE_GO_PX = 70;

/**
 * Свайп влево/вправо по списку чатов — соседняя вкладка, как в Telegram.
 * Список чуть едет за пальцем; вертикальная прокрутка не мешает.
 */
function useTabSwipe(nav: RefObject<HTMLElement | null>, go: RefObject<(dir: 1 | -1) => boolean>, on: boolean) {
  useEffect(() => {
    if (!on) return;
    const pane = nav.current?.closest<HTMLElement>('.pane--list');
    if (!pane) return;
    let st: { x: number; y: number; id: number; mode: 'idle' | 'h' } | null = null;
    const blocked = () => !!document.querySelector('dialog[open], [role="dialog"], [role="menu"], .side-menu');
    const reset = (animate: boolean) => {
      pane.style.transition = animate ? 'transform 0.18s ease-out' : '';
      pane.style.transform = '';
    };
    const onStart = (e: TouchEvent) => {
      st = null;
      if (e.touches.length !== 1 || blocked()) return;
      if ((e.target as HTMLElement).closest('input, textarea, [contenteditable="true"]')) return;
      const t = e.touches[0];
      // у левого края — системный «назад» Android
      if (t.clientX < 24) return;
      st = { x: t.clientX, y: t.clientY, id: t.identifier, mode: 'idle' };
    };
    const onMove = (e: TouchEvent) => {
      if (!st) return;
      const t = [...e.touches].find((x) => x.identifier === st!.id);
      if (!t) return;
      const dx = t.clientX - st.x;
      const dy = t.clientY - st.y;
      if (st.mode === 'idle') {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_LOCK_PX) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.5) {
          st.mode = 'h';
          pane.style.transition = '';
        } else {
          st = null;
          return;
        }
      }
      if (e.cancelable) e.preventDefault();
      pane.style.transform = `translateX(${dx * 0.35}px)`;
    };
    const onEnd = (e: TouchEvent) => {
      const s = st;
      st = null;
      if (!s || s.mode !== 'h') return;
      const t = [...e.changedTouches].find((x) => x.identifier === s.id);
      const dx = (t?.clientX ?? s.x) - s.x;
      reset(true);
      if (e.type === 'touchend' && Math.abs(dx) >= SWIPE_GO_PX) go.current(dx < 0 ? 1 : -1);
    };
    pane.addEventListener('touchstart', onStart, { passive: true });
    pane.addEventListener('touchmove', onMove, { passive: false });
    pane.addEventListener('touchend', onEnd, { passive: true });
    pane.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      pane.removeEventListener('touchstart', onStart);
      pane.removeEventListener('touchmove', onMove);
      pane.removeEventListener('touchend', onEnd);
      pane.removeEventListener('touchcancel', onEnd);
      reset(false);
    };
  }, [nav, go, on]);
}

/**
 * Вкладка, на которой был переключатель в прошлый раз. Список «Чаты» и список Telegram — разные
 * компоненты, переключатель пересоздаётся при смене вкладки, поэтому откуда плыть, помним здесь.
 */
let lastTab: Tab | null = null;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Жидкое перетекание: капля вытягивается к новой вкладке, истончается, перелетает с пружинкой
 * и садится; за ней тянутся две капельки и сливаются с ней (SVG-фильтр «goo»).
 */
function pour(track: HTMLElement, from: Tab, to: Tab): void {
  const main = track.querySelector<HTMLElement>('.chat-switch__blob--main');
  const drops = [...track.querySelectorAll<HTMLElement>('.chat-switch__blob--drop')];
  const tabs = [...track.querySelectorAll<HTMLElement>('.chat-switch__tab')];
  const a = tabs[ORDER.indexOf(from)];
  const b = tabs[ORDER.indexOf(to)];
  if (!main || !a || !b) return;
  const ax = a.offsetLeft, aw = a.offsetWidth, bx = b.offsetLeft, bw = b.offsetWidth;
  const dir = bx > ax ? 1 : -1;
  // у каждого отрезка своя кривая: общая кривая сжала бы растяжение в первые кадры
  const kf = (x: number, w: number, sy: number, offset: number, easing = 'ease-in-out') => ({ transform: `translateX(${x}px) scaleY(${sy})`, width: `${w}px`, offset, easing });
  const stretchW = aw + Math.abs(bx - ax) * 0.65;
  main.animate(
    [
      kf(ax, aw, 1, 0, 'cubic-bezier(0.5, 0, 0.5, 1)'),
      // хвост ещё держится за старую вкладку, нос уже тянется к новой — капля вытягивается и тоньшает
      kf(dir > 0 ? ax : ax + aw - stretchW, stretchW, 0.78, 0.4, 'cubic-bezier(0.3, 0, 0.2, 1)'),
      // отрывается и перелетает чуть дальше цели
      kf(bx + dir * 6, bw + 4, 1.08, 0.7, 'ease-in-out'),
      kf(bx - dir * 2, bw - 2, 0.97, 0.84),
      kf(bx, bw, 1, 1),
    ],
    { duration: 760, easing: 'linear' },
  );
  // капельки: срываются с хвоста и догоняют основную, по пути сжимаясь
  drops.forEach((d, i) => {
    const size = d.offsetWidth || 14;
    const startX = (dir > 0 ? ax + aw * 0.55 : ax + aw * 0.45) - size / 2;
    const endX = bx + bw / 2 - size / 2;
    d.animate(
      [
        { transform: `translateX(${startX}px) scale(0.2)`, opacity: 0, offset: 0, easing: 'ease-out' },
        { transform: `translateX(${startX + dir * 8}px) scale(1)`, opacity: 1, offset: 0.2 },
        { transform: `translateX(${(startX + endX) / 2}px) scale(${0.9 - i * 0.2})`, opacity: 1, offset: 0.55 },
        { transform: `translateX(${endX}px) scale(0.3)`, opacity: 0, offset: 1 },
      ],
      { duration: 660 + i * 140, delay: 80 + i * 70, easing: 'linear', fill: 'both' },
    );
  });
}

/** Капля стоит под активной вкладкой (без анимации): при загрузке и при смене размера. */
function place(track: HTMLElement, tab: Tab): void {
  const main = track.querySelector<HTMLElement>('.chat-switch__blob--main');
  const el = track.querySelectorAll<HTMLElement>('.chat-switch__tab')[ORDER.indexOf(tab)];
  if (!main || !el) return;
  main.style.transform = `translateX(${el.offsetLeft}px)`;
  main.style.width = `${el.offsetWidth}px`;
}

/** Список под переключателем въезжает со стороны новой вкладки. */
function slideList(nav: HTMLElement, from: Tab, to: Tab): void {
  const list = nav.closest('.pane--list')?.querySelector<HTMLElement>('.pane__scroll');
  if (!list) return;
  const dir = ORDER.indexOf(to) > ORDER.indexOf(from) ? 1 : -1;
  list.animate(
    [
      { transform: `translateX(${dir * 36}px)`, opacity: 0 },
      { transform: 'none', opacity: 1 },
    ],
    { duration: 460, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
  );
}

/** «Чаты | Telegram» — переключатель показываем только при подключённом Telegram. */
export function ChatSwitch() {
  const route = useHashRoute();
  useTgVersion();
  const tg = isTgConnected();
  const onTg = route.name === 'tg' || route.name === 'tg-chat';
  const nav = useRef<HTMLElement>(null);
  const current: Tab = onTg ? 'tg' : 'chats';
  const go = useRef<(dir: 1 | -1) => boolean>(() => false);
  go.current = (dir) => {
    const next = ORDER[ORDER.indexOf(current) + dir];
    if (!next) return false;
    if (next === 'tg') navigate.tg();
    else location.hash = '#/';
    return true;
  };
  useTabSwipe(nav, go, tg);
  const track = useRef<HTMLDivElement>(null);

  // капля на месте до первой отрисовки, а если пришли с другой вкладки — перетекаем оттуда
  useLayoutEffect(() => {
    const t = track.current;
    if (!t) return;
    place(t, current);
    const from = lastTab;
    lastTab = current;
    if (from && from !== current && !reducedMotion()) {
      pour(t, from, current);
      if (nav.current) slideList(nav.current, from, current);
    }
  }, [current, tg]);

  useEffect(() => {
    const t = track.current;
    if (!t || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => place(t, current));
    ro.observe(t);
    return () => ro.disconnect();
  }, [current, tg]);

  if (!tg) return null;
  return (
    <nav ref={nav} className="chat-switch" aria-label="Чаты">
      <div ref={track} className="chat-switch__track">
        <svg className="chat-switch__defs" aria-hidden="true" focusable="false">
          <filter id="rl-goo">
            <feGaussianBlur in="SourceGraphic" stdDeviation="5" result="blur" />
            <feColorMatrix in="blur" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -8" result="goo" />
            <feComposite in="SourceGraphic" in2="goo" operator="atop" />
          </filter>
        </svg>
        <span className="chat-switch__goo" aria-hidden="true">
          <span className="chat-switch__blob chat-switch__blob--main" />
          <span className="chat-switch__blob chat-switch__blob--drop" />
          <span className="chat-switch__blob chat-switch__blob--drop" />
        </span>
        <button
          type="button"
          className={`chat-switch__tab${!onTg ? ' is-active' : ''}`}
          aria-pressed={!onTg}
          onClick={() => {
            if (onTg) location.hash = '#/';
          }}
        >
          Чаты
        </button>
        <button
          type="button"
          className={`chat-switch__tab${onTg ? ' is-active' : ''}`}
          aria-pressed={onTg}
          onClick={() => {
            if (!onTg) navigate.tg();
          }}
        >
          Telegram
        </button>
      </div>
    </nav>
  );
}
