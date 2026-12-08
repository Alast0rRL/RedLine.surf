/**
 * Звуки в Android-приложении (сборка 8+): выбор в настройках передаётся в нативные каналы
 * уведомлений (Sounds.kt). В браузере и в старой оболочке — ничего не делает.
 */
import { nativeApi } from './native';
import { readSound, getSoundName, type SoundKind } from './soundStore';

type NativeKind = 'message' | 'mari' | 'call';

const KIND: Record<SoundKind, NativeKind> = { notify: 'message', mari: 'mari', ringtone: 'call' };

/** Есть ли в оболочке выбор звуков. */
export function nativeSoundsAvailable(): boolean {
  return typeof nativeApi?.setSound === 'function';
}

/** Текущий звук канала в приложении (для RedHead выбор хранится только там). */
export function nativeSoundId(kind: SoundKind): string | null {
  return nativeApi?.soundId?.(KIND[kind]) ?? null;
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** Передать выбор в приложение. id мелодий звонка у Android с префиксом ring-. */
export async function syncNativeSound(kind: SoundKind, id: string): Promise<boolean> {
  const api = nativeApi;
  if (typeof api?.setSound !== 'function') return false;
  const nativeId = kind === 'ringtone' && id !== 'custom' ? `ring-${id}` : id;
  if (id === 'custom') {
    const blob = await readSound(kind);
    if (!blob) return false;
    return api.setSound(KIND[kind], 'custom', await toBase64(blob), getSoundName(kind) || 'sound.mp3');
  }
  return api.setSound(KIND[kind], nativeId, null, null);
}

/**
 * При запуске приложения: звук, выбранный раньше в настройках (до сборки 8), передать в каналы Android.
 * Свой файл не пересылаем повторно — только если в приложении стоит другой звук.
 */
export function syncNativeSoundsOnStart(notifyId: string, ringtoneId: string): void {
  if (!nativeSoundsAvailable()) return;
  const want: [SoundKind, string, string][] = [
    ['notify', notifyId, notifyId],
    ['ringtone', ringtoneId, ringtoneId === 'custom' ? 'custom' : `ring-${ringtoneId}`],
  ];
  for (const [kind, id, nativeId] of want) {
    const current = nativeSoundId(kind);
    // у приложения по умолчанию системная мелодия звонка — её не трогаем, пока в настройках «RedLine» по умолчанию
    if (kind === 'ringtone' && current === 'system' && id === 'redline') continue;
    if (current !== null && current !== nativeId) void syncNativeSound(kind, id).catch(() => {});
  }
}
