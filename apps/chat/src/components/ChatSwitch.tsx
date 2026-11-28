import { useEffect, useRef, type RefObject } from 'react';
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
  if (!tg) return null;
  return (
    <nav ref={nav} className="chat-switch" aria-label="Чаты">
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
    </nav>
  );
}
