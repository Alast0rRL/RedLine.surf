export interface LineLayout {
  x: number;
  to: number;
  from: number;
  cycle: number;
  phase: number;
}

export declare class RedLines extends HTMLElement {
  lines: number;
  speed: number;
  brightness: number;
  disabled: boolean;
  replay(): void;
}
export declare function defineRedLines(tag?: string): void;
export declare function layoutLines(count: number): LineLayout[];

export declare function openModal(dialog: HTMLDialogElement): void;
export declare function closeModal(dialog: HTMLDialogElement, returnValue?: string): Promise<void>;

export type ToastVariant = 'default' | 'success' | 'error';
export declare function toast(
  message: string,
  options?: { variant?: ToastVariant; duration?: number },
): () => void;

export declare function avatarColor(seed: string): number;
export declare function initials(name: string): string;

export interface ServiceMenuItem {
  id: string;
  label: string;
  hint?: string;
  href?: string;
  onSelect?: () => void;
  current?: boolean;
  /** Логотип сервиса как на его сайте: части текста, accent — красная. */
  logo?: { text: string; accent?: boolean }[];
  /** Пункт отдельно от остальных (линия сверху), например «Выйти». */
  separated?: boolean;
}
export declare function serviceItems(options: {
  current: string;
  roles?: string[];
  overrides?: Record<string, { href?: string; onSelect?: () => void }>;
}): ServiceMenuItem[];
export declare function menuRolesFromCookie(cookie?: string): string[];

export declare function attachServiceMenu(
  anchorElement: HTMLElement,
  /** header — шапка, из нижней линии которой выезжает меню (как на Redline Home). */
  options: { items: ServiceMenuItem[]; header?: HTMLElement },
): () => void;

declare global {
  interface HTMLElementTagNameMap {
    'rl-red-lines': RedLines;
  }
}
export function gooSwitch(track: HTMLElement): { go(index: number): void; measure(): void } | undefined;
