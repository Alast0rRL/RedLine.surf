import type { IPusher, MatrixClient } from 'matrix-js-sdk';
import { apiBase, getConfig, getRealm, otherRealm, type Realm } from '../config';
import { loadSession } from './session';

/** Должен совпадать с PUSH_APP_ID push-шлюза. */
export const PUSH_APP_ID = 'surf.redline.chat.web';

export type PushState = 'unsupported' | 'not-configured' | 'denied' | 'off' | 'on';

const CHECK_KEY = 'rl.push-check';
const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;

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
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

async function subscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

function pusherOf(pushers: IPusher[], p256dh: string): IPusher | undefined {
  return pushers.find((p) => p.app_id === PUSH_APP_ID && p.pushkey === p256dh);
}

/** Без клиента — только состояние браузера; с клиентом — ещё и pusher этого аккаунта. */
export async function getPushState(client?: MatrixClient): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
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

/** Подписка браузера общая для миров: ключ VAPID сменился — пересоздаём. */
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

/** Включить push: разрешение → подписка браузера → pusher на homeserver. Вызывать из жеста пользователя. */
export async function enablePush(client: MatrixClient): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  const { vapidPublicKey, pushGatewayUrl } = getConfig();
  if (!vapidPublicKey || !pushGatewayUrl) return 'not-configured';

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off';

  const sub = await ensureSubscription(vapidPublicKey);
  await registerPusher(client, sub, pushGatewayUrl, getRealm());
  markChecked();
  return 'on';
}

/** pusher этого аккаунта на его сервере; realm уходит в push, чтобы по клику открыть нужный мир. */
async function registerPusher(client: MatrixClient, sub: PushSubscription, pushGatewayUrl: string, realm: Realm): Promise<void> {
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
    data: { url: pushGatewayUrl, endpoint: json.endpoint, auth, ...(realm === 'mc' ? { realm: 'mc' } : {}) } as never,
    append: false,
  });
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
let checkedClient: { client: MatrixClient; realm: Realm } | null = null;
let visibilityAttached = false;

function attachVisibilityCheck(): void {
  if (visibilityAttached || typeof document === 'undefined') return;
  visibilityAttached = true;
  document.addEventListener('visibilitychange', () => {
    const saved = checkedClient;
    if (document.visibilityState !== 'visible' || !saved || !saved.client.getAccessToken()) return;
    if (Date.now() - readChecked() < CHECK_INTERVAL_MS) return;
    markChecked();
    void ensurePusher(saved.client, saved.realm).catch(() => undefined);
  });
}

/**
 * Уведомления уже включены в браузере — тихо создаёт подписку и регистрирует pusher
 * для этого аккаунта (новый логин, второй мир). Без запроса разрешения.
 */
export async function ensurePusher(client: MatrixClient, realm: Realm): Promise<void> {
  checkedClient = { client, realm };
  attachVisibilityCheck();
  if (!pushSupported() || Notification.permission !== 'granted') return;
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
      await registerPusher(client, sub, pushGatewayUrl, realm);
    }
  } catch (e) {
    console.warn('Не удалось проверить pusher', e);
  }
}

/** Тестовое уведомление: шлюз сам шлёт web push, SW показывает его даже в открытом окне. */
export async function sendTestPush(): Promise<void> {
  if (!pushSupported()) throw new Error('Уведомления не поддерживаются этим браузером');
  const sub = await subscription();
  const json = sub?.toJSON();
  const endpoint = json?.endpoint;
  const p256dh = json?.keys?.p256dh;
  const auth = json?.keys?.auth;
  if (!endpoint || !p256dh || !auth) throw new Error('Нет подписки на уведомления. Включите их заново');
  const res = await fetch(`${apiBase()}/api/push/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint, p256dh, auth }),
  });
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
}

export async function disablePush(client: MatrixClient): Promise<PushState> {
  const sub = await subscription();
  const p256dh = sub?.toJSON().keys?.p256dh;
  if (p256dh) {
    try {
      await client.setPusher({ kind: null, app_id: PUSH_APP_ID, pushkey: p256dh } as never);
    } catch (e) {
      console.warn('pusher removal failed', e);
    }
  }
  // подписка общая с другим миром: пока он открыт, отписываем только этот аккаунт
  if (!loadSession(otherRealm())) await sub?.unsubscribe();
  return getPushState(client);
}
