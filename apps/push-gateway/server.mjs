/**
 * Redline push gateway — минимальный Matrix Push Gateway для Web Push.
 * Заменяет Sygnal (заархивирован в 2025).
 *
 * Homeserver → POST /_matrix/push/v1/notify → Web Push (VAPID) → service worker в браузере.
 * Спецификация: https://spec.matrix.org/latest/push-gateway-api/
 *
 * Pusher, который регистрирует клиент:
 *   kind: "http", app_id: APP_ID, pushkey: <p256dh подписки>,
 *   data: { url: <этот шлюз>/_matrix/push/v1/notify, endpoint, auth }
 *
 * Слушает только внутреннюю docker-сеть: наружу не публикуется.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import * as webpush from 'web-push';
import { createFcmSender } from './fcm.mjs';
import { createPhoneApi } from './phone.mjs';
import { createLoginGuard } from './login-guard.mjs';
import { createCallApi } from './call.mjs';
import { createSignalStore } from './call-signals.mjs';
import { createRoles } from './roles.mjs';
import { createRolesApi } from './roles-api.mjs';
import { createContactGuard } from './contact-guard.mjs';

/** Компактный payload (< 4 КБ). Содержимое шифрованных сообщений сервер не знает — их нет.
 *  Вынесен из startGateway, чтобы тесты могли его импортировать.
 *  Третий параметр `signal` — «ожидающий сигнал» звонка, сопоставленный с шифрованным
 *  событием (homeserver присылает m.room.encrypted без content). */
function buildPayloadObject(n, realm, signal) {
  const content = n.content && typeof n.content === 'object' ? n.content : {};
  const encryptedSignal = !!signal && typeof signal === 'object';
  let body = typeof content.body === 'string' ? content.body.slice(0, 300) : undefined;
  // приглашение в звонок: сигнал шифрованной комнаты или свои события в открытой
  const call = encryptedSignal
    ? signal.action === 'invite'
    : (n.type === 'surf.redline.call' && content.action === 'invite')
      || (typeof n.type === 'string' && /^m\.call\./.test(n.type));
  // уведомление от личного ассистента Мари — клиент показывает свой звук/маршрут
  const mari = n.type === 'surf.redline.mari' ? true : undefined;
  // раздел экрана RedHead, который откроет нажатие (water, food, monitor) — только короткое слово
  const section = mari && typeof content.section === 'string' && /^[a-z]{1,20}$/.test(content.section) ? content.section : undefined;
  // список поездок (JSON-строка) для виджета клиента — только от Мари и не длиннее 3000 символов
  const trips = mari && typeof content.trips === 'string' && content.trips.length <= 3000 ? content.trips : undefined;
  const payload = {
    event_id: n.event_id,
    room_id: n.room_id,
    type: encryptedSignal ? 'surf.redline.call' : n.type,
    sender: n.sender,
    sender_display_name: n.sender_display_name,
    room_name: n.room_name,
    msgtype: typeof content.msgtype === 'string' ? content.msgtype : undefined,
    voice: content['org.matrix.msc3245.voice'] !== undefined || undefined,
    call: call || undefined,
  };
  if (encryptedSignal) {
    // type остаётся surf.redline.call и для accept/reject/hangup: Android по нему снимает звонок
    payload.call_id = signal.callId;
    payload.action = signal.action;
    if (signal.video) payload.video = 'true';
    // время жизни приглашения, с: клиент игнорирует просроченные
    payload.lifetime = signal.action === 'invite' ? 45 : 30;
    if (body === undefined && signal.action === 'invite') body = 'Входящий звонок';
  }
  payload.body = body;
  payload.unread = n.counts?.unread;
  payload.prio = n.prio;
  // мир аккаунта (из data pusher'а): по клику открыть нужный сервер
  payload.realm = realm === 'mc' ? 'mc' : undefined;
  payload.mari = mari;
  payload.section = section;
  payload.trips = trips;
  return payload;
}

export { buildPayloadObject };

// node --test apps/push-gateway загружает package.json main как тест: без запуска шлюза
function startGateway() {

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`env ${name} is required`);
  return v;
};

const PORT = Number(process.env.PORT || 8080);
const APP_ID = env('PUSH_APP_ID', 'surf.redline.chat.web');
const APP_ID_ANDROID = process.env.APP_ID_ANDROID || 'surf.redline.chat.android';
const TTL = Number(process.env.PUSH_TTL || 60 * 60 * 24);
const MAX_BODY = 64 * 1024;
const TEST_LIMIT = 5;
const TEST_WINDOW_MS = 60 * 1000;

// PHONE_ONLY=1 — только вход по номеру (локальные тесты без push-ключей)
const PUSH_ENABLED = !!(process.env.VAPID_SUBJECT && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
if (PUSH_ENABLED) {
  webpush.setVapidDetails(env('VAPID_SUBJECT'), env('VAPID_PUBLIC_KEY'), env('VAPID_PRIVATE_KEY'));
} else if (process.env.PHONE_ONLY === '1') {
  console.warn('VAPID env not set: push disabled (PHONE_ONLY=1)');
} else {
  env('VAPID_SUBJECT');
  env('VAPID_PUBLIC_KEY');
  env('VAPID_PRIVATE_KEY');
}

// Только настоящие push-сервисы браузеров — шлюз не должен слать запросы куда попало
const ALLOWED_ENDPOINT_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
  /^push\.api\.chrome\.google\.com$/,
];
const KEY_RE = /^[A-Za-z0-9_-]+$/;
const FCM_TOKEN_RE = /^[A-Za-z0-9_:.-]+$/;

const proxy = process.env.PUSH_PROXY || process.env.HTTPS_PROXY || undefined;

const log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra }));

// Сервисный аккаунт FCM: файл (FCM_SERVICE_ACCOUNT_FILE) или JSON в env.
function loadFcmServiceAccount() {
  const file = process.env.FCM_SERVICE_ACCOUNT_FILE;
  const inline = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!file && !inline) return null;
  try {
    const raw = file ? readFileSync(file, 'utf8') : inline;
    const parsed = JSON.parse(raw);
    if (!parsed?.client_email || !parsed?.private_key || !parsed?.project_id) {
      throw new Error('missing client_email/private_key/project_id');
    }
    return parsed;
  } catch (e) {
    log('warn', 'fcm disabled: bad service account', { err: String(e?.message || e).slice(0, 200) });
    return null;
  }
}

const fcmServiceAccount = loadFcmServiceAccount();
const fcmSender = fcmServiceAccount ? createFcmSender({ serviceAccount: fcmServiceAccount }) : null;

const SERVER_NAME = process.env.SERVER_NAME || 'redline.surf';
const familyHs = (process.env.HOMESERVER_INTERNAL_URL || 'http://continuwuity:8008').replace(/\/+$/, '');

// хранилища подключаем после создания API: роли нужны обоим API, а списки пользователей — ролям
const stores = { family: null, players: null };
const roles = createRoles({
  dbPath: process.env.ROLES_DB || '/data/roles.db',
  serverName: SERVER_NAME,
  playersStore: {
    hasUser: (id) => !!stores.players?.hasUser(id),
    users: () => stores.players?.users() ?? [],
  },
  familyStore: { users: () => stores.family?.users() ?? [] },
  log,
});

const phoneApi = createPhoneApi({
  dbPath: process.env.PHONE_DB || '/data/phones.json',
  homeserverUrl: familyHs,
  log,
  registrationToken: process.env.FAMILY_REGISTRATION_TOKEN || '',
  roles,
  serverName: SERVER_NAME,
});
stores.family = phoneApi.store;

// Игроки на основной homeserver: вход по нику и регистрация, база PLAYERS_DB, префикс /mc/api/phone/
const mcApi = createPhoneApi({
  dbPath: process.env.PLAYERS_DB || '/data/players.json',
  homeserverUrl: familyHs,
  log,
  mode: 'login',
  prefix: '/mc/api/phone/',
  registrationToken: process.env.FAMILY_REGISTRATION_TOKEN || '',
  roles,
  familyStore: phoneApi.store,
  serverName: SERVER_NAME,
});
stores.players = mcApi.store;
roles.migrate();

const rolesApi = createRolesApi({ roles, homeserverUrl: familyHs, log });
const contactGuard = createContactGuard({ homeserverUrl: familyHs, roles, serverName: SERVER_NAME, log });

const loginGuard = createLoginGuard({ homeserverUrl: familyHs, log });

// Звонки: без ключей LiveKit маршрут отвечает 503, но шлюз всё равно стартует.
// Общий стор «ожидающих сигналов»: клиент кладёт сигнал до события, notify() его забирает.
const signalStore = createSignalStore();
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || '';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || '';
const LIVEKIT_URL = process.env.LIVEKIT_URL || '';
const callApi = createCallApi({
  homeserverUrl: familyHs,
  prefix: '/api/call/',
  realm: 'family',
  apiKey: LIVEKIT_API_KEY,
  apiSecret: LIVEKIT_API_SECRET,
  livekitUrl: LIVEKIT_URL,
  log,
  signals: signalStore,
});
function endpointAllowed(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && ALLOWED_ENDPOINT_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

const testHits = new Map();
// старые отметки не нужны: без этого map рос бы вместе с числом IP
function pruneTestHits() {
  const cutoff = Date.now() - TEST_WINDOW_MS;
  for (const [ip, list] of testHits) {
    const fresh = list.filter((t) => t > cutoff);
    if (fresh.length) testHits.set(ip, fresh);
    else testHits.delete(ip);
  }
}
setInterval(pruneTestHits, TEST_WINDOW_MS).unref();

function testRateAllowed(ip) {
  const now = Date.now();
  const list = (testHits.get(ip) ?? []).filter((t) => t > now - TEST_WINDOW_MS);
  if (list.length >= TEST_LIMIT) {
    testHits.set(ip, list);
    return false;
  }
  list.push(now);
  testHits.set(ip, list);
  return true;
}

/** IP из заголовка прокси или с самого соединения. */
function clientIp(req) {
  const header = req.headers?.['x-real-ip'];
  return (typeof header === 'string' && header ? header : req.socket?.remoteAddress) || '';
}

function validTestBody(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  const { endpoint, p256dh, auth } = b;
  return typeof endpoint === 'string' && endpoint.length >= 8 && endpoint.length <= 2048 && endpointAllowed(endpoint)
    && typeof p256dh === 'string' && p256dh.length >= 16 && p256dh.length <= 1024 && KEY_RE.test(p256dh)
    && typeof auth === 'string' && auth.length >= 8 && auth.length <= 512 && KEY_RE.test(auth);
}

function buildPayload(n, realm, signal) {
  return JSON.stringify(buildPayloadObject(n, realm, signal));
}

async function notify(notification) {
  const rejected = [];
  const devices = Array.isArray(notification.devices) ? notification.devices : [];
  // Шифрованная комната: тип m.room.encrypted без content. Забираем заранее положенный сигнал
  // звонка по комнате/отправителю; для остальных типов логика прежняя.
  const signal = notification?.type === 'm.room.encrypted'
    ? signalStore.match(notification.room_id, notification.sender, notification.event_id)
    : undefined;
  const hasFcmDevices = devices.some((d) => d?.app_id === APP_ID_ANDROID);
  if (hasFcmDevices && !fcmSender) {
    // pusher не удаляем: ключ ещё может пригодиться, когда сервисный аккаунт настроят
    log('warn', 'fcm not configured, skipping android devices');
  }

  await Promise.all(
    devices.map(async (d) => {
      if (d.app_id === APP_ID_ANDROID) {
        const token = d.pushkey;
        if (typeof token !== 'string' || token.length < 20 || token.length > 4096 || !FCM_TOKEN_RE.test(token)) {
          log('warn', 'reject device: bad fcm token', { app_id: d.app_id });
          rejected.push(token);
          return;
        }
        if (!fcmSender) return;
        const payload = buildPayloadObject(notification, d.data?.realm, signal);
        const ttlSeconds = signal
          ? (signal.action === 'invite' ? 45 : 30)
          : payload.call ? 60 : TTL;
        try {
          const result = await fcmSender.send(token, payload, { ttlSeconds });
          if (result.ok) return;
          if (result.unregistered) {
            rejected.push(token);
          } else {
            log('error', 'fcm failed', { status: result.status, err: result.err });
          }
        } catch (e) {
          log('error', 'fcm failed', { err: String(e?.message || e).slice(0, 200) });
        }
        return;
      }
      if (d.app_id !== APP_ID) {
        rejected.push(d.pushkey);
        return;
      }
      const endpoint = d.data?.endpoint;
      const auth = d.data?.auth;
      if (!endpoint || !auth || !d.pushkey || !endpointAllowed(endpoint)) {
        log('warn', 'reject device: bad subscription data', { app_id: d.app_id });
        rejected.push(d.pushkey);
        return;
      }
      try {
        // для сигналов звонка — короткий TTL (invite 45 с, прочие 30 с) и высокий приоритет
        const signalTtl = signal ? (signal.action === 'invite' ? 45 : 30) : undefined;
        await webpush.sendNotification({ endpoint, keys: { p256dh: d.pushkey, auth } }, buildPayload(notification, d.data?.realm, signal), {
          TTL: signalTtl ?? TTL,
          urgency: signal || notification.prio !== 'low' ? 'high' : 'normal',
          topic: undefined,
          proxy,
        });
      } catch (e) {
        const status = e?.statusCode;
        // подписка удалена браузером (404/410) или ключи битые — homeserver должен удалить pusher.
        // Сетевые ошибки (нет связи с FCM) подписку не отменяют.
        const badKeys = status === undefined && !e?.code && /p256dh|auth/i.test(String(e?.message));
        if (status === 404 || status === 410 || badKeys) rejected.push(d.pushkey);
        log('error', 'webpush failed', { status, host: new URL(endpoint).hostname, err: String(e?.body || e?.message || e).slice(0, 200) });
      }
    }),
  );
  const rejectedCount = rejected.length;
  log('info', 'notify', { devices: devices.length, sent: devices.length - rejectedCount, rejected: rejectedCount });
  return rejected;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        // дочитываем впустую, чтобы ответить 413, а не оборвать соединение
        if (chunks.length) chunks.length = 0;
        reject(Object.assign(new Error('too large'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('bad json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://gateway');
  if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
  if (await phoneApi(req, res, url)) return;
  if (await mcApi(req, res, url)) return;
  if (await callApi(req, res, url)) return;
  if (await rolesApi(req, res, url)) return;
  if (await contactGuard(req, res, url)) return;
  if (await loginGuard(req, res, url)) return;
  if (url.pathname === '/api/push/test' || url.pathname === '/mc/api/push/test') {
    if (req.method !== 'POST') {
      req.resume();
      return send(res, 405, { errcode: 'M_UNRECOGNIZED' });
    }
    if (!testRateAllowed(clientIp(req))) {
      req.resume();
      return send(res, 429, { errcode: 'M_LIMIT_EXCEEDED', error: 'too many requests' });
    }
    try {
      const body = await readJson(req);
      if (!validTestBody(body)) return send(res, 400, { errcode: 'M_BAD_JSON', error: 'invalid subscription' });
      if (!PUSH_ENABLED) return send(res, 503, { errcode: 'M_UNKNOWN', error: 'push disabled' });
      await webpush.sendNotification(
        { endpoint: body.endpoint, keys: { p256dh: body.p256dh, auth: body.auth } },
        JSON.stringify({ test: true, body: 'Уведомления работают' }),
        { TTL: 60, urgency: 'high', topic: 'push-test', proxy },
      );
      return send(res, 200, { ok: true });
    } catch (e) {
      // адрес и ключи подписки не логируем — только код ошибки
      if (!e.status) log('error', 'push test failed', { status: e.statusCode });
      return send(res, e.status || e.statusCode || 502, { errcode: 'M_UNKNOWN', error: 'push test failed' });
    }
  }
  if (url.pathname !== '/_matrix/push/v1/notify') return send(res, 404, { errcode: 'M_UNRECOGNIZED' });
  if (req.method !== 'POST') return send(res, 405, { errcode: 'M_UNRECOGNIZED' });
  if (!PUSH_ENABLED) return send(res, 503, { errcode: 'M_UNKNOWN', error: 'push disabled' });
  try {
    const body = await readJson(req);
    if (!body?.notification) return send(res, 400, { errcode: 'M_BAD_JSON', error: 'notification missing' });
    const rejected = await notify(body.notification);
    send(res, 200, { rejected });
  } catch (e) {
    send(res, e.status || 500, { errcode: 'M_UNKNOWN', error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => log('info', 'push gateway listening', { port: PORT, app_id: APP_ID, proxy: !!proxy }));

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));

}

if (!process.env.NODE_TEST_CONTEXT) startGateway();
