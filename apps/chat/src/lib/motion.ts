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
