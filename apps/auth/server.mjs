/**
 * Redline ID — SSO-сервер для Caddy forward_auth (Node 24, ES module, без зависимостей).
 * Переменные окружения:
 * - PORT (по умолчанию 9092), HOST (по умолчанию 127.0.0.1)
 * - STATIC_DIR (по умолчанию ./dist-auth) — страница входа (index.html + assets/)
 * - CHAT_URL (по умолчанию http://127.0.0.1:8090) — чат; API входа ${CHAT_URL}/api/phone/login
 * - SECRET_FILE (обязательно) — файл с hex-секретом для HMAC; читается один раз
 * - ALLOWED_USERS (по умолчанию "admin") — Matrix localparts через запятую
 * - COOKIE_DOMAIN (по умолчанию redline.surf), COOKIE_NAME (по умолчанию rl_id)
 * - SESSION_DAYS (по умолчанию 30)
 * - LOGIN_URL (по умолчанию https://home.redline.surf/auth/)
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 9092);
const HOST = process.env.HOST || '127.0.0.1';
const STATIC_DIR = path.resolve(process.env.STATIC_DIR || './dist-auth');
const CHAT_URL = (process.env.CHAT_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const SECRET_FILE = process.env.SECRET_FILE;
const ALLOWED_USERS = new Set(
  (process.env.ALLOWED_USERS || 'admin')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || 'redline.surf';
const COOKIE_NAME = process.env.COOKIE_NAME || 'rl_id';
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 30);
const LOGIN_URL = process.env.LOGIN_URL || 'https://home.redline.surf/auth/';

// Загрузка секрета (обязательно, >= 32 символов после trim).
async function loadSecret() {
  if (!SECRET_FILE) {
    console.error('SECRET_FILE не задан');
    process.exit(1);
  }
  let secret;
  try {
    secret = (await fs.readFile(SECRET_FILE, 'utf8')).trim();
  } catch (e) {
    console.error(`Не удалось прочитать SECRET_FILE: ${e.message}`);
    process.exit(1);
  }
  if (secret.length < 32) {
    console.error('SECRET_FILE слишком короткий (< 32 символов)');
    process.exit(1);
  }
  return secret;
}

const SECRET = await loadSecret();

// --- Утилиты ---
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text, extra = {}) {
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
    ...extra,
  });
  res.end(text);
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) {
    // Caddy дописывает адрес клиента последним (первые значения может подставить сам клиент)
    return xff.split(',').pop().trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function logAttempt({ ip, result, user }) {
  const line = [new Date().toISOString(), ip, result, user || '-'].join(' ');
  console.log(line);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}
function b64urlDecode(str) {
  return Buffer.from(str, 'base64url');
}

function makeToken(user) {
  const payload = b64urlEncode(JSON.stringify({ u: user, exp: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 }));
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest();
  return `${payload}.${b64urlEncode(sig)}`;
}

function verifyToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const payloadPart = token.slice(0, dot);
  const sigPart = token.slice(dot + 1);
  let expected;
  let actual;
  try {
    expected = crypto.createHmac('sha256', SECRET).update(payloadPart).digest();
    actual = b64urlDecode(sigPart);
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  let data;
  try {
    data = JSON.parse(b64urlDecode(payloadPart).toString('utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data.u !== 'string' || typeof data.exp !== 'number') return null;
  if (data.exp < Math.floor(Date.now() / 1000)) return null;
  if (!ALLOWED_USERS.has(data.u)) return null;
  return data;
}

function cookieHeader(value, maxAge) {
  return `${COOKIE_NAME}=${value}; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

// --- Нормализация логина ---
function normalizePhone(s) {
  let d = String(s).replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  else if (d.length === 10) d = '7' + d;
  const valid = d.length >= 11 && d.length <= 15;
  return { id: d, valid };
}

function normalizeFamilyLogin(s) {
  const v = String(s).trim().toLowerCase();
  const valid = /^[a-z0-9][a-z0-9._=-]{0,31}$/.test(v);
  return { id: v, valid };
}

// --- PBKDF2 proof ---
function makeProof(pin, id) {
  return new Promise((resolve, reject) => {
    const salt = Buffer.from('redline-phone-v1\n' + id, 'utf8');
    crypto.pbkdf2(pin, salt, 200000, 32, 'sha256', (err, key) => {
      if (err) reject(err);
      else resolve(key.toString('hex'));
    });
  });
}

// --- Rate limit по IP (10 неудач / 10 минут -> блок 15 минут) ---
const attempts = new Map(); // ip -> { fails:number[], blockedUntil:number }
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 10;
const BLOCK_MS = 15 * 60 * 1000;

function purgeAttempts() {
  if (attempts.size <= 5000) return;
  const now = Date.now();
  for (const [ip, st] of attempts) {
    const fresh = st.fails.filter((t) => now - t < FAIL_WINDOW_MS);
    if (fresh.length === 0 && (!st.blockedUntil || st.blockedUntil < now)) attempts.delete(ip);
    else { st.fails = fresh; }
  }
}

function isBlocked(ip) {
  const st = attempts.get(ip);
  if (!st) return false;
  if (st.blockedUntil && st.blockedUntil > Date.now()) return true;
  if (st.blockedUntil && st.blockedUntil <= Date.now()) st.blockedUntil = 0;
  return false;
}

function recordFail(ip) {
  const now = Date.now();
  let st = attempts.get(ip);
  if (!st) { st = { fails: [], blockedUntil: 0 }; attempts.set(ip, st); }
  st.fails = st.fails.filter((t) => now - t < FAIL_WINDOW_MS);
  st.fails.push(now);
  if (st.fails.length >= FAIL_LIMIT) {
    st.blockedUntil = now + BLOCK_MS;
  }
  purgeAttempts();
}

function clearFails(ip) {
  attempts.delete(ip);
}

// --- Статика ---
function safeStaticPath(urlPath) {
  let p = urlPath;
  if (p === '/auth' || p === '/auth/' || p === '/auth/index.html') {
    return { file: path.join(STATIC_DIR, 'index.html'), kind: 'index' };
  }
  const prefix = '/auth/assets/';
  if (p.startsWith(prefix)) {
    const rest = p.slice(prefix.length);
    if (!rest || rest.includes('..') || rest.includes('\\') || path.isAbsolute(rest)) return null;
    const file = path.resolve(STATIC_DIR, 'assets', rest);
    const assetsRoot = path.resolve(STATIC_DIR, 'assets');
    if (!file.startsWith(assetsRoot + path.sep) && file !== assetsRoot) return null;
    return { file, kind: 'asset' };
  }
  return null;
}

async function serveStatic(req, res, urlPath) {
  const loc = safeStaticPath(urlPath);
  if (!loc) return false;
  let data;
  try {
    data = await fs.readFile(loc.file);
  } catch {
    return false;
  }
  const ext = path.extname(loc.file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const cache = loc.kind === 'asset' ? 'public, max-age=31536000, immutable' : 'no-store';
  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': type,
    'Cache-Control': cache,
    'Content-Length': data.length,
  });
  res.end(data);
  return true;
}

// --- Обработчики ---
async function handleLogin(req, res) {
  const ip = clientIp(req);
  if (isBlocked(ip)) {
    logAttempt({ ip, result: 'locked' });
    sendJson(res, 429, { error: 'Слишком много попыток, попробуйте через 15 минут' });
    return;
  }

  let raw;
  try {
    raw = await readBody(req, 4096);
  } catch {
    logAttempt({ ip, result: 'error' });
    sendJson(res, 400, { error: 'Некорректный запрос' });
    return;
  }

  let body;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    recordFail(ip);
    logAttempt({ ip, result: 'error' });
    sendJson(res, 400, { error: 'Некорректный запрос' });
    return;
  }

  const pin = typeof body.pin === 'string' ? body.pin : '';
  const loginRaw = typeof body.login === 'string' ? body.login : '';
  if (!/^[0-9]{4,6}$/.test(pin)) {
    recordFail(ip);
    logAttempt({ ip, result: 'denied' });
    sendJson(res, 400, { error: 'PIN — от 4 до 6 цифр' });
    return;
  }

  const phone = normalizePhone(loginRaw);
  const family = normalizeFamilyLogin(loginRaw);
  let id;
  let upstreamBody;
  if (phone.valid) {
    id = phone.id;
    upstreamBody = { phone: id };
  } else if (family.valid) {
    id = family.id;
    upstreamBody = { login: id };
  } else {
    recordFail(ip);
    logAttempt({ ip, result: 'denied' });
    sendJson(res, 400, { error: 'Введите номер телефона или логин' });
    return;
  }

  let proof;
  try {
    proof = await makeProof(pin, id);
  } catch {
    logAttempt({ ip, result: 'error', user: id });
    sendJson(res, 502, { error: 'Сервер чата недоступен' });
    return;
  }
  upstreamBody.proof = proof;

  let upstreamRes;
  try {
    upstreamRes = await fetch(`${CHAT_URL}/api/phone/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // nginx чата берёт адрес клиента из последнего значения X-Forwarded-For
        'X-Forwarded-For': ip,
      },
      body: JSON.stringify(upstreamBody),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    logAttempt({ ip, result: 'error', user: id });
    sendJson(res, 502, { error: 'Сервер чата недоступен' });
    return;
  }

  let upstreamData = null;
  try {
    upstreamData = await upstreamRes.json();
  } catch {
    upstreamData = null;
  }

  if (upstreamRes.status === 401) {
    recordFail(ip);
    logAttempt({ ip, result: 'wrong', user: id });
    sendJson(res, 401, { error: 'Неверный логин или PIN' });
    return;
  }
  if (upstreamRes.status === 429) {
    recordFail(ip);
    const msg = upstreamData && typeof upstreamData.error === 'string'
      ? upstreamData.error
      : 'Слишком много попыток, попробуйте позже';
    logAttempt({ ip, result: 'locked', user: id });
    sendJson(res, 429, { error: msg });
    return;
  }
  if (!upstreamRes.ok) {
    logAttempt({ ip, result: 'error', user: id });
    sendJson(res, 502, { error: 'Сервер чата недоступен' });
    return;
  }

  const user = upstreamData && typeof upstreamData.user === 'string' ? upstreamData.user : '';
  if (!user || !ALLOWED_USERS.has(user)) {
    recordFail(ip);
    logAttempt({ ip, result: 'denied', user: user || id });
    sendJson(res, 403, { error: 'У этого аккаунта нет доступа' });
    return;
  }

  clearFails(ip);
  const token = makeToken(user);
  logAttempt({ ip, result: 'ok', user });
  const bodyOut = JSON.stringify({ ok: true, user });
  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(bodyOut),
    'Set-Cookie': cookieHeader(token, SESSION_DAYS * 86400),
  });
  res.end(bodyOut);
}

function handleVerify(req, res) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  const data = verifyToken(token);
  if (data) {
    res.writeHead(200, {
      ...securityHeaders(),
      'Cache-Control': 'no-store',
      'Remote-User': data.u,
      'Content-Length': 0,
    });
    res.end();
    return;
  }

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'];
  let location = LOGIN_URL;
  if (host) {
    const uri = req.headers['x-forwarded-uri'] || '/';
    const original = `${proto}://${host}${uri}`;
    const sep = LOGIN_URL.includes('?') ? '&' : '?';
    location = `${LOGIN_URL}${sep}rd=${encodeURIComponent(original)}`;
  }
  res.writeHead(302, {
    ...securityHeaders(),
    'Cache-Control': 'no-store',
    'Location': location,
    'Content-Length': 0,
  });
  res.end();
}

function handleLogout(req, res) {
  const body = JSON.stringify({ ok: true });
  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Set-Cookie': cookieHeader('', 0),
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function handleHealth(req, res) {
  sendText(res, 200, 'ok');
}

// --- Роутинг ---
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    if (req.method === 'GET' && p === '/auth/api/health') return handleHealth(req, res);
    if (req.method === 'GET' && p === '/auth/api/verify') return handleVerify(req, res);
    if (req.method === 'POST' && p === '/auth/api/login') return await handleLogin(req, res);
    if (req.method === 'POST' && p === '/auth/api/logout') return handleLogout(req, res);

    if (req.method === 'GET') {
      const served = await serveStatic(req, res, p);
      if (served) return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('internal_error', err && err.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`redline-id listening on http://${HOST}:${PORT}`);
});
