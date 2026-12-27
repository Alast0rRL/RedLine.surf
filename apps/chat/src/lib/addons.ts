/**
 * Дополнения нативной оболочки (сборка 18+). В браузере и в старых APK
 * моста нет — всё ниже ничего не делает.
 */
import { useEffect, useState } from 'react';
import { nativeApi, onNative } from './native';

export interface AddonInfo {
  id: string;
  name: string;
  description: string;
  version: number;
}

export interface InstalledAddon {
  id: string;
  name: string;
  version: number;
  valid: boolean;
}

export interface AddonsState {
  store: 'idle' | 'loading' | 'ok' | 'auth' | 'error';
  error: string | null;
  busy: string | null;
  available: AddonInfo[];
  installed: InstalledAddon[];
}

const STORES: AddonsState['store'][] = ['idle', 'loading', 'ok', 'auth', 'error'];

export function addonsSupported(): boolean {
  return !!nativeApi?.addonsState;
}

/** Разобранный addonsState(); null — моста нет или ответ непонятен. */
export function readAddons(): AddonsState | null {
  try {
    if (!nativeApi?.addonsState) return null;
    const raw = JSON.parse(nativeApi.addonsState()) as Partial<AddonsState> | null;
    if (!raw || !STORES.includes(raw.store as AddonsState['store'])) return null;
    const list = <T extends { id: string; name: string }>(value: T[] | undefined): T[] =>
      Array.isArray(value)
        ? value.filter((a) => !!a && typeof a.id === 'string' && typeof a.name === 'string')
        : [];
    return {
      store: raw.store as AddonsState['store'],
      error: typeof raw.error === 'string' ? raw.error : null,
      busy: typeof raw.busy === 'string' ? raw.busy : null,
      available: list(raw.available),
      installed: list(raw.installed),
    };
  } catch {
    return null;
  }
}

/** Состояние дополнений с подпиской на изменения; null — не поддерживается. */
/** enabled=false — не ходить на сервер (не владелец): список всё равно отдаётся только владельцу. */
export function useAddons(enabled = true): AddonsState | null {
  const [state, setState] = useState<AddonsState | null>(readAddons);

  useEffect(() => {
    if (!addonsSupported()) return;
    const off = onNative('addons-changed', () => setState(readAddons()));
    const current = readAddons();
    setState(current);
    if (enabled && (current?.store === 'idle' || current?.store === 'error')) refreshAddons();
    return off;
  }, [enabled]);

  return state;
}

export function installAddon(id: string): void {
  try {
    nativeApi?.addonInstall?.(id);
  } catch {
    /* старая оболочка */
  }
}

export function removeAddon(id: string): void {
  try {
    nativeApi?.addonRemove?.(id);
  } catch {
    /* старая оболочка */
  }
}

export function openAddon(id: string): void {
  try {
    nativeApi?.addonOpen?.(id);
  } catch {
    /* старая оболочка */
  }
}

export function loginAddons(): void {
  try {
    nativeApi?.addonLogin?.();
  } catch {
    /* старая оболочка */
  }
}

export function refreshAddons(): void {
  try {
    nativeApi?.addonsRefresh?.();
  } catch {
    /* старая оболочка */
  }
}
