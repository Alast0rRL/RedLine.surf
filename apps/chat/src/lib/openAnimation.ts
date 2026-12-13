import { useSyncExternalStore } from 'react';

/**
 * Временный переключатель анимации открытия чата:
 * bubble — раскрытие из строки списка (текущее поведение, lib/bubbleOpen.ts);
 * rise — экран чата въезжает снизу от позиции нажатой строки.
 */
export type OpenAnimation = 'bubble' | 'rise';

const KEY = 'rl.openAnim';
const listeners = new Set<() => void>();

const isOpenAnimation = (v: unknown): v is OpenAnimation => v === 'bubble' || v === 'rise';

function readSaved(): OpenAnimation | null {
  try {
    const v = localStorage.getItem(KEY);
    return isOpenAnimation(v) ? v : null;
  } catch {
    return null;
  }
}

/** Текущий режим; по умолчанию — прежнее раскрытие из строки. */
export function getOpenAnimation(): OpenAnimation {
  return readSaved() ?? 'bubble';
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useOpenAnimation(): OpenAnimation {
  return useSyncExternalStore(subscribe, getOpenAnimation, () => 'bubble');
}

export function setOpenAnimation(mode: OpenAnimation) {
  try {
    // 'bubble' — значение по умолчанию, ключ не храним
    if (mode === 'bubble') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, mode);
  } catch {
    /* хранилище недоступно — выбор всё равно применён */
  }
  listeners.forEach((l) => l());
}
