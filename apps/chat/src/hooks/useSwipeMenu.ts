import { useEffect, type RefObject } from 'react';

/** Ниже прокручивать уже нечего: иначе палец вверх листает список, а не открывает чат. */
function atBottom(target: Element, root: Element): boolean {
  for (let n: Element | null = target; n && n !== root; n = n.parentElement) {
    if (n.scrollHeight - n.clientHeight - n.scrollTop > 2 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return false;
  }
  return true;
}

/** Экран, который палец вытягивает снизу: start — взялись, move — на сколько px подняли, end — отпустили
 *  (go — открывать, v — скорость вверх, px/мс). */
export interface PullUp {
  start: () => void;
  move: (px: number) => void;
  end: (go: boolean, v: number) => void;
}
const PULL_PX = 60;
const FLICK = 0.3; // px/мс: короткий быстрый бросок тоже открывает

/** Свайп вправо в любом месте экрана открывает боковое меню — тот же жест, что в списке чатов (ChatList).
 *  Свайп вверх тянет up за пальцем, если экран уже прокручен до конца.
 *  Нужен внутри фрейма: касания в нём до страницы чата не доходят. */
export function useSwipeMenu(ref: RefObject<HTMLElement | null>, open: (() => void) | null, up: PullUp | null = null): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || (!open && !up)) return;
    let st: { id: number; x: number; y: number; up: boolean; pulling: boolean; at: number; lastY: number; v: number } | null = null;
    const drop = () => {
      if (st?.pulling) up?.end(false, 0);
      st = null;
    };
    const onStart = (e: TouchEvent) => {
      drop(); // второй палец отменяет жест
      if (e.touches.length !== 1 || !matchMedia('(max-width: 899px)').matches) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
      if ((e.target as HTMLElement).closest?.('input, textarea')) return;
      const t = e.touches[0];
      if (t.clientX < 32) return; // край экрана занят системным «назад»
      const target = e.target as Element;
      // низ экрана занят системным «домой», микрофон — зажатием
      const canUp = !!up && t.clientY < window.innerHeight - 24 && !target.closest('.rh3-mic') && atBottom(target, el);
      st = { id: t.identifier, x: t.clientX, y: t.clientY, up: canUp, pulling: false, at: e.timeStamp, lastY: t.clientY, v: 0 };
    };
    const onMove = (e: TouchEvent) => {
      const s = st;
      const t = s && Array.from(e.touches).find((x) => x.identifier === s.id);
      if (!s || !t) return;
      const dx = t.clientX - s.x;
      const dy = t.clientY - s.y;
      if (s.pulling) {
        if (e.cancelable) e.preventDefault();
        const ms = e.timeStamp - s.at;
        if (ms > 0) s.v = s.v * 0.4 + ((s.lastY - t.clientY) / ms) * 0.6;
        s.at = e.timeStamp;
        s.lastY = t.clientY;
        up?.move(Math.max(0, -dy));
        return;
      }
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      if (up && s.up && !e.defaultPrevented && -dy > Math.abs(dx) * 1.2) {
        if (e.cancelable) e.preventDefault();
        s.pulling = true;
        s.v = -dy / Math.max(1, e.timeStamp - s.at);
        s.at = e.timeStamp;
        s.lastY = t.clientY;
        up.start();
        up.move(-dy);
        return;
      }
      if (!open || e.defaultPrevented || dx <= Math.abs(dy) * 1.2) {
        st = null; // прокрутка или свайп влево
        return;
      }
      if (e.cancelable) e.preventDefault();
      if (dx < 40) return;
      st = null;
      open();
    };
    const onEnd = (e: TouchEvent) => {
      const s = st;
      if (!s?.pulling || !Array.from(e.changedTouches).some((t) => t.identifier === s.id)) return drop();
      st = null;
      const px = s.y - s.lastY;
      const v = e.timeStamp - s.at > 80 ? 0 : s.v; // палец замер перед отпусканием
      up?.end(v > -0.2 && (px >= PULL_PX || (px >= 30 && v >= FLICK)), v);
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', drop, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', drop);
      drop();
    };
  }, [ref, open, up]);
}
