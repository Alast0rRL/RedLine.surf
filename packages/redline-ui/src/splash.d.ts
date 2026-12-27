/** Заставка загрузки (splash.js). */
export interface SplashController {
  ready(): void;
  fail(message: string): void;
  setText(text: string): void;
  destroy(): void;
  done: Promise<void>;
}
export declare function showSplash(opts?: { text?: string; parent?: HTMLElement }): SplashController;
