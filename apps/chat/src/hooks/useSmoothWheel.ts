import { useEffect, type RefObject } from 'react';

const DURATION = 1200;
const easing = (t: number) => Math.min(1, 1.001 - Math.pow(2, -10 * t));

function scrollable(node: HTMLElement, dy: number): boolean {
  const overflow = getComputedStyle(node).overflowY;
  if (overflow !== 'auto' && overflow !== 'scroll') return false;
  return dy > 0
    ? node.scrollTop + node.clientHeight < node.scrollHeight - 1
    : node.scrollTop > 1;
}

/** Плавный ход от колеса мыши; тачпад и системные прыжки не трогаем. */
function attach(el: HTMLElement): () => void {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let target = el.scrollTop;
  let lastSet = el.scrollTop;
  let from = lastSet;
  let startedAt = 0;
  let raf = 0;

  const cancel = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
  const tick = (time: number) => {
    if (!startedAt) startedAt = time;
    const t = Math.min(1, (time - startedAt) / DURATION);
    el.scrollTop = from + (target - from) * easing(t);
    lastSet = el.scrollTop;
    if (t >= 1 || Math.abs(target - lastSet) < 0.5) {
      raf = 0;
      target = lastSet;
      return;
    }
    raf = requestAnimationFrame(tick);
  };
  const onWheel = (e: WheelEvent) => {
    if (reduced.matches || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || e.deltaX !== 0) return;
    // мелкие пиксельные дельты — это тачпад, ему нужен родной ход
    if (e.deltaMode === 0 && Math.abs(e.deltaY) < 50) return;
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientHeight : e.deltaY;
    if (!delta) return;
    for (let node = e.target as HTMLElement | null; node && node !== el; node = node.parentElement) {
      if (node.hasAttribute('data-lenis-prevent') || scrollable(node, delta)) return;
    }
    e.preventDefault();
    if (!raf) target = el.scrollTop;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    target = Math.max(0, Math.min(target + delta, max));
    if (!raf) {
      from = el.scrollTop;
      startedAt = 0;
      raf = requestAnimationFrame(tick);
    }
  };
  // внешние прыжки (вниз, подгрузка истории, ползунок) не должны догоняться анимацией
  const onScroll = () => {
    const actual = el.scrollTop;
    if (Math.abs(actual - lastSet) > 2) {
      cancel();
      target = actual;
      lastSet = actual;
    } else if (!raf) {
      target = actual;
    }
  };
  const onMotionChange = () => {
    if (reduced.matches) {
      cancel();
      target = el.scrollTop;
      lastSet = target;
    }
  };

  el.addEventListener('wheel', onWheel, { passive: false });
  el.addEventListener('scroll', onScroll, { passive: true });
  reduced.addEventListener('change', onMotionChange);
  return () => {
    cancel();
    el.removeEventListener('wheel', onWheel);
    el.removeEventListener('scroll', onScroll);
    reduced.removeEventListener('change', onMotionChange);
  };
}

export function useSmoothWheel(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return attach(el);
  }, [ref]);
}

/** Для экранов настроек/инфо: контейнеры монтируются и снимаются вместе с маршрутом. */
export function useSmoothWheelSelector(selector: string): void {
  useEffect(() => {
    const attached = new Map<HTMLElement, () => void>();
    let pending = 0;
    const scan = () => {
      pending = 0;
      document.querySelectorAll<HTMLElement>(selector).forEach((el) => {
        if (!attached.has(el)) attached.set(el, attach(el));
      });
      for (const [el, off] of attached) {
        if (!el.isConnected) {
          off();
          attached.delete(el);
        }
      }
    };
    const schedule = () => {
      if (pending) return;
      pending = requestAnimationFrame(scan);
    };
    scan();
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (pending) cancelAnimationFrame(pending);
      attached.forEach((off) => off());
      attached.clear();
    };
  }, [selector]);
}
