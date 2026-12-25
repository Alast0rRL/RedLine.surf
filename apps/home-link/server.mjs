import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function nowIso() {
  return new Date().toISOString();
}

function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function signJwt({ apiKey, apiSecret, identity, room, ttlSec = 300 }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    iss: apiKey,
    sub: identity,
    nbf: nowSec,
    exp: nowSec + ttlSec,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true },
  };
  const data = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const sig = crypto.createHmac('sha256', apiSecret).update(data).digest();
  return `${data}.${base64url(sig)}`;
}

function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function text(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html': return 'text/html; charset=utf-8';
    case '.js': return 'text/javascript; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    case '.ico': return 'image/x-icon';
    default: return 'application/octet-stream';
  }
}

function safeJoin(baseDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  // нормализуем и запрещаем выход из каталога
  const clean = decoded.replace(/\\/g, '/');
  const target = path.resolve(baseDir, '.' + clean);
  const base = path.resolve(baseDir);
  if (!(target === base || target.startsWith(base + path.sep))) return null;
  return target;
}

function parseUrl(req) {
  const host = req.headers.host || '127.0.0.1';
  return new URL(req.url || '/', `http://${host}`);
}

function normalizeApiPath(pathname) {
  // допускаем с / и без
  if (pathname.startsWith('/')) return pathname;
  return '/' + pathname;
}

function contentTypeIs(req, expected) {
  const raw = req.headers['content-type'] || '';
  const mime = raw.split(';', 1)[0].trim().toLowerCase();
  return mime === expected.toLowerCase();
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createApp(config = {}) {
  const cfg = {
    publicPort: config.publicPort ?? Number(env('PORT_PUBLIC', '8792')),
    kioskPort: config.kioskPort ?? Number(env('PORT_KIOSK', '8793')),
    host: config.host ?? '127.0.0.1',
    authUrl: config.authUrl ?? env('AUTH_URL', 'http://127.0.0.1:9093'),
    owner: config.owner ?? env('OWNER', 'admin'),
    livekitUrl: config.livekitUrl ?? env('LIVEKIT_URL', ''),
    livekitApiKey: config.livekitApiKey ?? env('LIVEKIT_API_KEY', ''),
    livekitApiSecret: config.livekitApiSecret ?? env('LIVEKIT_API_SECRET', ''),
    uiDir: config.uiDir ?? env('UI_DIR', path.resolve(HERE, '../../packages/redline-ui/src')),
    prepareTimeout: config.prepareTimeout ?? 90000,
    beatTimeout: config.beatTimeout ?? 15000,
    pingInterval: config.pingInterval ?? 5000,
    timeoutTick: config.timeoutTick ?? 1000,
    authTimeout: config.authTimeout ?? 5000,
    log: config.log ?? ((msg) => console.log(msg)),
  };

  // ключ из файла (обязателен, если не передан явно)
  let key;
  if (Object.prototype.hasOwnProperty.call(config, 'key')) {
    key = String(config.key ?? '').trim();
  } else {
    const keyFile = config.keyFile ?? env('KEY_FILE', '');
    if (!keyFile) {
      throw new Error('KEY_FILE не задан — запуск без ключа экрана запрещён');
    }
    let raw;
    try {
      raw = fs.readFileSync(keyFile, 'utf8');
    } catch (e) {
      throw new Error(`Не удалось прочитать KEY_FILE (${keyFile}): ${e.message}`);
    }
    key = raw.trim();
  }
  if (!key) throw new Error('Ключ экрана пуст — запуск запрещён');

  if (!cfg.livekitUrl) throw new Error('LIVEKIT_URL не задан');
  if (!cfg.livekitApiKey) throw new Error('LIVEKIT_API_KEY не задан');
  if (!cfg.livekitApiSecret) throw new Error('LIVEKIT_API_SECRET не задан');

  const logEvent = (event, extra = '') => {
    const tail = extra ? ` ${extra}` : '';
    cfg.log(`[${nowIso()}] ${event}${tail}`);
  };

  // состояние
  let prepared = null; // { session, room, beat, expiresAt, callerToken, kioskToken }
  let live = null; // { session, room, beat, lastBeat, callerToken, kioskToken }
  const consumedStepups = new Set();
  const sseClients = new Set(); // res
  let homeReport = { cam: false, mic: false, error: null };
  let tickTimer = null;
  let pingTimer = null;
  let agentSeen = 0; // когда помощник дома последний раз спрашивал /state
  let startedAt = 0; // для замера: сколько проходит от подтверждения до окна и камеры
  const sinceStart = () => (startedAt ? `+${Date.now() - startedAt}ms` : '-');

  function kioskConnected() {
    return sseClients.size > 0;
  }

  // Окна дома вне связи нет: оно запускается помощником после подтверждения.
  // Поэтому дом «на связи», если жив помощник (опрашивает /state) или уже открыто окно.
  function homeReady() {
    return kioskConnected() || Date.now() - agentSeen < 5000;
  }

  function phase() {
    if (live) return 'live';
    if (prepared) return 'prepare';
    return 'idle';
  }

  function makeTokens(room) {
    const callerToken = signJwt({
      apiKey: cfg.livekitApiKey,
      apiSecret: cfg.livekitApiSecret,
      identity: 'owner',
      room,
    });
    const kioskToken = signJwt({
      apiKey: cfg.livekitApiKey,
      apiSecret: cfg.livekitApiSecret,
      identity: 'home',
      room,
    });
    return { callerToken, kioskToken };
  }

  function freshKioskToken() {
    if (live) return signJwt({ apiKey: cfg.livekitApiKey, apiSecret: cfg.livekitApiSecret, identity: 'home', room: live.room });
    if (prepared) return signJwt({ apiKey: cfg.livekitApiKey, apiSecret: cfg.livekitApiSecret, identity: 'home', room: prepared.room });
    return null;
  }

  function sseSend(res, event, data) {
    let chunk = '';
    if (event) chunk += `event: ${event}\n`;
    chunk += `data: ${JSON.stringify(data)}\n\n`;
    try { res.write(chunk); } catch { /* клиент мог отвалиться */ }
  }

  function sseBroadcast(event, data) {
    for (const res of sseClients) sseSend(res, event, data);
  }

  function statePayload() {
    const p = phase();
    if (p === 'idle') return { state: 'idle' };
    const room = live ? live.room : prepared.room;
    return { state: p, url: cfg.livekitUrl, token: freshKioskToken(), room };
  }

  function endSession(reason, sessionId = null) {
    const current = live;
    if (!current) return false;
    if (sessionId && current.session !== sessionId) return false;
    live = null;
    homeReport = { cam: false, mic: false, error: null };
    logEvent('end', `session=${current.session} reason=${reason}`);
    sseBroadcast('idle', {});
    return true;
  }

  function cleanupPrepared() {
    if (prepared && prepared.expiresAt <= Date.now()) {
      prepared = null;
    }
  }

  function startTimers() {
    if (!pingTimer) {
      pingTimer = setInterval(() => {
        for (const res of sseClients) {
          try { res.write('event: ping\ndata: {}\n\n'); } catch { /* ignore */ }
        }
      }, cfg.pingInterval);
      if (pingTimer.unref) pingTimer.unref();
    }
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        // протухший prepared
        if (prepared && prepared.expiresAt <= Date.now()) {
          prepared = null;
          // если нет live — экран должен уйти в idle
          if (!live) sseBroadcast('idle', {});
        }
        // таймаут beat у live
        if (live && (Date.now() - live.lastBeat) > cfg.beatTimeout) {
          endSession('timeout');
        }
      }, cfg.timeoutTick);
      if (tickTimer.unref) tickTimer.unref();
    }
  }

  function stopTimers() {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  async function verifyOwner(req) {
    const cookie = req.headers.cookie || '';
    let resp;
    try {
      resp = await fetchWithTimeout(`${cfg.authUrl}/auth/api/verify`, {
        method: 'GET',
        headers: { Cookie: cookie },
        redirect: 'manual',
      }, cfg.authTimeout);
    } catch {
      return { ok: false, reason: 'auth unavailable' };
    }
    const remoteUser = resp.headers.get('remote-user');
    try { await resp.body?.cancel(); } catch {}
    if (resp.status === 200 && remoteUser === cfg.owner) {
      return { ok: true };
    }
    return { ok: false, reason: 'denied' };
  }

  async function consumeStepup(req, stepupId) {
    const cookie = req.headers.cookie || '';
    let resp;
    try {
      resp = await fetchWithTimeout(`${cfg.authUrl}/auth/api/stepup/consume`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: stepupId }),
        redirect: 'manual',
      }, cfg.authTimeout);
    } catch {
      return false;
    }
    if (resp.status !== 200) return false;
    let data;
    try { data = await resp.json(); } catch { return false; }
    return !!(data && data.ok === true);
  }

  function requireApiAccess(req, res, isBeacon) {
    // sendBeacon не умеет ставить X-Home: его text/plain пускаем только с верным ключом сессии
    if (isBeacon) return true;
    if (req.headers['x-home'] !== '1') {
      json(res, 403, { error: 'нужен X-Home' });
      return false;
    }
    return true;
  }

  function isKioskHostAllowed(req, actualPort) {
    const host = (req.headers.host || '').toLowerCase();
    return host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}`;
  }

  function checkKioskKey(url) {
    const got = url.searchParams.get('key') || '';
    return timingSafeEqualStr(got, key);
  }

  async function handlePublic(req, res) {
    const url = parseUrl(req);
    const pathname = normalizeApiPath(url.pathname);

    // статика
    if (req.method === 'GET' && pathname === '/') {
      return serveFile(res, path.join(HERE, 'index.html'));
    }
    if (req.method === 'GET' && pathname === '/call.js') {
      return serveFile(res, path.join(HERE, 'call.js'));
    }
    if (req.method === 'GET' && pathname === '/call.css') {
      return serveFile(res, path.join(HERE, 'call.css'));
    }
    if (req.method === 'GET' && pathname === '/livekit-client.umd.js') {
      return serveFile(res, path.join(HERE, 'livekit-client.umd.js'));
    }
    if (req.method === 'GET' && pathname.startsWith('/ui/')) {
      const rel = pathname.slice('/ui'.length); // "/tokens.css"
      const target = safeJoin(cfg.uiDir, rel);
      if (!target) return json(res, 404, { error: 'not found' });
      let st;
      try { st = fs.statSync(target); } catch { return json(res, 404, { error: 'not found' }); }
      if (!st.isFile()) return json(res, 404, { error: 'not found' });
      return serveFile(res, target);
    }

    // API
    const isApi = pathname === '/api/prepare' || pathname === '/api/start' || pathname === '/api/beat' || pathname === '/api/end' || pathname === '/api/state';
    if (!isApi) {
      return json(res, 404, { error: 'not found' });
    }

    // auth
    const auth = await verifyOwner(req);
    if (!auth.ok) {
      logEvent('denied', `path=${pathname} reason=${auth.reason}`);
      return json(res, 401, { error: 'нужен вход' });
    }

    if (pathname === '/api/state') {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      cleanupPrepared();
      const sessionId = url.searchParams.get('session') || '';
      const isLive = live ? (sessionId ? live.session === sessionId : true) : false;
      return json(res, 200, { online: homeReady(), live: isLive, home: { ...homeReport } });
    }

    // дальше только POST
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });

    const isJson = contentTypeIs(req, 'application/json');
    const isBeacon = pathname === '/api/end' && contentTypeIs(req, 'text/plain');
    if (!requireApiAccess(req, res, isBeacon)) return;
    if (!isJson && !isBeacon) return json(res, 403, { error: 'bad content-type' });

    // читаем тело
    let raw;
    try { raw = await readBody(req); } catch { return json(res, 400, { error: 'bad body' }); }

    // остальные POST — строго application/json (кроме beacon-end)
    if (pathname !== '/api/end' && !isJson) return json(res, 403, { error: 'bad content-type' });
    let body;
    try { body = raw ? JSON.parse(raw) : {}; } catch { return json(res, 400, { error: 'bad json' }); }

    if (pathname === '/api/end') {
      const sessionId = typeof body.session === 'string' ? body.session : '';
      const beatKey = typeof body.key === 'string' ? body.key : '';
      if (!live || live.session !== sessionId) return json(res, 404, { error: 'no live session' });
      if (!timingSafeEqualStr(beatKey, live.beat)) return json(res, 403, { error: 'bad key' });
      endSession('end');
      return json(res, 200, { ok: true });
    }

    if (pathname === '/api/prepare') {
      if (!homeReady()) {
        logEvent('prepare', 'rejected reason=offline');
        return json(res, 503, { error: 'Домашний экран не на связи' });
      }
      cleanupPrepared();
      const session = randomId(12);
      const room = `home-link-${randomId(8)}`;
      const beat = randomId(16);
      const { callerToken, kioskToken } = makeTokens(room);
      prepared = {
        session,
        room,
        beat,
        callerToken,
        kioskToken,
        expiresAt: Date.now() + cfg.prepareTimeout,
      };
      // новый prepare заменяет старый подготовленный, но не трогает live
      // пока идёт связь, экран не трогаем: новая комната придёт ему в событии live
      if (!live) sseBroadcast('prepare', { url: cfg.livekitUrl, token: kioskToken, room });
      logEvent('prepare', `session=${session} room=${room}`);
      return json(res, 200, { session, livekitUrl: cfg.livekitUrl });
    }

    if (pathname === '/api/start') {
      cleanupPrepared();
      const sessionId = typeof body.session === 'string' ? body.session : '';
      const stepupId = typeof body.stepup === 'string' ? body.stepup : '';
      const target = prepared && prepared.session === sessionId ? prepared : null;
      if (!target) {
        logEvent('denied', `start session=${sessionId} reason=no-prepared`);
        return json(res, 400, { error: 'нет подготовленной сессии' });
      }
      if (!stepupId) {
        logEvent('denied', `start session=${sessionId} reason=no-stepup`);
        return json(res, 403, { error: 'нужен step-up' });
      }
      // одноразовость stepup на нашей стороне (даже если auth permissive)
      if (consumedStepups.has(stepupId)) {
        logEvent('denied', `start session=${sessionId} reason=stepup-reused`);
        return json(res, 403, { error: 'step-up уже использован' });
      }
      const ok = await consumeStepup(req, stepupId);
      if (!ok) {
        logEvent('denied', `start session=${sessionId} reason=stepup-rejected`);
        return json(res, 403, { error: 'step-up не подтверждён' });
      }
      consumedStepups.add(stepupId);

      // завершить другую live-сессию, если есть
      if (live && live.session !== target.session) {
        endSession('replaced');
      }
      prepared = null;
      startedAt = Date.now();
      live = {
        session: target.session,
        room: target.room,
        beat: target.beat,
        callerToken: target.callerToken,
        kioskToken: target.kioskToken,
        lastBeat: Date.now(),
      };
      // свежий токен дому на старт
      const freshHome = signJwt({ apiKey: cfg.livekitApiKey, apiSecret: cfg.livekitApiSecret, identity: 'home', room: live.room });
      live.kioskToken = freshHome;
      sseBroadcast('live', { url: cfg.livekitUrl, token: freshHome, room: live.room });
      logEvent('start', `session=${live.session} room=${live.room}`);
      return json(res, 200, { url: cfg.livekitUrl, token: live.callerToken, beat: live.beat });
    }

    if (pathname === '/api/beat') {
      const sessionId = typeof body.session === 'string' ? body.session : '';
      const beatKey = typeof body.key === 'string' ? body.key : '';
      if (!live || live.session !== sessionId) return json(res, 404, { error: 'no live session' });
      if (!timingSafeEqualStr(beatKey, live.beat)) return json(res, 403, { error: 'bad key' });
      live.lastBeat = Date.now();
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'not found' });
  }

  function serveFile(res, filePath) {
    let data;
    try {
      data = fs.readFileSync(filePath);
    } catch {
      return json(res, 404, { error: 'not found' });
    }
    res.writeHead(200, {
      'Content-Type': getContentType(filePath),
      'Cache-Control': 'no-store',
      'Content-Length': data.length,
    });
    res.end(data);
  }

  async function handleKiosk(req, res) {
    const actualPort = kioskServer.address()?.port ?? cfg.kioskPort;
    if (!isKioskHostAllowed(req, actualPort)) {
      return json(res, 403, { error: 'forbidden host' });
    }
    const url = parseUrl(req);
    const pathname = normalizeApiPath(url.pathname);

    if (req.method === 'GET' && pathname === '/screen') {
      return serveFile(res, path.join(HERE, 'screen.html'));
    }
    if (req.method === 'GET' && pathname === '/screen.js') {
      return serveFile(res, path.join(HERE, 'screen.js'));
    }
    if (req.method === 'GET' && pathname === '/screen.css') {
      return serveFile(res, path.join(HERE, 'screen.css'));
    }
    if (req.method === 'GET' && pathname === '/livekit-client.umd.js') {
      return serveFile(res, path.join(HERE, 'livekit-client.umd.js'));
    }
    if (req.method === 'GET' && pathname === '/state') {
      agentSeen = Date.now();
      return json(res, 200, { state: phase() });
    }

    if (req.method === 'GET' && pathname === '/events') {
      if (!checkKioskKey(url)) return json(res, 403, { error: 'bad key' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      logEvent('window', `connected phase=${phase()} ${sinceStart()}`);
      // немедленный state при (пере)подключении
      sseSend(res, 'state', statePayload());
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/report') {
      if (!checkKioskKey(url)) return json(res, 403, { error: 'bad key' });
      let raw;
      try { raw = await readBody(req); } catch { return json(res, 400, { error: 'bad body' }); }
      let body;
      try { body = raw ? JSON.parse(raw) : {}; } catch { return json(res, 400, { error: 'bad json' }); }
      logEvent('report', `cam=${!!body.cam} mic=${!!body.mic} ${sinceStart()}${body.error ? ' error=' + String(body.error).slice(0, 200) : ''}`);
      homeReport = {
        cam: !!body.cam,
        mic: !!body.mic,
        error: typeof body.error === 'string' ? body.error : (body.error ?? null),
      };
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'not found' });
  }

  const publicServer = http.createServer((req, res) => {
    handlePublic(req, res).catch((e) => {
      logEvent('error', `public ${e?.message || e}`);
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
    });
  });

  const kioskServer = http.createServer((req, res) => {
    Promise.resolve(handleKiosk(req, res)).catch((e) => {
      logEvent('error', `kiosk ${e?.message || e}`);
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
    });
  });

  // Caddy держит простаивающее соединение до 2 минут; Node по умолчанию закрывает через 5 с,
  // и запрос в закрытое соединение получал 502 (связь обрывалась 26.12)
  publicServer.keepAliveTimeout = 150_000;
  publicServer.headersTimeout = 160_000;

  startTimers();

  function listen(server, port, host) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  }

  async function close() {
    stopTimers();
    for (const res of sseClients) {
      try { res.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    await Promise.all([
      new Promise((resolve) => publicServer.close(() => resolve())),
      new Promise((resolve) => kioskServer.close(() => resolve())),
    ]);
  }

  return {
    publicServer,
    kioskServer,
    close,
    // для тестов/отладки
    _state: () => ({ phase: phase(), live, prepared, homeReport, kioskConnected: kioskConnected() }),
    listen: async () => {
      await listen(publicServer, cfg.publicPort, cfg.host);
      await listen(kioskServer, cfg.kioskPort, cfg.host);
      return {
        publicPort: publicServer.address().port,
        kioskPort: kioskServer.address().port,
      };
    },
  };
}

// прямой запуск
const isMain = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const app = createApp();
  app.listen().then(({ publicPort, kioskPort }) => {
    console.log(`[${nowIso()}] home-link public=http://127.0.0.1:${publicPort} kiosk=http://127.0.0.1:${kioskPort}`);
  }).catch((e) => {
    console.error(`[${nowIso()}] ошибка запуска: ${e.message}`);
    process.exit(1);
  });
}
