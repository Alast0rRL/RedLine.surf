import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { navigate, type Route } from '../hooks/useHashRoute';
import type { PullUp } from '../hooks/useSwipeMenu';
import { glide, glideMs, reducedMotion } from '../lib/motion';

const phone = () => matchMedia('(max-width: 899px)').matches;
const isSheetMove = (a: Route['name'], b: Route['name']) =>
  (a === 'redhead' && b === 'redhead-chat') || (a === 'redhead-chat' && b === 'redhead');

/** Переход «главный экран ⇄ чат» рисуем сами (лист снизу), а не снимками экранов. */
export const sheetRoute = (from: Route, to: Route): boolean => phone() && isSheetMove(from.name, to.name);

/**
 * Чат RedHead — лист снизу (владелец, 01.01.2027): свайп вверх тянет его за пальцем, кнопка и «Назад» двигают сами.
 * Пока лист в пути (moving), на экране оба: главный под чатом.
 */
export function useChatSheet(route: Route): { ref: RefObject<HTMLDivElement | null>; moving: boolean; pull: PullUp } {
  const ref = useRef<HTMLDivElement>(null);
  const open = route.name === 'redhead-chat';
  const [moving, setMoving] = useState(false);
  const [last, setLast] = useState(route.name);
  if (last !== route.name) {
    // прямо в рендере: иначе на кадр пропал бы экран, который ещё должен быть виден
    setLast(route.name);
    setMoving(isSheetMove(last, route.name) && phone() && !reducedMotion() && !document.hidden);
  }
  const dragging = useRef(false);
  const placed = useRef(false); // лист уже где-то на экране — едем оттуда
  const speed = useRef(0);
  const run = useRef(0);

  const settle = useCallback(async (toOpen: boolean) => {
    const el = ref.current;
    const id = ++run.current;
    if (el) {
      const y = new DOMMatrixReadOnly(getComputedStyle(el).transform).m42;
      const rest = toOpen ? y : el.clientHeight - y;
      const v = speed.current;
      speed.current = 0;
      // «translateY(0)» без px: браузер сам сведёт к матрице
      await glide(el, { transform: toOpen ? 'translateY(0px)' : `translateY(${el.clientHeight}px)` }, { ms: glideMs(rest, v, 320) });
    }
    if (id !== run.current) return; // уже едет в другую сторону
    placed.current = false;
    if (el && toOpen) el.removeAttribute('style'); // transform ломает position: fixed внутри чата
    setMoving(false);
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!moving || !el) return;
    if (!placed.current && (open || dragging.current)) el.style.transform = `translateY(${el.clientHeight}px)`;
    placed.current = true;
    if (!dragging.current) void settle(open);
  }, [moving, open, settle]);

  const pull = useMemo<PullUp>(
    () => ({
      start: () => {
        run.current += 1;
        dragging.current = true;
        flushSync(() => setMoving(true));
      },
      move: (px) => {
        const el = ref.current;
        if (!el) return;
        el.getAnimations().forEach((a) => a.cancel());
        el.style.transform = `translateY(${Math.max(0, el.clientHeight - px)}px)`;
      },
      end: (go, v) => {
        dragging.current = false;
        speed.current = v;
        if (go) navigate.redheadChat();
        else void settle(false);
      },
    }),
    [settle],
  );
  return { ref, moving, pull };
}
