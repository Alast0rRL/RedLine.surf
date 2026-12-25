import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from './server.mjs';

function tmpKeyFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-link-'));
  const file = path.join(dir, 'key.txt');
  fs.writeFileSync(file, 'test-key-123\n', 'utf8');
  return { dir, file };
}

function listen(server, port = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function startFakeAuth() {
  const state = { consumed: new Set(), validCookie: 'sid=ok', allowed: new Set() };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/auth/api/verify') {
      const cookie = req.headers.cookie || '';
      if (cookie.includes(state.validCookie)) {
        res.writeHead(200, { 'Remote-User': 'admin', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/auth/api/stepup/consume') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      const id = body.id;
      const cookie = req.headers.cookie || '';
      // одноразовое потребление: успех один раз на id, повтор/неизвестный -> отказ
      if (!cookie.includes(state.validCookie) || !id || state.consumed.has(id) || !state.allowed.has(id)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      state.consumed.add(id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { server, state };
}

async function postJson(port, pathName, body, headers = {}) {
  const data = JSON.stringify(body);
  return request(port, {
    method: 'POST',
    path: pathName,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
  }, data);
}

async function postText(port, pathName, body, headers = {}) {
  return request(port, {
    method: 'POST',
    path: pathName,
    headers: { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body), ...headers },
  }, body);
}

function request(port, opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...opts }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (raw += c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function get(port, pathName, headers = {}) {
  return request(port, { method: 'GET', path: pathName, headers }, null);
}

// Мини-клиент SSE: парсит event/data и складывает события в очередь
function openSse(port, pathName, headers = {}) {
  const events = [];
  const waiters = [];
  let buffer = '';
  let closed = false;

  function push(evt) {
    if (waiters.length) waiters.shift()(evt);
    else events.push(evt);
  }

  const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathName, headers }, (res) => {
    push({ type: '__status', status: res.statusCode, headers: res.headers });
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buffer += chunk;
      // разбор по двойному переводу строки
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!block.trim()) continue;
        // комментарии : ping
        if (block.split('\n').every((l) => l.startsWith(':'))) {
          push({ type: 'ping' });
          continue;
        }
        let event = 'message';
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        const dataStr = dataLines.join('\n');
        let data = dataStr;
        try { data = JSON.parse(dataStr); } catch {}
        push({ type: event, data });
      }
    });
    res.on('end', () => { closed = true; push({ type: '__end' }); });
  });
  req.on('error', (e) => push({ type: '__error', error: e }));
  req.end();

  async function next(timeoutMs = 2000, predicate = null) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      // поиск в уже накопленных
      if (predicate) {
        const i = events.findIndex(predicate);
        if (i !== -1) return events.splice(i, 1)[0];
      } else if (events.length) {
        return events.shift();
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('timeout waiting for SSE event');
      const evt = await new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          const j = waiters.indexOf(resolve);
          if (j !== -1) waiters.splice(j, 1);
          reject(new Error('timeout waiting for SSE event'));
        }, remaining);
        waiters.push((val) => { clearTimeout(t); resolve(val); });
      });
      if (!predicate) return evt;
      if (predicate(evt)) return evt;
      // не тот — оставим в буфере на будущее? мы уже его забрали из очереди ожидания;
      // но predicate путь ищет в events; сюда попадаем если ждали новый - положим обратно если не подошел
      events.push(evt);
    }
  }

  function close() {
    try { req.destroy(); } catch {}
  }

  return { next, close, get closed() { return closed; }, events };
}

async function setup(t, opts = {}) {
  const { dir, file } = tmpKeyFile();
  const auth = startFakeAuth();
  const authPort = await listen(auth.server, 0, '127.0.0.1');

  const logs = [];
  const app = createApp({
    publicPort: 0,
    kioskPort: 0,
    host: '127.0.0.1',
    authUrl: `http://127.0.0.1:${authPort}`,
    owner: 'admin',
    keyFile: file,
    livekitUrl: 'wss://lk.example.test',
    livekitApiKey: 'devkey',
    livekitApiSecret: 'devsecretdevsecretdevsecret1234',
    prepareTimeout: 5000,
    beatTimeout: 300,
    pingInterval: 5000,
    timeoutTick: 50,
    authTimeout: 1000,
    log: (m) => logs.push(m),
    ...opts,
  });
  const ports = await app.listen();

  t.after(async () => {
    await app.close();
    await closeServer(auth.server);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { app, ports, auth, logs, key: 'test-key-123' };
}

test('нет cookie -> 401 на /api/prepare и /api/state', async (t) => {
  const { ports } = await setup(t);
  const r1 = await postJson(ports.publicPort, '/api/prepare', {}, { 'X-Home': '1' });
  assert.equal(r1.status, 401);
  assert.equal(r1.json.error, 'нужен вход');

  const r2 = await get(ports.publicPort, '/api/state');
  assert.equal(r2.status, 401);
  assert.equal(r2.json.error, 'нужен вход');
});

test('нет X-Home -> 403 на POST /api/prepare', async (t) => {
  const { ports } = await setup(t);
  const r = await postJson(ports.publicPort, '/api/prepare', {}, { Cookie: 'sid=ok' });
  assert.equal(r.status, 403);
});

test('prepare отдаёт session+livekitUrl без token; start без успешного consume -> 403 и kiosk не получает live', async (t) => {
  const { ports, key } = await setup(t);
  const sse = openSse(ports.kioskPort, `/events?key=${encodeURIComponent(key)}`);
  t.after(() => sse.close());

  const status = await sse.next(2000, (e) => e.type === '__status');
  assert.equal(status.status, 200);
  const initial = await sse.next(2000, (e) => e.type === 'state');
  assert.equal(initial.data.state, 'idle');

  const prep = await postJson(ports.publicPort, '/api/prepare', {}, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(prep.status, 200);
  assert.equal(prep.json.livekitUrl, 'wss://lk.example.test');
  assert.ok(typeof prep.json.session === 'string' && prep.json.session.length > 0);
  assert.equal('token' in prep.json, false);
  assert.equal('beat' in prep.json, false);

  const prepEvt = await sse.next(2000, (e) => e.type === 'prepare');
  assert.equal(prepEvt.data.url, 'wss://lk.example.test');
  assert.equal(prepEvt.data.room.startsWith('home-link-'), true);
  assert.equal(typeof prepEvt.data.token, 'string');

  // start с неизвестным stepup
  const badStart = await postJson(ports.publicPort, '/api/start', { session: prep.json.session, stepup: 'nope' }, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(badStart.status, 403);

  // убеждаемся, что live не приходил
  let gotLive = false;
  try {
    await sse.next(400, (e) => e.type === 'live');
    gotLive = true;
  } catch {
    gotLive = false;
  }
  assert.equal(gotLive, false);
});

test('успешный start отдаёт url/token/beat; повторный stepup -> 403 и второго live нет', async (t) => {
  const { ports, key, auth } = await setup(t);
  auth.state.allowed.add('step1');
  const sse = openSse(ports.kioskPort, `/events?key=${encodeURIComponent(key)}`);
  t.after(() => sse.close());
  await sse.next(2000, (e) => e.type === '__status');
  await sse.next(2000, (e) => e.type === 'state');

  const prep = await postJson(ports.publicPort, '/api/prepare', {}, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(prep.status, 200);
  await sse.next(2000, (e) => e.type === 'prepare');

  const start = await postJson(ports.publicPort, '/api/start', { session: prep.json.session, stepup: 'step1' }, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(start.status, 200);
  assert.equal(start.json.url, 'wss://lk.example.test');
  assert.equal(typeof start.json.token, 'string');
  assert.equal(typeof start.json.beat, 'string');
  assert.ok(start.json.token.length > 20);
  assert.ok(start.json.beat.length > 10);

  const liveEvt = await sse.next(2000, (e) => e.type === 'live');
  assert.equal(liveEvt.data.url, 'wss://lk.example.test');
  assert.equal(typeof liveEvt.data.token, 'string');

  // повтор того же stepup на новой сессии
  const prep2 = await postJson(ports.publicPort, '/api/prepare', {}, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(prep2.status, 200);
  // пока идёт связь, экран не получает prepare
  await assert.rejects(sse.next(300, (e) => e.type === 'prepare'));

  const start2 = await postJson(ports.publicPort, '/api/start', { session: prep2.json.session, stepup: 'step1' }, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(start2.status, 403);

  let gotLive2 = false;
  try {
    await sse.next(400, (e) => e.type === 'live');
    gotLive2 = true;
  } catch {
    gotLive2 = false;
  }
  assert.equal(gotLive2, false);
});

test('таймаут beat завершает сессию: kiosk получает idle, /api/state live=false', async (t) => {
  const { ports, key, auth } = await setup(t, { beatTimeout: 200, timeoutTick: 30 });
  auth.state.allowed.add('step-timeout');
  const sse = openSse(ports.kioskPort, `/events?key=${encodeURIComponent(key)}`);
  t.after(() => sse.close());
  await sse.next(2000, (e) => e.type === '__status');
  await sse.next(2000, (e) => e.type === 'state');

  const prep = await postJson(ports.publicPort, '/api/prepare', {}, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(prep.status, 200);
  await sse.next(2000, (e) => e.type === 'prepare');
  const start = await postJson(ports.publicPort, '/api/start', { session: prep.json.session, stepup: 'step-timeout' }, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(start.status, 200);
  await sse.next(2000, (e) => e.type === 'live');

  const idleEvt = await sse.next(2000, (e) => e.type === 'idle');
  assert.deepEqual(idleEvt.data, {});

  const st = await get(ports.publicPort, `/api/state?session=${encodeURIComponent(prep.json.session)}`, { Cookie: 'sid=ok' });
  assert.equal(st.status, 200);
  assert.equal(st.json.live, false);
  assert.equal(st.json.online, true);
});

test('/events неверный ключ -> 403; верный -> немедленный state', async (t) => {
  const { ports, key } = await setup(t);
  const bad = await get(ports.kioskPort, '/events?key=wrong');
  assert.equal(bad.status, 403);

  const sse = openSse(ports.kioskPort, `/events?key=${encodeURIComponent(key)}`);
  t.after(() => sse.close());
  const status = await sse.next(2000, (e) => e.type === '__status');
  assert.equal(status.status, 200);
  const state = await sse.next(2000, (e) => e.type === 'state');
  assert.equal(state.data.state, 'idle');
});

test('path traversal на /ui/ блокируется, валидный /ui/tokens.css -> 200', async (t) => {
  const { ports } = await setup(t);
  const good = await get(ports.publicPort, '/ui/tokens.css', { Cookie: 'sid=ok' });
  assert.equal(good.status, 200);
  assert.match(String(good.headers['content-type']), /text\/css/);
  assert.ok(good.raw.includes('--'));

  const bad1 = await get(ports.publicPort, '/ui/../server.mjs', { Cookie: 'sid=ok' });
  assert.notEqual(bad1.status, 200);

  // кодированный traversal
  const bad2 = await get(ports.publicPort, '/ui/%2e%2e/server.mjs', { Cookie: 'sid=ok' });
  assert.notEqual(bad2.status, 200);
});

test('api/end с text/plain sendBeacon-стилем и верным ключом работает; /report обновляет /api/state home; /state отдаёт фазу', async (t) => {
  const { ports, key, auth } = await setup(t, { beatTimeout: 5000 });
  auth.state.allowed.add('step2');
  const sse = openSse(ports.kioskPort, `/events?key=${encodeURIComponent(key)}`);
  t.after(() => sse.close());
  await sse.next(2000, (e) => e.type === '__status');
  await sse.next(2000, (e) => e.type === 'state');

  // /state без ключа
  const st0 = await get(ports.kioskPort, '/state');
  assert.equal(st0.status, 200);
  assert.equal(st0.json.state, 'idle');

  const prep = await postJson(ports.publicPort, '/api/prepare', {}, { Cookie: 'sid=ok', 'X-Home': '1' });
  await sse.next(2000, (e) => e.type === 'prepare');
  const start = await postJson(ports.publicPort, '/api/start', { session: prep.json.session, stepup: 'step2' }, { Cookie: 'sid=ok', 'X-Home': '1' });
  assert.equal(start.status, 200);
  await sse.next(2000, (e) => e.type === 'live');

  // report
  const rep = await request(ports.kioskPort, {
    method: 'POST',
    path: `/report?key=${encodeURIComponent(key)}`,
    headers: { 'Content-Type': 'application/json' },
  }, JSON.stringify({ cam: true, mic: false, error: null }));
  assert.equal(rep.status, 200);

  const st1 = await get(ports.publicPort, `/api/state?session=${encodeURIComponent(prep.json.session)}`, { Cookie: 'sid=ok' });
  assert.equal(st1.status, 200);
  assert.equal(st1.json.live, true);
  assert.equal(st1.json.home.cam, true);
  assert.equal(st1.json.home.mic, false);

  // end через text/plain (sendBeacon не умеет ставить X-Home)
  const badEnd = await postText(ports.publicPort, '/api/end', JSON.stringify({ session: prep.json.session, key: 'неверный' }), { Cookie: 'sid=ok' });
  assert.equal(badEnd.status, 403);
  const end = await postText(ports.publicPort, '/api/end', JSON.stringify({ session: prep.json.session, key: start.json.beat }), { Cookie: 'sid=ok' });
  assert.equal(end.status, 200);
  const idleEvt = await sse.next(2000, (e) => e.type === 'idle');
  assert.deepEqual(idleEvt.data, {});

  const st2 = await get(ports.kioskPort, '/state');
  assert.equal(st2.status, 200);
  assert.equal(st2.json.state, 'idle');
});

test('без окна дома: prepare 503, пока помощник молчит; после его /state -> 200; открывшееся позже окно сразу получает live', async (t) => {
  const { ports, key, auth } = await setup(t, { beatTimeout: 5000 });
  auth.state.allowed.add('step3');
  const headers = { Cookie: 'sid=ok', 'X-Home': '1' };
  assert.equal((await postJson(ports.publicPort, '/api/prepare', {}, headers)).status, 503);
  await get(ports.kioskPort, '/state');
  const prep = await postJson(ports.publicPort, '/api/prepare', {}, headers);
  assert.equal(prep.status, 200);
  const start = await postJson(ports.publicPort, '/api/start', { session: prep.json.session, stepup: 'step3' }, headers);
  assert.equal(start.status, 200);
  const sse = openSse(ports.kioskPort, `/events?key=${encodeURIComponent(key)}`);
  t.after(() => sse.close());
  const first = await sse.next(2000, (e) => e.type === 'state');
  assert.equal(first.data.state, 'live');
  assert.equal(typeof first.data.token, 'string');
});
