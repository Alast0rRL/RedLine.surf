// node --test apps/push-gateway/call.test.mjs
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createCallApi } from './call.mjs';
import { buildPayloadObject } from './server.mjs';

const TOKENS = {
  tokAlice: '@alice:fam',
  tokBob: '@bob:fam',
  tokCarol: '@carol:fam',
};
const ROOM = '!family:redline.surf';
const OTHER_ROOM = '!other:redline.surf';
const API_KEY = 'lk-api-key';
const SECRET = 'lk-api-secret';
const LIVEKIT_URL = 'wss://lk.redline.surf';
const CALL_ID = 'call-abc';
const PARTY = 'tab-alice';
const BODY = { roomId: ROOM, callId: CALL_ID, party: PARTY };
const STATS_BODY = {
  callId: CALL_ID,
  durationMs: 42000,
  lossPct: 1.6,
  rttAvgMs: 45,
  rttMaxMs: 90,
  jitterMs: 3,
  path: 'relay-udp',
  pathChanges: 2,
  poorSec: 7,
  reconnects: 1,
  video: true,
  endedReason: 'Завершён',
  ua: 'Mozilla/5.0',
};
// party в клиенте — crypto.randomUUID() (36 символов): должен проходить
const UUID_PARTY = '3f2b8c1e-9a4d-4e6b-8f1a-2c3d4e5f6a7b';
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

let hs, gw, offGw, base, offBase, hsUrl, whoamiCalls = 0;
let api;
const statsLogs = [];

async function call(method, route, body, token, target = base, ip) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (ip) headers['x-real-ip'] = ip;
  const r = await fetch(target + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null, headers: r.headers };
}

before(async () => {
  hs = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://gateway');
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (u.pathname === '/_matrix/client/v3/account/whoami') {
      whoamiCalls++;
      return TOKENS[token] ? send(200, { user_id: TOKENS[token] }) : send(401, { errcode: 'M_UNKNOWN_TOKEN' });
    }
    const m = /^\/_matrix\/client\/v3\/rooms\/(.+)\/joined_members$/.exec(u.pathname);
    if (m && req.method === 'GET') {
      const roomId = decodeURIComponent(m[1]);
      if (roomId === OTHER_ROOM) return send(500, { errcode: 'M_UNKNOWN' });
      if (roomId !== ROOM) return send(404, { errcode: 'M_NOT_FOUND' });
      const joined = { '@alice:fam': {}, '@carol:fam': {} };
      return send(200, { joined });
    }
    return send(404, { errcode: 'M_NOT_FOUND' });
  });
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));
  hsUrl = `http://127.0.0.1:${hs.address().port}`;

  const log = (...args) => statsLogs.push(args);
  api = createCallApi({ homeserverUrl: hsUrl, prefix: '/api/call/', realm: 'family', apiKey: API_KEY, apiSecret: SECRET, livekitUrl: LIVEKIT_URL, log });
  const mc = createCallApi({ homeserverUrl: hsUrl, prefix: '/mc/api/call/', realm: 'mc', apiKey: API_KEY, apiSecret: SECRET, livekitUrl: LIVEKIT_URL, log });
  const off = createCallApi({ homeserverUrl: hsUrl, prefix: '/api/call/', realm: 'family', log });
  gw = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway');
    if (await api(req, res, url)) return;
    if (await mc(req, res, url)) return;
    send404(res);
  });
  offGw = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway');
    if (await off(req, res, url)) return;
    send404(res);
  });
  await Promise.all([
    new Promise((r) => gw.listen(0, '127.0.0.1', r)),
    new Promise((r) => offGw.listen(0, '127.0.0.1', r)),
  ]);
  base = `http://127.0.0.1:${gw.address().port}`;
  offBase = `http://127.0.0.1:${offGw.address().port}`;
});

function send404(res) {
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
}

after(async () => {
  await Promise.all([
    new Promise((r) => gw.close(r)),
    new Promise((r) => offGw.close(r)),
    new Promise((r) => hs.close(r)),
  ]);
});

test('токен без входа и с неверным токеном не выдаётся', async () => {
  const noToken = await call('POST', '/api/call/token', BODY);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.json.error, 'Нужен вход');
  const badToken = await call('POST', '/api/call/token', BODY, 'bad');
  assert.equal(badToken.status, 401);
});

test('не участник комнаты получает 403; неизвестная комната тоже закрыта', async () => {
  const outsider = await call('POST', '/api/call/token', BODY, 'tokBob');
  assert.equal(outsider.status, 403);
  assert.equal(outsider.json.error, 'Нет доступа к чату');
  assert.equal((await call('POST', '/api/call/token', { ...BODY, roomId: OTHER_ROOM }, 'tokAlice')).status, 403);
  assert.equal((await call('POST', '/api/call/token', { ...BODY, roomId: 'bad' }, 'tokAlice')).status, 400);
});

test('неверные callId и party отклоняются', async () => {
  const badBodies = [
    { roomId: ROOM, party: PARTY },
    { ...BODY, callId: '' },
    { ...BODY, callId: 'call/abc!' },
    { ...BODY, callId: 'x'.repeat(65) },
    { roomId: ROOM, callId: CALL_ID },
    { ...BODY, party: '' },
    { ...BODY, party: 'tab/1' },
    { ...BODY, party: 'x'.repeat(65) },
  ];
  for (const bad of badBodies) {
    const r = await call('POST', '/api/call/token', bad, 'tokAlice');
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'Неверный запрос');
  }
});

test('без настроек LiveKit маршрут отвечает 503', async () => {
  const r = await call('POST', '/api/call/token', BODY, 'tokAlice', offBase);
  assert.equal(r.status, 503);
  assert.equal(r.json.error, 'Звонки не настроены');
  assert.equal((await call('POST', '/api/call/token', BODY, undefined, offBase)).status, 503);
});

test('выданный JWT подписан секретом и содержит нужные claims', async () => {
  const before = Math.floor(Date.now() / 1000);
  const r = await call('POST', '/api/call/token', BODY, 'tokAlice');
  const afterTs = Math.floor(Date.now() / 1000);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.json.url, LIVEKIT_URL);

  const room = `family-${sha256hex(`${ROOM}\n${CALL_ID}`).slice(0, 32)}`;
  assert.equal(r.json.room, room);

  const parts = r.json.token.split('.');
  assert.equal(parts.length, 3);
  assert.doesNotMatch(r.json.token, /=/);
  const expected = crypto.createHmac('sha256', SECRET).update(`${parts[0]}.${parts[1]}`).digest('base64url').replace(/=+$/, '');
  assert.equal(parts[2], expected);

  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  assert.deepEqual(header, { alg: 'HS256', typ: 'JWT' });
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(payload.iss, API_KEY);
  assert.equal(payload.sub, `@alice:fam|${PARTY}`);
  assert.equal(payload.name, '@alice:fam');
  assert.ok(payload.nbf >= before - 10 && payload.nbf <= afterTs - 10);
  assert.ok(payload.exp >= before + 6 * 3600 && payload.exp <= afterTs + 6 * 3600);
  assert.deepEqual(payload.video, { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });
});

test('комната зависит от callId', async () => {
  const first = await call('POST', '/api/call/token', BODY, 'tokAlice');
  const second = await call('POST', '/api/call/token', { ...BODY, callId: 'call-def' }, 'tokAlice');
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.json.room, `family-${sha256hex(`${ROOM}\ncall-abc`).slice(0, 32)}`);
  assert.equal(second.json.room, `family-${sha256hex(`${ROOM}\ncall-def`).slice(0, 32)}`);
  assert.notEqual(first.json.room, second.json.room);
});

test('не более 30 токенов в минуту на пользователя', async () => {
  const statuses = [];
  for (let i = 0; i < 30; i++) {
    statuses.push((await call('POST', '/api/call/token', BODY, 'tokCarol', base, '198.51.100.9')).status);
  }
  assert.deepEqual(statuses, Array(30).fill(200));
  const over = await call('POST', '/api/call/token', BODY, 'tokCarol', base, '198.51.100.9');
  assert.equal(over.status, 429);
});

test('не более 60 запросов в минуту с одного IP; лимит проверяется до whoami', async () => {
  const ip = '198.51.100.77';
  const statuses = [];
  for (let i = 0; i < 60; i++) {
    statuses.push((await call('POST', '/api/call/token', BODY, 'bad', base, ip)).status);
  }
  assert.deepEqual(statuses, Array(60).fill(401));
  const before = whoamiCalls;
  const over = await call('POST', '/api/call/token', BODY, 'tokAlice', base, ip);
  assert.equal(over.status, 429);
  assert.equal(whoamiCalls, before);
});

test('префикс mc — отдельный мир, чужие пути не перехватываются', async () => {
  const r = await call('POST', '/mc/api/call/token', BODY, 'tokAlice');
  assert.equal(r.status, 200);
  assert.match(r.json.room, /^mc-/);
  assert.equal((await call('GET', '/api/call/token', undefined, 'tokAlice')).status, 405);
  assert.equal((await call('POST', '/api/call/other', BODY, 'tokAlice')).status, 404);

  const api = createCallApi({ homeserverUrl: hsUrl, prefix: '/api/call/', realm: 'family' });
  assert.equal(await api({}, {}, new URL('http://gateway/api/phone/bind')), false);
});

test('party в виде UUID (как шлёт клиент) принимается', async () => {
  const r = await call('POST', '/api/call/token', { ...BODY, party: UUID_PARTY }, 'tokAlice');
  assert.equal(r.status, 200);
});

test('статистика без входа и с неверным токеном отклоняется', async () => {
  assert.equal((await call('POST', '/api/call/stats', STATS_BODY)).status, 401);
  assert.equal((await call('POST', '/api/call/stats', STATS_BODY, 'bad')).status, 401);
});

test('неверный callId статистики отклоняется', async () => {
  for (const callId of ['', 'call/abc!', 'x'.repeat(65)]) {
    const r = await call('POST', '/api/call/stats', { ...STATS_BODY, callId }, 'tokAlice');
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'Неверный запрос');
  }
});

test('валидная статистика принимается и пишется в лог', async () => {
  statsLogs.length = 0;
  const r = await call('POST', '/api/call/stats', STATS_BODY, 'tokAlice');
  assert.equal(r.status, 204);
  const entry = statsLogs.find(([, message]) => message === 'call stats');
  assert.ok(entry);
  assert.equal(entry[0], 'info');
  assert.deepEqual(entry[2], { ...STATS_BODY, user: '@alice:fam', realm: 'family' });
});

// ---------- ожидающие сигналы звонка (шифрованные комнаты) ----------

const SIGNAL_BODY = { roomId: ROOM, callId: CALL_ID, action: 'invite', video: true };

test('сигнал звонка: без входа и с неверным токеном — 401', async () => {
  const noToken = await call('POST', '/api/call/signal', SIGNAL_BODY);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.json.error, 'Нужен вход');
  assert.equal((await call('POST', '/api/call/signal', SIGNAL_BODY, 'bad')).status, 401);
});

test('сигнал звонка: не участник и чужая комната — 403', async () => {
  assert.equal((await call('POST', '/api/call/signal', SIGNAL_BODY, 'tokBob')).status, 403);
  assert.equal((await call('POST', '/api/call/signal', { ...SIGNAL_BODY, roomId: OTHER_ROOM }, 'tokAlice')).status, 403);
});

test('сигнал звонка: неверные поля — 400', async () => {
  const badBodies = [
    { ...SIGNAL_BODY, roomId: 'bad' },
    { ...SIGNAL_BODY, callId: '' },
    { ...SIGNAL_BODY, callId: 'call/abc!' },
    { ...SIGNAL_BODY, action: 'dial' },
    { roomId: ROOM, callId: CALL_ID },
    { ...SIGNAL_BODY, video: 'yes' },
  ];
  for (const bad of badBodies) {
    const r = await call('POST', '/api/call/signal', bad, 'tokAlice');
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'Неверный запрос');
  }
});

test('сигнал звонка: валидный invite сохраняется в ожидающие — 204', async () => {
  const r = await call('POST', '/api/call/signal', { ...SIGNAL_BODY, callId: 'sig-1' }, 'tokAlice');
  assert.equal(r.status, 204);
  const matched = api.signals.match(ROOM, '@alice:fam', 'evt-sig-1');
  assert.ok(matched);
  assert.equal(matched.callId, 'sig-1');
  assert.equal(matched.action, 'invite');
  assert.equal(matched.video, true);
});

test('сигнал звонка не требует настроек LiveKit (нет 503)', async () => {
  const r = await call('POST', '/api/call/signal', { ...SIGNAL_BODY, callId: 'sig-off' }, 'tokAlice', offBase);
  assert.equal(r.status, 204);
});

// ---------- payload шифрованного звонка ----------

test('buildPayloadObject: сигнал invite превращает m.room.encrypted в звонок', () => {
  const p = buildPayloadObject(
    {
      type: 'm.room.encrypted',
      event_id: 'e1',
      room_id: ROOM,
      sender: '@alice:fam',
      counts: { unread: 1 },
    },
    undefined,
    { roomId: ROOM, sender: '@alice:fam', callId: 'c1', action: 'invite', video: true, ts: 0 },
  );
  assert.equal(p.type, 'surf.redline.call');
  assert.equal(p.call, true);
  assert.equal(p.call_id, 'c1');
  assert.equal(p.action, 'invite');
  assert.equal(p.video, 'true');
  assert.equal(p.lifetime, 45);
  assert.equal(p.body, 'Входящий звонок');
});

test('buildPayloadObject: accept/reject/hangup/busy снимают звонок (type есть, call нет)', () => {
  for (const action of ['accept', 'reject', 'hangup', 'busy']) {
    const p = buildPayloadObject(
      { type: 'm.room.encrypted', event_id: 'e', room_id: ROOM, sender: '@alice:fam' },
      undefined,
      { roomId: ROOM, sender: '@alice:fam', callId: 'c2', action, video: false, ts: 0 },
    );
    assert.equal(p.type, 'surf.redline.call');
    assert.equal(p.call, undefined);
    assert.equal(p.action, action);
    assert.equal(p.call_id, 'c2');
    assert.equal(p.video, undefined);
    assert.equal(p.lifetime, 30);
  }
});

test('buildPayloadObject: без сигнала шифрованное событие остаётся сообщением', () => {
  const p = buildPayloadObject(
    { type: 'm.room.encrypted', event_id: 'e', room_id: ROOM, sender: '@alice:fam' },
    undefined,
  );
  assert.equal(p.type, 'm.room.encrypted');
  assert.equal(p.call, undefined);
  assert.equal(p.call_id, undefined);
  assert.equal(p.action, undefined);
  assert.equal(p.lifetime, undefined);
});
