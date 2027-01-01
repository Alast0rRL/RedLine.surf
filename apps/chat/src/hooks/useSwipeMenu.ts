import { useEffect, type RefObject } from 'react';

/** Ниже прокручивать уже нечего: иначе палец вверх листает список, а не открывает чат. */
function atBottom(target: Element, root: Element): boolean {
  for (let n: Element | null = target; n && n !== root; n = n.parentElement) {
    if (n.scrollHeight - n.clientHeight - n.scrollTop > 2 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return false;
  }
  return true;
}

/** Свайп вправо в любом месте экрана открывает боковое меню — тот же жест, что в списке чатов (ChatList).
 *  Свайп вверх вызывает up, если экран уже прокручен до конца.
 *  Нужен внутри фрейма: касания в нём до страницы чата не доходят. */
export function useSwipeMenu(ref: RefObject<HTMLElement | null>, open: (() => void) | null, up: (() => void) | null = null): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || (!open && !up)) return;
    let st: { id: number; x: number; y: number; up: boolean } | null = null;
    const onStart = (e: TouchEvent) => {
      st = null;
      if (e.touches.length !== 1 || !matchMedia('(max-width: 899px)').matches) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
      if ((e.target as HTMLElement).closest?.('input, textarea')) return;
      const t = e.touches[0];
      if (t.clientX < 32) return; // край экрана занят системным «назад»
      const target = e.target as Element;
      // низ экрана занят системным «домой», микрофон — зажатием
      const canUp = !!up && t.clientY < window.innerHeight - 24 && !target.closest('.rh3-mic') && atBottom(target, el);
      st = { id: t.identifier, x: t.clientX, y: t.clientY, up: canUp };
    };
    const onMove = (e: TouchEvent) => {
      const s = st;
      const t = s && Array.from(e.touches).find((x) => x.identifier === s.id);
      if (!s || !t) return;
      const dx = t.clientX - s.x;
      const dy = t.clientY - s.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      if (up && s.up && !e.defaultPrevented && -dy > Math.abs(dx) * 1.2) {
        if (e.cancelable) e.preventDefault();
        if (-dy < 60) return;
        st = null;
        up();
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
    const onEnd = () => {
      st = null;
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [ref, open, up]);
}
