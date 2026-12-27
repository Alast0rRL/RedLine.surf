import { postToParent } from './embed';
/**
 * Мост к нативной Android-оболочке. В обычном браузере объекта нет —
 * все функции ниже должны оставаться безопасными и ничего не менять.
 */

export interface RedlineNativeInfo {
  platform: 'android';
  version: string;
  build: number;
  push: 'fcm' | 'none';
  pushToken: string | null;
  notifications: boolean;
}

export interface RedlineNativeApi {
  info(): string;
  ready(): void;
  requestNotifications(): void;
  openNotificationSettings(): void;
  setSession(json: string): void;
  clearSession(): void;
  notify(json: string): void;
  clearRoom(roomId: string): void;
  setTheme(color: string, dark: boolean): void;
  callState(phase: string, roomId: string, peer: string, video: boolean): void;
  saveFile(base64: string, name: string, mime: string): boolean;
  share(text: string): void;
  openExternal(url: string): void;
  vibrate(ms: number): void;
  /** Встроенная галерея (сборка 6+): granted | partial | denied. */
  galleryState?(): string;
  /** JSON-массив NativeGalleryItem, новые сверху. */
  galleryList?(offset: number, limit: number): string;
  requestGallery?(): void;
  openAppSettings?(): void;
  /** Звук канала уведомлений (сборка 8+): kind = message | mari | call. */
  setSound?(kind: string, id: string, base64: string | null, name: string | null): boolean;
  soundId?(kind: string): string;
  /** Снять напоминание о воде (сборка 10+). */
  clearWaterReminder?(): void;
  /** Снять напоминание «пора внести еду» (сборка 10+). */
  clearMealReminder?(): void;
  /** Проверить обновление приложения и сразу поставить (сборка 13+). */
  checkUpdate?(): void;
  /** Поездки (JSON-массив Trip) для уведомления и будильника (сборка 18+). */
  setTrips?(json: string): void;
  /** Сохранить PDF билета в приложении, чтобы он открывался без сети (сборка 18+). */
  saveTicket?(tripId: number, base64: string): boolean;
  /** Открыть сохранённый билет; false — копии нет или нечем открыть PDF (сборка 18+). */
  openTicket?(tripId: number): boolean;
  /** Состояние обновления: idle | checking | downloading | installing | confirm | need_permission | latest | done | error (сборка 15+). */
  updateStatus?(): string;
  /** Дополнения (сборка 18+): состояние списка в JSON, см. lib/addons.ts. */
  addonsState?(): string;
  addonsRefresh?(): void;
  addonInstall?(id: string): void;
  addonRemove?(id: string): void;
  addonOpen?(id: string): void;
  addonLogin?(): void;
}

export interface NativeGalleryItem {
  id: number;
  kind: 'image' | 'video';
  mime: string;
  name: string;
  size: number;
  duration: number;
}

export type GalleryAccess = 'granted' | 'partial' | 'denied';

export type NativeEvent =
  | { type: 'open-room'; roomId: string }
  | { type: 'open-route'; route: string }
  | { type: 'reply'; roomId: string; text: string }
  | { type: 'mark-read'; roomId: string }
  | { type: 'call-accept'; roomId: string }
  | { type: 'call-decline'; roomId: string }
  | { type: 'call-hangup'; roomId: string }
  | { type: 'notifications'; granted: boolean }
  | { type: 'push-token'; token: string }
  | { type: 'gallery'; state: GalleryAccess }
  | { type: 'addons-changed' };

type NativeEventOf<T extends NativeEvent['type']> = Extract<NativeEvent, { type: T }>;

declare global {
  interface Window {
    RedlineNative?: RedlineNativeApi;
  }
}

/** Нативная оболочка внедряет объект до загрузки страницы. */
export const nativeApi: RedlineNativeApi | undefined =
  typeof window !== 'undefined' ? window.RedlineNative : undefined;

export function isNativeApp(): boolean {
  return !!nativeApi;
}

/** Разобранный info(); при ошибке — null, чтобы вызывающий код не падал. */
export function nativeInfo(): RedlineNativeInfo | null {
  if (!nativeApi) return null;
  try {
    const raw = JSON.parse(nativeApi.info()) as Partial<RedlineNativeInfo>;
    return {
      platform: 'android',
      version: typeof raw.version === 'string' ? raw.version : '',
      build: typeof raw.build === 'number' ? raw.build : 0,
      push: raw.push === 'fcm' ? 'fcm' : 'none',
      pushToken: typeof raw.pushToken === 'string' ? raw.pushToken : null,
      notifications: raw.notifications === true,
    };
  } catch {
    return null;
  }
}

/** Запустить нативную проверку обновления; false — оболочка старая или это браузер. */
export function nativeCheckUpdate(): boolean {
  try {
    if (!nativeApi?.checkUpdate) return false;
    nativeApi.checkUpdate();
    return true;
  } catch {
    return false;
  }
}

/** Состояние нативного обновления; null — оболочка старая (нет updateStatus) или вызов упал. */
export function nativeUpdateStatus(): string | null {
  try {
    if (!nativeApi?.updateStatus) return null;
    return String(nativeApi.updateStatus());
  } catch {
    return null;
  }
}

/** Подписка на событие оболочки; возвращает отписку. */
export function onNative<T extends NativeEvent['type']>(
  type: T,
  handler: (event: NativeEventOf<T>) => void,
): () => void {
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<NativeEvent>).detail;
    if (detail?.type === type) handler(detail as NativeEventOf<T>);
  };
  window.addEventListener('redline-native', listener);
  return () => window.removeEventListener('redline-native', listener);
}

/** Сохраняет blob через нативную оболочку: data URL → saveFile. */
export async function saveNativeBlob(blob: Blob, name: string): Promise<boolean> {
  const api = nativeApi;
  if (!api) return false;
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Не удалось прочитать файл'));
    reader.readAsDataURL(blob);
  });
  return api.saveFile(dataUrl, name, blob.type || 'application/octet-stream');
}

/** Сохраняет содержимое blob:/http: URL через нативную оболочку. */
export async function saveNativeFromUrl(url: string, name: string): Promise<boolean> {
  const blob = await (await fetch(url)).blob();
  return saveNativeBlob(blob, name);
}

/** Передать поездки нативной части (в iframe без моста — через родителя). */
export function setNativeTrips(json: string): void {
  if (!nativeApi) postToParent({ type: 'rl:native', action: 'set-trips', json });
  try {
    nativeApi?.setTrips?.(json);
  } catch {
    /* старый WebView/браузер */
  }
}

/** Отдать PDF билета нативной части; true — передан (в iframe без моста — родителю). */
export function saveNativeTicket(tripId: number, data: string): boolean {
  if (!nativeApi) {
    postToParent({ type: 'rl:native', action: 'save-ticket', id: tripId, data });
    return true;
  }
  try {
    return nativeApi.saveTicket?.(tripId, data) ?? false;
  } catch {
    return false;
  }
}

/** Снять нативное напоминание о воде (в браузере/старом APK — нет операции). */
export function clearNativeWaterReminder(): void {
  if (!nativeApi) postToParent({ type: 'rl:native', action: 'clear-water' });
  try {
    nativeApi?.clearWaterReminder?.();
  } catch {
    /* старый WebView/браузер */
  }
}

/** Снять нативное напоминание «пора внести еду» (в браузере/старом APK — нет операции). */
export function clearNativeMealReminder(): void {
  if (!nativeApi) postToParent({ type: 'rl:native', action: 'clear-meal' });
  try {
    nativeApi?.clearMealReminder?.();
  } catch {
    /* старый WebView/браузер */
  }
}
