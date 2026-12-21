import { useSyncExternalStore } from 'react';

/**
 * «Домашний экран»: список Matrix ID, чьи входящие видеозвонки принимаются
 * автоматически (камера включена). Хранится только на этом устройстве.
 */
const KEY = 'rl.autoAnswer';
const listeners = new Set<() => void>();

const MXID = /^@[^:\s]+:[^\s]+$/;

export function parseAutoAnswer(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const id = part.trim();
    if (!id || !MXID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function getAutoAnswerRaw(): string {
  try {
    return localStorage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}

export function getAutoAnswerList(): string[] {
  return parseAutoAnswer(getAutoAnswerRaw());
}

export function setAutoAnswerRaw(raw: string): void {
  const value = raw.trim();
  try {
    if (value) localStorage.setItem(KEY, value);
    else localStorage.removeItem(KEY);
  } catch {
    /* хранилище недоступно — выбор всё равно применён в памяти через уведомление */
  }
  listeners.forEach((l) => l());
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useAutoAnswerRaw(): string {
  return useSyncExternalStore(subscribe, getAutoAnswerRaw, () => '');
}

export function isAutoAnswerFrom(userId: string | undefined): boolean {
  if (!userId) return false;
  return getAutoAnswerList().includes(userId);
}
