import type { IPusher, MatrixClient } from 'matrix-js-sdk';
import { getConfig } from '../config';
import { isNativeApp, nativeApi, nativeInfo, onNative, type NativeEvent } from './native';

/** Должен совпадать с PUSH_APP_ID push-шлюза. */
export const PUSH_APP_ID = 'surf.redline.chat.web';
/** app_id нативной Android-оболочки: пуши приходят через FCM. */
export const NATIVE_PUSH_APP_ID = 'surf.redline.chat.android';

export type PushState = 'unsupported' | 'not-configured' | 'denied' | 'off' | 'on';

const CHECK_KEY = 'rl.push-check';
const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const NATIVE_PUSHKEY_KEY = 'redline.native.pushkey';

type NativeEventOf<T extends NativeEvent['type']> = Extract<NativeEvent, { type: T }>;

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function bytesToB64url(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  let s = '';
  new Uint8Array(buf).forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function pushSupported(): boolean {
  if (isNativeApp()) return nativeInfo()?.push === 'fcm';
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

/** Состояние разрешения: в приложении его знает нативная оболочка. */
export function pushPermission(): NotificationPermission {
  if (isNativeApp()) return nativeInfo()?.notifications ? 'granted' : 'default';
  return typeof Notification === 'undefined' ? 'default' : Notification.permission;
}

async function subscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

function pusherOf(pushers: IPusher[], pushkey: string, appId = PUSH_APP_ID): IPusher | undefined {
  return pushers.find((p) => p.app_id === appId && p.pushkey === pushkey);
}

function readNativeKey(): string | null {
  try {
    return localStorage.getItem(NATIVE_PUSHKEY_KEY);
  } catch {
    return null;
  }
}

function rememberNativeKey(token: string): void {
  try {
    localStorage.setItem(NATIVE_PUSHKEY_KEY, token);
  } catch {
    /* хранилище недоступно — проверим при следующем входе */
  }
}

function clearNativeKey(): void {
  try {
    localStorage.removeItem(NATIVE_PUSHKEY_KEY);
  } catch {
    /* ignore */
  }
}

/** Ждёт событие оболочки не дольше timeoutMs; null — не дождались. */
function waitNative<T extends NativeEvent['type']>(type: T, timeoutMs: number): Promise<NativeEventOf<T> | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: NativeEventOf<T> | null) => {
      if (settled) return;
      settled = true;
      off();
      window.clearTimeout(timer);
      resolve(value);
    };
    const off = onNative(type, (event) => finish(event));
    const timer = window.setTimeout(() => finish(null), timeoutMs);
  });
}

/** Без клиента — только состояние браузера; с клиентом — ещё и pusher этого аккаунта. */
export async function getPushState(client?: MatrixClient): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';

  if (isNativeApp()) {
    const info = nativeInfo();
    const { pushGatewayUrl } = getConfig();
    if (!info || info.push !== 'fcm' || !pushGatewayUrl) return 'not-configured';
    if (!info.notifications) return 'off';
    const token = info.pushToken;
    if (!client) return token ? 'on' : 'off';
    if (!token) return 'off';
    try {
      const { pushers } = await client.getPushers();
      return pusherOf(pushers, token, NATIVE_PUSH_APP_ID) ? 'on' : 'off';
    } catch {
      return 'off';
    }
  }

  const { vapidPublicKey, pushGatewayUrl } = getConfig();
  if (!vapidPublicKey || !pushGatewayUrl) return 'not-configured';
  if (Notification.permission === 'denied') return 'denied';
  const sub = await subscription();
  if (!sub || Notification.permission !== 'granted') return 'off';
  if (!client) return 'on';
  const p256dh = sub.toJSON().keys?.p256dh;
  if (!p256dh) return 'off';
  try {
    const { pushers } = await client.getPushers();
    return pusherOf(pushers, p256dh) ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

/** Ключ VAPID сменился — пересоздаём подписку браузера. */
async function ensureSubscription(vapidPublicKey: string): Promise<PushSubscription> {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const key = b64urlToBytes(vapidPublicKey);
  const sameKey = sub?.options.applicationServerKey &&
    bytesToB64url(sub.options.applicationServerKey) === bytesToB64url(key.buffer);
  if (sub && !sameKey) {
    await sub.unsubscribe();
    sub = null;
  }
  return sub ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

export interface PushDescriptor {
  app_id: string;
  pushkey: string;
  data: Record<string, string>;
}

/** Текущий pusher этого устройства (для регистрации в сервисах вроде RedHead). */
export async function getPushDescriptor(): Promise<PushDescriptor | null> {
  if (!pushSupported()) return null;
  const { pushGatewayUrl } = getConfig();
  if (!pushGatewayUrl) return null;
  if (isNativeApp()) {
    const token = nativeInfo()?.pushToken;
    if (!token) return null;
    return { app_id: NATIVE_PUSH_APP_ID, pushkey: token, data: { url: pushGatewayUrl } };
  }
  const sub = await subscription();
  const json = sub?.toJSON();
  const endpoint = json?.endpoint;
  const p256dh = json?.keys?.p256dh;
  const auth = json?.keys?.auth;
  if (!endpoint || !p256dh || !auth) return null;
  return { app_id: PUSH_APP_ID, pushkey: p256dh, data: { url: pushGatewayUrl, endpoint, auth } };
}

/** Включить push: разрешение → подписка браузера → pusher на homeserver. Вызывать из жеста пользователя. */
export async function enablePush(client: MatrixClient): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  if (isNativeApp()) return enableNativePush(client);

  const { vapidPublicKey, pushGatewayUrl } = getConfig();
  if (!vapidPublicKey || !pushGatewayUrl) return 'not-configured';

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off';

  const sub = await ensureSubscription(vapidPublicKey);
  await registerPusher(client, sub, pushGatewayUrl);
  markChecked();
  return 'on';
}

/** pusher этого аккаунта на homeserver. */
async function registerPusher(client: MatrixClient, sub: PushSubscription, pushGatewayUrl: string): Promise<void> {
  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!p256dh || !auth || !json.endpoint) throw new Error('Браузер вернул неполную подписку');

  await client.setPusher({
    kind: 'http',
    app_id: PUSH_APP_ID,
    app_display_name: 'Redline Chat',
    device_display_name: client.getDeviceId() ?? 'web',
    pushkey: p256dh,
    lang: 'ru',
    data: { url: pushGatewayUrl, endpoint: json.endpoint, auth } as never,
    append: false,
  });
}

/** Pusher Android-оболочки: pushkey — FCM-токен, шлюзу нужен только URL. */
async function registerNativePusher(client: MatrixClient, token: string, pushGatewayUrl: string): Promise<void> {
  await client.setPusher({
    kind: 'http',
    app_id: NATIVE_PUSH_APP_ID,
    app_display_name: 'Redline Chat',
    device_display_name: client.getDeviceId() ?? 'web',
    pushkey: token,
    lang: 'ru',
    data: { url: pushGatewayUrl } as never,
    append: false,
  });
}

async function removeNativePusher(client: MatrixClient, token: string): Promise<void> {
  try {
    await client.setPusher({ kind: null, app_id: NATIVE_PUSH_APP_ID, pushkey: token } as never);
  } catch (e) {
    console.warn('pusher removal failed', e);
  }
}

async function enableNativePush(client: MatrixClient): Promise<PushState> {
  nativeClient = client;
  watchNativeToken();
  const { pushGatewayUrl } = getConfig();
  if (!pushGatewayUrl) return 'not-configured';

  const granted = nativeInfo()?.notifications === true;
  const answer = granted ? null : waitNative('notifications', 60_000);
  nativeApi?.requestNotifications();
  if (answer) {
    const event = await answer;
    if (!event) return 'off';
    if (!event.granted) return 'denied';
  }

  let token = nativeInfo()?.pushToken ?? null;
  if (!token) {
    const event = await waitNative('push-token', 15_000);
    token = event?.token ?? nativeInfo()?.pushToken ?? null;
  }
  if (!token) return 'off';

  const old = readNativeKey();
  await registerNativePusher(client, token, pushGatewayUrl);
  rememberNativeKey(token);
  if (old && old !== token) await removeNativePusher(client, old);
  markChecked();
  return 'on';
}

function readChecked(): number {
  try {
    return Number(localStorage.getItem(CHECK_KEY)) || 0;
  } catch {
    return 0;
  }
}

function markChecked(): void {
  try {
    localStorage.setItem(CHECK_KEY, String(Date.now()));
  } catch {
    /* хранилище недоступно — проверим при следующем входе */
  }
}

/** Возврат в приложение: раз в 12 ч перепроверяем pusher, даже если разрешение дали позже. */
let checkedClient: { client: MatrixClient } | null = null;
let visibilityAttached = false;

function attachVisibilityCheck(): void {
  if (visibilityAttached || typeof document === 'undefined') return;
  visibilityAttached = true;
  document.addEventListener('visibilitychange', () => {
    const saved = checkedClient;
    if (document.visibilityState !== 'visible' || !saved || !saved.client.getAccessToken()) return;
    if (Date.now() - readChecked() < CHECK_INTERVAL_MS) return;
    markChecked();
    void ensurePusher(saved.client).catch(() => undefined);
  });
}

/* FCM-токен может смениться в любой момент: старый pusher убираем, новый регистрируем. */
let nativeClient: MatrixClient | null = null;
let nativeTokenWatch: (() => void) | null = null;

function watchNativeToken(): void {
  if (nativeTokenWatch) return;
  nativeTokenWatch = onNative('push-token', ({ token }) => {
    void updateNativeToken(token).catch(() => undefined);
  });
}

async function updateNativeToken(token: string): Promise<void> {
  const client = nativeClient;
  if (!client || token === readNativeKey()) return;
  const { pushGatewayUrl } = getConfig();
  if (!pushGatewayUrl) return;
  const old = readNativeKey();
  await registerNativePusher(client, token, pushGatewayUrl);
  rememberNativeKey(token);
  if (old && old !== token) await removeNativePusher(client, old);
}

async function ensureNativePusher(client: MatrixClient): Promise<void> {
  nativeClient = client;
  watchNativeToken();
  const info = nativeInfo();
  if (!info?.notifications) return;
  const token = info.pushToken;
  if (!token) return;
  const { pushGatewayUrl } = getConfig();
  if (!pushGatewayUrl) return;
  markChecked();
  try {
    const { pushers } = await client.getPushers();
    const pusher = pusherOf(pushers, token, NATIVE_PUSH_APP_ID);
    const data = pusher?.data as { url?: string } | undefined;
    if (!pusher || data?.url !== pushGatewayUrl) {
      await registerNativePusher(client, token, pushGatewayUrl);
    }
    const old = readNativeKey();
    rememberNativeKey(token);
    if (old && old !== token) await removeNativePusher(client, old);
  } catch (e) {
    console.warn('Не удалось проверить pusher', e);
  }
}

/**
 * Уведомления уже включены в браузере — тихо создаёт подписку и регистрирует pusher
 * для этого аккаунта. Без запроса разрешения.
 */
export async function ensurePusher(client: MatrixClient): Promise<void> {
  checkedClient = { client };
  attachVisibilityCheck();
  if (!pushSupported()) return;
  if (isNativeApp()) return ensureNativePusher(client);
  if (Notification.permission !== 'granted') return;
  const { vapidPublicKey, pushGatewayUrl } = getConfig();
  if (!vapidPublicKey || !pushGatewayUrl) return;
  markChecked();
  try {
    const sub = await ensureSubscription(vapidPublicKey);
    const json = sub.toJSON();
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!p256dh || !auth || !json.endpoint) return;
    const { pushers } = await client.getPushers();
    const pusher = pusherOf(pushers, p256dh);
    const data = pusher?.data as unknown as { endpoint?: string; auth?: string } | undefined;
    if (!pusher || data?.endpoint !== json.endpoint || data?.auth !== auth) {
      await registerPusher(client, sub, pushGatewayUrl);
    }
  } catch (e) {
    console.warn('Не удалось проверить pusher', e);
  }
}

/** Тестовое уведомление: шлюз сам шлёт web push, SW показывает его даже в открытом окне. */
export async function sendTestPush(): Promise<void> {
  if (isNativeApp()) throw new Error('Проверочное уведомление недоступно в приложении');
  if (!pushSupported()) throw new Error('Уведомления не поддерживаются этим браузером');
  const sub = await subscription();
  const json = sub?.toJSON();
  const endpoint = json?.endpoint;
  const p256dh = json?.keys?.p256dh;
  const auth = json?.keys?.auth;
  if (!endpoint || !p256dh || !auth) throw new Error('Нет подписки на уведомления. Включите их заново');
  const res = await fetch('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint, p256dh, auth }),
  });
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
}

export async function disablePush(client: MatrixClient): Promise<PushState> {
  if (isNativeApp()) {
    const tokens = new Set<string>();
    const current = nativeInfo()?.pushToken;
    const stored = readNativeKey();
    if (current) tokens.add(current);
    if (stored) tokens.add(stored);
    for (const token of tokens) await removeNativePusher(client, token);
    clearNativeKey();
    return getPushState(client);
  }

  const sub = await subscription();
  const p256dh = sub?.toJSON().keys?.p256dh;
  if (p256dh) {
    try {
      await client.setPusher({ kind: null, app_id: PUSH_APP_ID, pushkey: p256dh } as never);
    } catch (e) {
      console.warn('pusher removal failed', e);
    }
  }
  await sub?.unsubscribe();
  return getPushState(client);
}
