/**
 * Система движения чата для JS — те же значения, что токены --m-* в styles/motion.css.
 * Свои длительности, кривые и пружины в компонентах не заводим: берём отсюда.
 */
export const DUR = { fast: 150, base: 240, screen: 380 } as const;

export const EASE = {
  out: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
  in: 'cubic-bezier(0.4, 0, 1, 1)',
  inOut: 'cubic-bezier(0.65, 0, 0.35, 1)',
} as const;

/** Одна пружина для всех жестов (пейджер, капля, листы, свайпы): жёсткость и доля критического затухания. */
export const SPRING = { stiffness: 210, dampingRatio: 0.78 } as const;

export const springDamping = (s: { stiffness: number; dampingRatio: number } = SPRING): number =>
  2 * s.dampingRatio * Math.sqrt(s.stiffness);

export const reducedMotion = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Довести элемент из того места, где он виден сейчас (посреди CSS-анимации или за пальцем),
 * до `to`. Одна механика для шторки сообщения, бокового меню и выхода меню — без прыжков:
 * начальная точка снимается с экрана, а не из стилей.
 */
export function glide(
  el: HTMLElement | null,
  to: Keyframe,
  { ms = DUR.base, easing = EASE.out }: { ms?: number; easing?: string } = {},
): Promise<void> {
  if (!el) return Promise.resolve();
  const cs = getComputedStyle(el);
  const css = (k: string) => (k.startsWith('--') ? k : k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
  const from: Keyframe = {};
  for (const k of Object.keys(to)) from[k] = cs.getPropertyValue(css(k)).trim();
  el.getAnimations().forEach((a) => a.cancel());
  el.style.animation = 'none';
  el.style.transition = 'none';
  // и свои свойства (--sheet-fade): Object.assign их в style не пишет
  for (const [k, v] of Object.entries(to)) el.style.setProperty(css(k), String(v));
  if (reducedMotion() || ms <= 0) return Promise.resolve();
  return el.animate([from, to], { duration: ms, easing }).finished.then(
    () => undefined,
    () => undefined,
  );
}

/** Сколько доводить панель на `px` при скорости пальца `v` (px/мс): бросок — быстрее, но не рывком. */
export const glideMs = (px: number, v = 0, max: number = DUR.base) =>
  Math.round(Math.min(max, Math.max(DUR.fast * 0.8, Math.abs(px) / Math.max(Math.abs(v), 0.9))));

/** Уход меню/поповера: короткое исчезание, потом снять с экрана. Повторный вызов ничего не делает. */
export function exitThen(el: HTMLElement | null, done: () => void, to: Keyframe = { opacity: '0', transform: 'scale(0.96)' }): void {
  if (!el || el.dataset.rlExit) {
    if (!el) done();
    return;
  }
  el.dataset.rlExit = '1';
  el.style.pointerEvents = 'none';
  void glide(el, to, { ms: DUR.fast, easing: EASE.in }).then(done);
}
