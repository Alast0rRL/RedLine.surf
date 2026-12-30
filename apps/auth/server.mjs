/**
 * Redline ID — SSO-сервер для Caddy forward_auth (Node 24, ES module, без зависимостей).
 * Переменные окружения:
 * - PORT (по умолчанию 9092), HOST (по умолчанию 127.0.0.1)
 * - STATIC_DIR (по умолчанию ./dist-auth) — страница входа (index.html + assets/)
 * - CHAT_URL (по умолчанию http://127.0.0.1:8090) — чат; API входа ${CHAT_URL}/api/phone/login
 * - DATA_DIR (по умолчанию /data) — state.json (сессии/2FA)
 * - ALLOWED_USERS (по умолчанию "admin") — Matrix localparts через запятую; им открыты все сайты
 * - FAMILY_HOSTS (по умолчанию "home.redline.surf") — сайты для людей с ролью «семья» (роль назначается в чате)
 * - COOKIE_DOMAIN (по умолчанию redline.surf), COOKIE_NAME (по умолчанию rl_id)
 * - SESSION_DAYS (по умолчанию 7)
 * - LOGIN_URL (по умолчанию https://home.redline.surf/auth/)
 * - REDHEAD_URL (по умолчанию http://127.0.0.1:8765) — пуш-подтверждение входа
 * - HOOK_TOKEN_FILE (опционально) — bearer для /auth/api/idp/decide и пуша
 * - DEVICE_LOGIN_PORT, DEVICE_LOGIN_USER — вход в один клик с домашнего компьютера (пусто — выключен)
 * - DISABLE_2FA="1" — аварийно выключить 2FA (выдавать сессию сразу после PIN)
 * - WEBAUTHN_RP_ID (по умолчанию home.redline.surf), WEBAUTHN_ORIGIN (по умолчанию https://home.redline.surf)
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { base32Encode, verifyTotp, newBackupCodes, hashCode, createStore } from './lib.mjs';
import { verifyRegistration, verifyAssertion, passkeyPlace } from './passkey.mjs';

const PORT = Number(process.env.PORT || 9092);
const HOST = process.env.HOST || '127.0.0.1';
const STATIC_DIR = path.resolve(process.env.STATIC_DIR || './dist-auth');
const CHAT_URL = (process.env.CHAT_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const DATA_DIR = process.env.DATA_DIR || '/data';
const ALLOWED_USERS = new Set(
  (process.env.ALLOWED_USERS || 'admin')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
const FAMILY_HOSTS = new Set(
  (process.env.FAMILY_HOSTS ?? 'home.redline.surf')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || 'redline.surf';
const COOKIE_NAME = process.env.COOKIE_NAME || 'rl_id';
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 7);
const LOGIN_URL = process.env.LOGIN_URL || 'https://home.redline.surf/auth/';
const REDHEAD_URL = (process.env.REDHEAD_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
const HOOK_TOKEN_FILE = process.env.HOOK_TOKEN_FILE || '';
const DISABLE_2FA = process.env.DISABLE_2FA === '1';
// Вход с самого домашнего компьютера: Caddy кладёт в X-Redline-Local порт, на который пришло соединение
// (header_up перезаписывает присланное клиентом). Этот порт слушает только 127.0.0.1, и nft пускает на него одну учётку.
const DEVICE_LOGIN_PORT = process.env.DEVICE_LOGIN_PORT || '';
const DEVICE_LOGIN_USER = process.env.DEVICE_LOGIN_USER || '';
const WEBAUTHN_RP_ID = process.env.WEBAUTHN_RP_ID || 'home.redline.surf';
const WEBAUTHN_ORIGIN = process.env.WEBAUTHN_ORIGIN || 'https://home.redline.surf';

const PENDING_COOKIE = 'rl_pending';
const PENDING_TTL_MS = 5 * 60 * 1000;
const STEPUP_TTL_MS = 2 * 60 * 1000;

// --- Хранилище сессий/2FA ---
const store = createStore(path.join(DATA_DIR, 'state.json'), { sessionDays: SESSION_DAYS });

// --- Hook token (опционально) ---
let HOOK_TOKEN = null;
if (HOOK_TOKEN_FILE) {
  try {
    const t = fsSync.readFileSync(HOOK_TOKEN_FILE, 'utf8').trim();
    if (t) HOOK_TOKEN = t;
    else console.log('hook_token пустой, пуш отключён');
  } catch (e) {
    console.log(`hook_token недоступен (${e.message}), пуш отключён`);
  }
} else {
  console.log('HOOK_TOKEN_FILE не задан, пуш отключён');
}

if (DISABLE_2FA) console.warn('ВНИМАНИЕ: DISABLE_2FA=1, 2FA отключена');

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

const LITE_DIR = path.resolve(process.env.LITE_DIR || path.join(STATIC_DIR, 'lite'));
const LITE_FILES = new Set(['index.html', 'lite.js', 'lite.css', 'icon.png']);

function isOldIos(ua) {
  const s = String(ua || '');
  const m = s.match(/OS (\d+)[_](\d+)(?:[_](\d+))?/);
  if (!m) return false;
  // iPad/iPhone/iPod iOS < 13.4 (no ?. / ?? / modern CSS features used by React page)
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major < 13) return true;
  if (major === 13 && minor < 4) return true;
  return false;
}

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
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

function sessionCookie(value, maxAge) {
  return `${COOKIE_NAME}=${value}; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function pendingCookie(value, maxAge) {
  return `${PENDING_COOKIE}=${value}; Path=/auth; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function safeEq(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function normalizeIp(ip) {
  return String(ip || '').replace(/^::ffff:/, '');
}

function isLoopback(req) {
  const ip = normalizeIp(req.socket.remoteAddress);
  return ip === '127.0.0.1' || ip === '::1';
}

// --- Pending logins (память) ---
const pending = new Map(); // id -> record
const strongAt = new Map(); // hash сессии -> время подтверждения обычным способом
const passkeyChallenges = new Map(); // hash сессии -> {challenge, expires}
const loginChallenges = new Map(); // id -> {challenge, expires}, вход по ключу без сессии
const LOGIN_CHALLENGE_TTL_MS = 2 * 60 * 1000;
const LOGIN_CHALLENGE_MAX = 200;

function purgePending() {
  const now = Date.now();
  for (const [id, p] of pending) {
    if (p.expires <= now) pending.delete(id);
  }
}

function randInt(min, max) {
  return crypto.randomInt(min, max + 1);
}

function makeChoices(number) {
  const set = new Set([number]);
  while (set.size < 3) set.add(randInt(10, 99));
  const arr = [...set];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function createPending({ user, ip, ua, mode, enrollSecret, sessionHash = null, ttlMs = PENDING_TTL_MS, challenge = null }) {
  purgePending();
  const id = crypto.randomBytes(16).toString('base64url');
  const number = randInt(10, 99);
  const rec = {
    user, ip, ua: String(ua || '').slice(0, 160), mode, sessionHash, challenge,
    number, choices: makeChoices(number),
    status: 'waiting', expires: Date.now() + ttlMs,
    fails: 0, enrollSecret: enrollSecret || null,
  };
  pending.set(id, rec);
  return { id, rec };
}

function getPending(req) {
  purgePending();
  const cookies = parseCookies(req);
  const id = cookies[PENDING_COOKIE];
  if (!id) return null;
  const rec = pending.get(id);
  if (!rec) return null;
  if (rec.expires <= Date.now()) { pending.delete(id); return null; }
  return { id, rec };
}

function getLoginPending(req) {
  const p = getPending(req);
  if (p && p.rec.mode === 'stepup') return null;
  return p;
}

/** Владелец (ALLOWED_USERS) или человек с ролью «семья», запомненной при последнем входе по PIN. */
function mayLogin(user) {
  return ALLOWED_USERS.has(user) || store.getUser(user).family === true;
}

/** Адрес сайта, который спрашивает про куку. Caddy и DvAI пишут X-Forwarded-Host сами; без него — никуда. */
function hostAllowed(user, req) {
  if (ALLOWED_USERS.has(user)) return true;
  const host = String(req.headers['x-forwarded-host'] || '').trim().toLowerCase().replace(/:\d+$/, '');
  return FAMILY_HOSTS.has(host);
}

function requireSession(req, res) {
  const sess = currentSession(req);
  if (!sess || !mayLogin(sess.data.user)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return null;
  }
  return sess;
}

function checkCsrf(req, res) {
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (req.headers['x-home'] !== '1' || ct !== 'application/json') {
    sendJson(res, 403, { error: 'Forbidden' });
    return false;
  }
  return true;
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
function safeStaticPath(urlPath, req) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  // Лёгкая версия для старого Safari (iOS < 13.4): только allowlist из 4 файлов.
  if (decoded === '/auth/lite' || decoded === '/auth/lite/') {
    return { file: path.join(LITE_DIR, 'index.html'), kind: 'lite' };
  }
  if (decoded.startsWith('/auth/lite/')) {
    const name = decoded.slice('/auth/lite/'.length);
    if (!name || name.includes('/') || name.includes('\\') || !LITE_FILES.has(name)) return null;
    return { file: path.join(LITE_DIR, name), kind: 'lite' };
  }
  // /auth -> index.html, /auth/ -> index.html, /auth/index.html -> index.html
  if (decoded === '/auth' || decoded === '/auth/' || decoded === '/auth/index.html') {
    if (req && isOldIos(req.headers['user-agent'])) {
      return { file: path.join(LITE_DIR, 'index.html'), kind: 'lite' };
    }
    return { file: path.join(STATIC_DIR, 'index.html'), kind: 'index' };
  }
  const prefix = '/auth/assets/';
  if (decoded.startsWith(prefix)) {
    const rest = decoded.slice(prefix.length);
    if (!rest || rest.includes('..') || rest.includes('\\') || path.isAbsolute(rest)) return null;
    const file = path.resolve(STATIC_DIR, 'assets', rest);
    const assetsRoot = path.resolve(STATIC_DIR, 'assets');
    if (!file.startsWith(assetsRoot + path.sep) && file !== assetsRoot) return null;
    return { file, kind: 'asset' };
  }
  return null;
}

async function serveStatic(req, res, urlPath) {
  const loc = safeStaticPath(urlPath, req);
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
  if (req.method === 'HEAD') { res.end(); return true; }
  res.end(data);
  return true;
}

function isDeviceRequest(req) {
  return Boolean(DEVICE_LOGIN_PORT) && req.headers['x-redline-local'] === DEVICE_LOGIN_PORT;
}

/** Вход с домашнего компьютера не даёт менять способы входа: иначе из него получится доступ с другого устройства. */
function refuseDevice(sess, res) {
  if (!sess.data.device) return false;
  sendJson(res, 403, { error: 'Для этого войдите с PIN и числом' });
  return true;
}

function currentSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  const data = store.getSession(token);
  if (!data) return null;
  // сессия домашнего компьютера вне его не действует, даже если куку скопировали
  if (data.device && !(isDeviceRequest(req) && !store.getUser(data.user).deviceOff)) return null;
  return { token, data };
}

function issueSession(res, user, meta) {
  const token = store.createSession(user, meta);
  return sessionCookie(token, SESSION_DAYS * 86400);
}

async function readJson(req, limit = 4096) {
  let raw;
  try {
    raw = await readBody(req, limit);
  } catch {
    return { error: 'BAD_BODY' };
  }
  try {
    return { body: JSON.parse(raw || '{}') };
  } catch {
    return { error: 'BAD_JSON' };
  }
}

// --- Пуш-подтверждение через redhead (fire-and-forget) ---
function pushConfirm(rec, id) {
  if (!HOOK_TOKEN) return;
  const url = `${REDHEAD_URL}/api/v1/idp/confirm`;
  const body = JSON.stringify({ id, user: rec.user, ip: rec.ip, ua: rec.ua, choices: rec.choices });
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'Authorization': `Bearer ${HOOK_TOKEN}`,
    },
    body,
    signal: AbortSignal.timeout(5000),
  }).catch((e) => {
    console.error('push_confirm_error', e && e.message);
  });
}

// --- Обработчики ---
async function handleLogin(req, res) {
  const ip = clientIp(req);
  if (isBlocked(ip)) {
    logAttempt({ ip, result: 'locked' });
    sendJson(res, 429, { error: 'Слишком много попыток, попробуйте через 15 минут' });
    return;
  }

  const parsed = await readJson(req, 4096);
  if (parsed.error) {
    recordFail(ip);
    logAttempt({ ip, result: 'error' });
    sendJson(res, 400, { error: 'Некорректный запрос' });
    return;
  }
  const body = parsed.body;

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
  const owner = ALLOWED_USERS.has(user);
  const isFamily = !owner && Array.isArray(upstreamData?.roles) && upstreamData.roles.includes('family');
  // Роль могли выдать или забрать — запоминаем то, что сказал чат сейчас
  if (user && !owner) store.setFamily(user, isFamily);
  if (!user || (!owner && !isFamily)) {
    recordFail(ip);
    logAttempt({ ip, result: 'denied', user: user || id });
    sendJson(res, 403, { error: 'У этого аккаунта нет доступа' });
    return;
  }

  clearFails(ip);

  // Аварийный режим: сразу выдаём сессию
  if (DISABLE_2FA) {
    const setCookie = issueSession(res, user, { ip, ua: req.headers['user-agent'] || '', mfaAt: Date.now() });
    logAttempt({ ip, result: 'ok', user });
    sendJson(res, 200, { ok: true, user }, { 'Set-Cookie': setCookie });
    return;
  }

  const userRec = store.getUser(user);
  if (userRec.totp && userRec.totp.secret) {
    const { id: pendingId, rec } = createPending({
      user, ip, ua: req.headers['user-agent'] || '', mode: 'mfa',
    });
    pushConfirm(rec, pendingId);
    logAttempt({ ip, result: 'mfa', user });
    sendJson(res, 200, { step: 'mfa', number: rec.number, push: Boolean(HOOK_TOKEN), totp: true }, {
      'Set-Cookie': pendingCookie(pendingId, 300),
    });
    return;
  }

  // Нет TOTP: подтверждение телефоном (основной фактор), если пуш доступен
  if (HOOK_TOKEN) {
    const { id: pendingId, rec } = createPending({
      user, ip, ua: req.headers['user-agent'] || '', mode: 'mfa',
    });
    pushConfirm(rec, pendingId);
    logAttempt({ ip, result: 'mfa_push', user });
    sendJson(res, 200, { step: 'mfa', number: rec.number, push: true, totp: false }, {
      'Set-Cookie': pendingCookie(pendingId, 300),
    });
    return;
  }

  // Пуша нет и TOTP нет — первичная настройка TOTP
  const enrollSecret = base32Encode(crypto.randomBytes(20));
  const { id: pendingId } = createPending({
    user, ip, ua: req.headers['user-agent'] || '', mode: 'enroll', enrollSecret,
  });
  logAttempt({ ip, result: 'enroll', user });
  const otpauth = `otpauth://totp/Redline%20ID:${encodeURIComponent(user)}?secret=${enrollSecret}&issuer=Redline%20ID&algorithm=SHA1&digits=6&period=30`;
  sendJson(res, 200, { step: 'enroll', secret: enrollSecret, otpauth }, {
    'Set-Cookie': pendingCookie(pendingId, 300),
  });
}

function clearPendingCookieHeader() {
  return pendingCookie('', 0);
}

function failMfa(pendingEntry, ip, res, msg = 'Неверный код') {
  recordFail(ip);
  pendingEntry.rec.fails += 1;
  if (pendingEntry.rec.fails >= 5) {
    pending.delete(pendingEntry.id);
    sendJson(res, 401, { error: msg }, { 'Set-Cookie': clearPendingCookieHeader() });
    return;
  }
  sendJson(res, 401, { error: msg });
}

async function handleMfaTotp(req, res) {
  const p = getLoginPending(req);
  if (!p) {
    sendJson(res, 410, { error: 'Сессия входа истекла, войдите снова' }, { 'Set-Cookie': clearPendingCookieHeader() });
    return;
  }
  const parsed = await readJson(req, 1024);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const code = parsed.body.code;
  const ip = clientIp(req);

  if (p.rec.mode === 'mfa') {
    const userRec = store.getUser(p.rec.user);
    const secret = userRec.totp && userRec.totp.secret;
    if (!secret) {
      // TOTP не подключён — подтверждение только телефоном, pending оставляем
      sendJson(res, 400, { error: 'Приложение-аутентификатор не подключено — подтвердите вход на телефоне' });
      return;
    }
    const step = verifyTotp(secret, code, Date.now(), userRec.lastStep || 0);
    if (step === null) { failMfa(p, ip, res); return; }
    store.setLastStep(p.rec.user, step);
    const sessionCookieHeader = issueSession(res, p.rec.user, { ip, ua: p.rec.ua, mfaAt: Date.now() });
    pending.delete(p.id);
    clearFails(ip);
    logAttempt({ ip, result: 'mfa_ok', user: p.rec.user });
    sendJson(res, 200, { ok: true, user: p.rec.user }, {
      'Set-Cookie': [sessionCookieHeader, clearPendingCookieHeader()],
    });
    return;
  }

  if (p.rec.mode === 'enroll') {
    const enrollSecret = p.rec.enrollSecret;
    if (!enrollSecret) {
      pending.delete(p.id);
      sendJson(res, 410, { error: 'Сессия входа истекла, войдите снова' }, { 'Set-Cookie': clearPendingCookieHeader() });
      return;
    }
    // при enroll lastStep = -1 (не было кодов ещё)
    const step = verifyTotp(enrollSecret, code, Date.now(), -1);
    if (step === null) { failMfa(p, ip, res); return; }
    store.setTotp(p.rec.user, { secret: enrollSecret, enabledAt: Date.now() });
    store.setLastStep(p.rec.user, step);
    const codes = newBackupCodes();
    store.setBackupHashes(p.rec.user, codes.map(hashCode));
    const sessionCookieHeader = issueSession(res, p.rec.user, { ip, ua: p.rec.ua, mfaAt: Date.now() });
    pending.delete(p.id);
    clearFails(ip);
    logAttempt({ ip, result: 'enroll_ok', user: p.rec.user });
    sendJson(res, 200, { ok: true, user: p.rec.user, backupCodes: codes }, {
      'Set-Cookie': [sessionCookieHeader, clearPendingCookieHeader()],
    });
    return;
  }

  // stepup не трогаем: чужая запись, сессию не выдаём
  if (p.rec.mode === 'stepup') {
    sendJson(res, 410, { error: 'Сессия входа истекла, войдите снова' });
    return;
  }
  pending.delete(p.id);
  sendJson(res, 410, { error: 'Сессия входа истекла, войдите снова' }, { 'Set-Cookie': clearPendingCookieHeader() });
}

async function handleMfaBackup(req, res) {
  const p = getLoginPending(req);
  if (!p) {
    sendJson(res, 410, { error: 'Сессия входа истекла, войдите снова' }, { 'Set-Cookie': clearPendingCookieHeader() });
    return;
  }
  if (p.rec.mode !== 'mfa') {
    sendJson(res, 400, { error: 'Резервный код нельзя использовать при настройке' });
    return;
  }
  const parsed = await readJson(req, 1024);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const code = parsed.body.code;
  const ip = clientIp(req);
  const ok = store.consumeBackup(p.rec.user, code);
  if (!ok) { failMfa(p, ip, res, 'Неверный резервный код'); return; }
  const sessionCookieHeader = issueSession(res, p.rec.user, { ip, ua: p.rec.ua, mfaAt: Date.now() });
  pending.delete(p.id);
  clearFails(ip);
  logAttempt({ ip, result: 'backup_ok', user: p.rec.user });
  sendJson(res, 200, { ok: true, user: p.rec.user }, {
    'Set-Cookie': [sessionCookieHeader, clearPendingCookieHeader()],
  });
}

function handleMfaStatus(req, res) {
  const p = getLoginPending(req);
  if (!p) {
    sendJson(res, 410, { status: 'expired' }, { 'Set-Cookie': clearPendingCookieHeader() });
    return;
  }
  if (p.rec.status === 'waiting') {
    sendJson(res, 200, { status: 'waiting' });
    return;
  }
  if (p.rec.status === 'denied') {
    pending.delete(p.id);
    sendJson(res, 200, { status: 'denied' }, { 'Set-Cookie': clearPendingCookieHeader() });
    return;
  }
  if (p.rec.status === 'approved') {
    const ip = clientIp(req);
    const sessionCookieHeader = issueSession(res, p.rec.user, { ip, ua: p.rec.ua, mfaAt: Date.now() });
    const user = p.rec.user;
    pending.delete(p.id);
    clearFails(ip);
    logAttempt({ ip, result: 'push_ok', user });
    sendJson(res, 200, { status: 'approved', user }, {
      'Set-Cookie': [sessionCookieHeader, clearPendingCookieHeader()],
    });
    return;
  }
  sendJson(res, 200, { status: 'waiting' });
}

async function handleIdpDecide(req, res) {
  if (!HOOK_TOKEN) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  if (req.headers['x-forwarded-for']) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  if (!isLoopback(req)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  const auth = req.headers['authorization'] || '';
  const expected = `Bearer ${HOOK_TOKEN}`;
  if (!safeEq(auth, expected)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const parsed = await readJson(req, 1024);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const { id, answer } = parsed.body || {};
  if (typeof id !== 'string' || !id) {
    sendJson(res, 400, { error: 'Некорректный запрос' });
    return;
  }
  purgePending();
  const rec = pending.get(id);
  if (!rec || (rec.mode !== 'mfa' && rec.mode !== 'stepup') || rec.status !== 'waiting' || rec.expires <= Date.now()) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  if (answer === 'no') {
    rec.status = 'denied';
    console.log(`idp_decide denied user=${rec.user} id=${id}`);
    sendJson(res, 200, { ok: true, status: 'denied' });
    return;
  }

  const num = typeof answer === 'number' ? answer : Number(answer);
  if (Number.isInteger(num) && num === rec.number) {
    rec.status = 'approved';
    if (rec.mode === 'stepup') {
      rec.method = 'push';
      strongAt.set(rec.sessionHash, Date.now());
    }
    console.log(`idp_decide approved user=${rec.user} id=${id}`);
    sendJson(res, 200, { ok: true, status: 'approved' });
    return;
  }

  rec.status = 'denied';
  console.log(`idp_decide denied(wrong number) user=${rec.user} id=${id}`);
  sendJson(res, 200, { ok: true, status: 'denied' });
}

function handleVerify(req, res) {
  const sess = currentSession(req);
  const unauth = (reauth = false) => {
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers['x-forwarded-host'];
    let location = LOGIN_URL;
    if (host) {
      const uri = req.headers['x-forwarded-uri'] || '/';
      const original = `${proto}://${host}${uri}`;
      const sep = LOGIN_URL.includes('?') ? '&' : '?';
      location = `${LOGIN_URL}${sep}rd=${encodeURIComponent(original)}${reauth ? '&reauth=1' : ''}`;
    }
    res.writeHead(302, {
      ...securityHeaders(),
      'Cache-Control': 'no-store',
      'Location': location,
      'Content-Length': 0,
    });
    res.end();
  };

  if (!sess) { unauth(); return; }
  if (!mayLogin(sess.data.user)) { unauth(); return; }
  if (!hostAllowed(sess.data.user, req)) {
    sendText(res, 403, 'Нет доступа: этот сервис открыт только владельцу.', { 'Cache-Control': 'no-store' });
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const maxAgeParam = url.searchParams.get('max_age');
  if (maxAgeParam !== null && maxAgeParam !== '') {
    const maxAgeSec = Number(maxAgeParam);
    if (Number.isFinite(maxAgeSec) && maxAgeSec >= 0) {
      const mfaAt = typeof sess.data.mfaAt === 'number' ? sess.data.mfaAt : (sess.data.created * 1000);
      if (Date.now() - mfaAt > maxAgeSec * 1000) { unauth(true); return; }
    }
  }

  store.touch(sess.token, clientIp(req));
  res.writeHead(200, {
    ...securityHeaders(),
    'Cache-Control': 'no-store',
    'Remote-User': sess.data.user,
    'Content-Length': 0,
  });
  res.end();
}

function handleLogout(req, res) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  if (token) store.deleteSessionByToken(token);
  const body = JSON.stringify({ ok: true });
  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Set-Cookie': [sessionCookie('', 0), clearPendingCookieHeader()],
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function handleHealth(req, res) {
  sendText(res, 200, 'ok');
}

function handleMe(req, res) {
  const sess = currentSession(req);
  if (!sess) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  const userRec = store.getUser(sess.data.user);
  const sessions = store.listSessions(sess.data.user).map((s) => ({
    id: s.id,
    created: s.created,
    lastSeen: s.lastSeen,
    ip: s.ip || '',
    ua: s.ua || '',
    current: s.hash === sess.data.hash,
  }));
  sendJson(res, 200, {
    user: sess.data.user,
    device: DEVICE_LOGIN_PORT && sess.data.user === DEVICE_LOGIN_USER ? { enabled: !userRec.deviceOff } : null,
    totp: Boolean(userRec.totp && userRec.totp.secret),
    backupLeft: Array.isArray(userRec.backup) ? userRec.backup.length : 0,
    sessions,
  });
}

async function handleSessionsRevoke(req, res) {
  const sess = currentSession(req);
  if (!sess) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  const parsed = await readJson(req, 1024);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const { id } = parsed.body || {};
  if (id === 'others') {
    const list = store.listSessions(sess.data.user);
    let revoked = 0;
    for (const s of list) {
      if (s.hash === sess.data.hash) continue;
      if (store.deleteSession(s.hash)) revoked++;
    }
    sendJson(res, 200, { ok: true, revoked });
    return;
  }
  if (typeof id === 'string' && /^[a-f0-9]{12}$/.test(id)) {
    const list = store.listSessions(sess.data.user);
    const target = list.find((s) => s.id === id);
    if (!target) { sendJson(res, 404, { error: 'Not found' }); return; }
    if (target.hash === sess.data.hash) { sendJson(res, 400, { error: 'Нельзя отозвать текущую сессию' }); return; }
    store.deleteSession(target.hash);
    sendJson(res, 200, { ok: true });
    return;
  }
  sendJson(res, 400, { error: 'Некорректный запрос' });
}

async function handleBackupRegenerate(req, res) {
  const sess = currentSession(req);
  if (!sess) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  if (refuseDevice(sess, res)) return;
  const mfaAt = typeof sess.data.mfaAt === 'number' ? sess.data.mfaAt : (sess.data.created * 1000);
  if (Date.now() - mfaAt >= 10 * 60 * 1000) {
    sendJson(res, 403, { error: 'Войдите заново' });
    return;
  }
  const codes = newBackupCodes();
  store.setBackupHashes(sess.data.user, codes.map(hashCode));
  sendJson(res, 200, { backupCodes: codes });
}

// --- Подключение TOTP из аккаунта (опциональный запасной способ) ---
const totpSetups = new Map(); // key(hash сессии) -> {secret, expires, fails}

function purgeTotpSetups() {
  const now = Date.now();
  for (const [k, v] of totpSetups) if (v.expires <= now) totpSetups.delete(k);
}

async function handleTotpSetup(req, res) {
  const sess = currentSession(req);
  if (!sess) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  if (refuseDevice(sess, res)) return;
  const mfaAt = typeof sess.data.mfaAt === 'number' ? sess.data.mfaAt : (sess.data.created * 1000);
  // Требуем свежий вход (как и для резервных кодов)
  if (Date.now() - mfaAt >= 10 * 60 * 1000) {
    sendJson(res, 403, { error: 'Войдите заново' });
    return;
  }
  const userRec = store.getUser(sess.data.user);
  if (userRec.totp && userRec.totp.secret) {
    sendJson(res, 409, { error: 'Уже подключено' });
    return;
  }
  purgeTotpSetups();
  const secret = base32Encode(crypto.randomBytes(20));
  totpSetups.set(sess.data.hash, { secret, expires: Date.now() + 10 * 60 * 1000, fails: 0 });
  const otpauth = `otpauth://totp/Redline%20ID:${encodeURIComponent(sess.data.user)}?secret=${secret}&issuer=Redline%20ID&algorithm=SHA1&digits=6&period=30`;
  sendJson(res, 200, { secret, otpauth });
}

async function handleTotpConfirm(req, res) {
  const sess = currentSession(req);
  if (!sess) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  if (refuseDevice(sess, res)) return;
  purgeTotpSetups();
  const setup = totpSetups.get(sess.data.hash);
  if (!setup || setup.expires <= Date.now()) {
    sendJson(res, 410, { error: 'Настройка истекла, начните снова' });
    return;
  }
  const parsed = await readJson(req, 1024);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const code = parsed.body.code;
  const ip = clientIp(req);
  const step = verifyTotp(setup.secret, code, Date.now(), -1);
  if (step === null) {
    recordFail(ip);
    setup.fails += 1;
    if (setup.fails >= 5) {
      totpSetups.delete(sess.data.hash);
      sendJson(res, 401, { error: 'Неверный код. Начните подключение заново' });
      return;
    }
    sendJson(res, 401, { error: 'Неверный код' });
    return;
  }
  store.setTotp(sess.data.user, { secret: setup.secret, enabledAt: Date.now() });
  store.setLastStep(sess.data.user, step);
  const codes = newBackupCodes();
  store.setBackupHashes(sess.data.user, codes.map(hashCode));
  totpSetups.delete(sess.data.hash);
  clearFails(ip);
  logAttempt({ ip, result: 'totp_setup_ok', user: sess.data.user });
  sendJson(res, 200, { ok: true, backupCodes: codes });
}

// --- Step-up: свежее подтверждение одного действия ---
function checkLoopback(req, res) {
  if (req.headers['x-forwarded-for'] || !isLoopback(req)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return false;
  }
  return true;
}

function getActiveStepup(res, id, sess) {
  if (typeof id !== 'string' || !id) {
    sendJson(res, 404, { error: 'Not found' });
    return null;
  }
  purgePending();
  const rec = pending.get(id);
  if (!rec || rec.mode !== 'stepup' || rec.sessionHash !== sess.data.hash ||
      rec.status !== 'waiting' || rec.expires <= Date.now()) {
    sendJson(res, 404, { error: 'Not found' });
    return null;
  }
  return { id, rec };
}

function failStepup(id, rec, ip, res, msg = 'Неверный код') {
  recordFail(ip);
  rec.fails += 1;
  if (rec.fails >= 5) pending.delete(id);
  sendJson(res, 401, { error: msg });
}

async function handleStepupStart(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  if (!checkCsrf(req, res)) return;
  const parsed = await readJson(req, 1024);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }

  const user = sess.data.user;
  purgePending();
  for (const [id, rec] of pending) {
    if (rec.mode === 'stepup' && rec.sessionHash === sess.data.hash) pending.delete(id);
  }
  const challenge = crypto.randomBytes(32).toString('base64url');
  const { id, rec } = createPending({
    user, ip: clientIp(req), ua: parsed.body?.purpose === 'passkey' ? 'Добавление ключа входа' : parsed.body?.purpose === 'camera' ? 'Просмотр камеры дома' : 'Звонок домой', mode: 'stepup',
    sessionHash: sess.data.hash, ttlMs: STEPUP_TTL_MS, challenge,
  });
  pushConfirm(rec, id);

  const userRec = store.getUser(user);
  const keys = store.listPasskeys(user);
  const passkey = keys.length ? {
    challenge,
    rpId: WEBAUTHN_RP_ID,
    allowCredentials: keys.map((k) => k.id),
  } : null;
  sendJson(res, 200, {
    id, number: rec.number, push: Boolean(HOOK_TOKEN),
    totp: Boolean(userRec.totp && userRec.totp.secret),
    passkey,
  });
}

function handleStepupStatus(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const id = url.searchParams.get('id');
  if (!id) { sendJson(res, 404, { error: 'Not found' }); return; }
  purgePending();
  const rec = pending.get(id);
  if (!rec || rec.mode !== 'stepup' || rec.sessionHash !== sess.data.hash) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  if (rec.expires <= Date.now()) {
    pending.delete(id);
    sendJson(res, 200, { status: 'expired' });
    return;
  }
  sendJson(res, 200, { status: rec.status || 'waiting' });
}

async function handleStepupTotp(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  if (!checkCsrf(req, res)) return;
  const ip = clientIp(req);
  if (isBlocked(ip)) {
    sendJson(res, 429, { error: 'Слишком много попыток, попробуйте через 15 минут' });
    return;
  }
  const parsed = await readJson(req, 1024);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const { id, code } = parsed.body || {};
  const p = getActiveStepup(res, id, sess);
  if (!p) return;

  const userRec = store.getUser(sess.data.user);
  const secret = userRec.totp && userRec.totp.secret;
  const step = secret ? verifyTotp(secret, code, Date.now(), userRec.lastStep || 0) : null;
  if (step === null) { failStepup(p.id, p.rec, ip, res); return; }
  store.setLastStep(sess.data.user, step);
  p.rec.status = 'approved';
  p.rec.method = 'totp';
  strongAt.set(sess.data.hash, Date.now());
  clearFails(ip);
  sendJson(res, 200, { ok: true, status: 'approved' });
}

async function handleStepupPasskey(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  if (!checkCsrf(req, res)) return;
  const ip = clientIp(req);
  if (isBlocked(ip)) {
    sendJson(res, 429, { error: 'Слишком много попыток, попробуйте через 15 минут' });
    return;
  }
  const parsed = await readJson(req, 8192);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const { id, credential } = parsed.body || {};
  const p = getActiveStepup(res, id, sess);
  if (!p) return;

  const cred = credential || {};
  const key = store.listPasskeys(sess.data.user).find((k) => k.id === cred.id);
  if (!key) { failStepup(p.id, p.rec, ip, res, 'Ключ не найден'); return; }
  let verified;
  try {
    verified = verifyAssertion({
      clientDataJSON: cred.clientDataJSON,
      authenticatorData: cred.authenticatorData,
      signature: cred.signature,
      publicKey: key.publicKey,
      alg: key.alg,
      challenge: p.rec.challenge,
      origin: WEBAUTHN_ORIGIN,
      rpId: WEBAUTHN_RP_ID,
      prevSignCount: key.signCount || 0,
    });
  } catch {
    failStepup(p.id, p.rec, ip, res, 'Не удалось проверить ключ');
    return;
  }
  store.setPasskeyCounter(sess.data.user, key.id, verified.signCount);
  p.rec.status = 'approved';
  p.rec.method = 'passkey';
  clearFails(ip);
  sendJson(res, 200, { ok: true, status: 'approved' });
}

async function handleStepupConsume(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  if (!checkLoopback(req, res)) return;
  const parsed = await readJson(req, 1024);
  if (parsed.error) { sendJson(res, 403, { error: 'Forbidden' }); return; }
  const { id } = parsed.body || {};
  if (typeof id !== 'string' || !id) { sendJson(res, 403, { error: 'Forbidden' }); return; }
  purgePending();
  const rec = pending.get(id);
  if (!rec || rec.mode !== 'stepup' || rec.sessionHash !== sess.data.hash ||
      rec.status !== 'approved' || rec.expires <= Date.now()) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  pending.delete(id);
  sendJson(res, 200, { ok: true, user: rec.user, method: rec.method || 'push' });
}

// --- passkeys (WebAuthn) ---
function hasStrongAt(sess, res) {
  const at = strongAt.get(sess.data.hash);
  if (!at || Date.now() - at >= 5 * 60 * 1000) {
    sendJson(res, 403, { error: 'Сначала подтвердите обычным способом' });
    return false;
  }
  return true;
}

function handlePasskeyOptions(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  if (!ALLOWED_USERS.has(sess.data.user)) { sendJson(res, 403, { error: 'Ключи входа доступны только владельцу' }); return; }
  if (refuseDevice(sess, res)) return;
  if (!checkCsrf(req, res)) return;
  if (!hasStrongAt(sess, res)) return;
  const challenge = crypto.randomBytes(32).toString('base64url');
  passkeyChallenges.set(sess.data.hash, { challenge, expires: Date.now() + 5 * 60 * 1000 });
  sendJson(res, 200, {
    challenge,
    rpId: WEBAUTHN_RP_ID,
    user: { id: Buffer.from(sess.data.user, 'utf8').toString('base64url'), name: sess.data.user },
    excludeCredentials: store.listPasskeys(sess.data.user).map((k) => k.id),
  });
}

async function handlePasskeyRegister(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  if (!ALLOWED_USERS.has(sess.data.user)) { sendJson(res, 403, { error: 'Ключи входа доступны только владельцу' }); return; }
  if (refuseDevice(sess, res)) return;
  if (!checkCsrf(req, res)) return;
  if (!hasStrongAt(sess, res)) return;
  const pendingChallenge = passkeyChallenges.get(sess.data.hash);
  if (!pendingChallenge || pendingChallenge.expires <= Date.now()) {
    passkeyChallenges.delete(sess.data.hash);
    sendJson(res, 410, { error: 'Запрос истёк, начните заново' });
    return;
  }
  const parsed = await readJson(req, 8192);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const cred = (parsed.body || {}).credential || {};
  let verified;
  try {
    verified = verifyRegistration({
      clientDataJSON: cred.clientDataJSON,
      authenticatorData: cred.authenticatorData,
      publicKey: cred.publicKey,
      alg: cred.alg,
      challenge: pendingChallenge.challenge,
      origin: WEBAUTHN_ORIGIN,
      rpId: WEBAUTHN_RP_ID,
      credentialId: cred.id,
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message || 'Не удалось проверить ключ' });
    return;
  }
  passkeyChallenges.delete(sess.data.hash);
  const count = store.addPasskey(sess.data.user, {
    id: verified.credentialId,
    publicKey: verified.publicKey,
    alg: verified.alg,
    signCount: verified.signCount,
    created: Date.now(),
    aaguid: verified.aaguid,
    transports: (Array.isArray(cred.transports) ? cred.transports : [])
      .filter((t) => ['usb', 'nfc', 'ble', 'internal', 'hybrid', 'smart-card'].includes(t)),
    attachment: ['platform', 'cross-platform'].includes(cred.attachment) ? cred.attachment : null,
  });
  logAttempt({ ip: clientIp(req), result: 'passkey_add', user: sess.data.user });
  const place = passkeyPlace(store.listPasskeys(sess.data.user).find((k) => k.id === verified.credentialId));
  sendJson(res, 200, { ok: true, count, place });
}

function handlePasskeyList(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  const keys = store.listPasskeys(sess.data.user);
  sendJson(res, 200, { count: keys.length, keys: keys.map((k) => ({ created: k.created, place: passkeyPlace(k) })) });
}

// --- CLI: reset-2fa ---
// --- вход по ключу (без PIN и числа: ключ сам проверяет устройство и пользователя) ---
function handlePasskeyLoginOptions(req, res) {
  if (!checkCsrf(req, res)) return;
  if (isBlocked(clientIp(req))) {
    sendJson(res, 429, { error: 'Слишком много попыток, попробуйте через 15 минут' });
    return;
  }
  const now = Date.now();
  for (const [key, rec] of loginChallenges) {
    if (rec.expires <= now) loginChallenges.delete(key);
  }
  while (loginChallenges.size >= LOGIN_CHALLENGE_MAX) {
    loginChallenges.delete(loginChallenges.keys().next().value);
  }
  const id = crypto.randomBytes(16).toString('base64url');
  const challenge = crypto.randomBytes(32).toString('base64url');
  loginChallenges.set(id, { challenge, expires: now + LOGIN_CHALLENGE_TTL_MS });
  sendJson(res, 200, { id, challenge, rpId: WEBAUTHN_RP_ID });
}

async function handlePasskeyLogin(req, res) {
  if (!checkCsrf(req, res)) return;
  const ip = clientIp(req);
  if (isBlocked(ip)) {
    sendJson(res, 429, { error: 'Слишком много попыток, попробуйте через 15 минут' });
    return;
  }
  const parsed = await readJson(req, 8192);
  if (parsed.error) { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const { id, credential } = parsed.body || {};
  const pendingLogin = loginChallenges.get(id);
  loginChallenges.delete(id); // одноразовый, при любом исходе
  if (!pendingLogin || pendingLogin.expires <= Date.now()) {
    sendJson(res, 410, { error: 'Запрос истёк, начните заново' });
    return;
  }

  const cred = credential || {};
  let user = '';
  let key = null;
  for (const name of ALLOWED_USERS) {
    key = store.listPasskeys(name).find((k) => k.id === cred.id) || null;
    if (key) { user = name; break; }
  }
  let verified = null;
  if (key) {
    try {
      verified = verifyAssertion({
        clientDataJSON: cred.clientDataJSON,
        authenticatorData: cred.authenticatorData,
        signature: cred.signature,
        publicKey: key.publicKey,
        alg: key.alg,
        challenge: pendingLogin.challenge,
        origin: WEBAUTHN_ORIGIN,
        rpId: WEBAUTHN_RP_ID,
        prevSignCount: key.signCount || 0,
      });
    } catch { /* ниже общий отказ */ }
  }
  if (!verified) {
    recordFail(ip);
    logAttempt({ ip, result: 'passkey_denied', user: user || '?' });
    sendJson(res, 401, { error: key ? 'Не удалось проверить ключ' : 'Этот ключ не привязан' });
    return;
  }

  store.setPasskeyCounter(user, key.id, verified.signCount);
  clearFails(ip);
  // strongAt намеренно не ставим: вход ключом сам по себе не даёт добавлять новые ключи
  const setCookie = issueSession(res, user, { ip, ua: req.headers['user-agent'] || '', mfaAt: Date.now() });
  logAttempt({ ip, result: 'passkey_ok', user });
  sendJson(res, 200, { ok: true, user }, { 'Set-Cookie': setCookie });
}

function handlePasskeyRemove(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  if (refuseDevice(sess, res)) return;
  if (!checkCsrf(req, res)) return;
  store.clearPasskeys(sess.data.user);
  logAttempt({ ip: clientIp(req), result: 'passkey_remove', user: sess.data.user });
  sendJson(res, 200, { ok: true, count: 0 });
}

// --- вход в один клик с домашнего компьютера ---
function deviceAvailable(req) {
  return isDeviceRequest(req) && ALLOWED_USERS.has(DEVICE_LOGIN_USER) && !store.getUser(DEVICE_LOGIN_USER).deviceOff;
}

function handleDeviceInfo(req, res) {
  sendJson(res, 200, { available: deviceAvailable(req) });
}

function handleDeviceLogin(req, res) {
  if (!checkCsrf(req, res)) return;
  if (!deviceAvailable(req)) { sendJson(res, 403, { error: 'Вход с этого устройства недоступен' }); return; }
  const user = DEVICE_LOGIN_USER;
  const ip = clientIp(req);
  const setCookie = issueSession(res, user, { ip, ua: 'Домашний компьютер', mfaAt: Date.now(), device: true });
  logAttempt({ ip, result: 'device_ok', user });
  sendJson(res, 200, { ok: true, user }, { 'Set-Cookie': setCookie });
}

/** Выключить (из любого входа) или снова включить (только из обычного) вход с домашнего компьютера. */
async function handleDeviceToggle(req, res) {
  const sess = requireSession(req, res);
  if (!sess) return;
  if (!checkCsrf(req, res)) return;
  const parsed = await readJson(req, 256);
  if (parsed.error || typeof parsed.body?.enabled !== 'boolean') { sendJson(res, 400, { error: 'Некорректный запрос' }); return; }
  const { enabled } = parsed.body;
  if (enabled && refuseDevice(sess, res)) return;
  store.setDeviceOff(sess.data.user, !enabled);
  logAttempt({ ip: clientIp(req), result: enabled ? 'device_on' : 'device_off', user: sess.data.user });
  sendJson(res, 200, { ok: true, enabled });
}

async function runCli(argv) {
  if (argv[2] === 'reset-2fa') {
    const user = argv[3];
    if (!user) {
      console.error('Usage: node server.mjs reset-2fa <user>');
      process.exit(1);
    }
    store.reset2fa(user);
    console.log(`2FA reset for ${user}`);
    process.exit(0);
  }
}

await runCli(process.argv);

// --- Роутинг ---
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    if (req.method === 'GET' && p === '/auth/api/health') return handleHealth(req, res);
    if (req.method === 'GET' && p === '/auth/api/verify') return handleVerify(req, res);
    if (req.method === 'GET' && p === '/auth/api/mfa/status') return handleMfaStatus(req, res);
    if (req.method === 'GET' && p === '/auth/api/me') return handleMe(req, res);
    if (req.method === 'GET' && p === '/auth/api/stepup/status') return handleStepupStatus(req, res);
    if (req.method === 'GET' && p === '/auth/api/passkey/list') return handlePasskeyList(req, res);

    if (req.method === 'POST' && p === '/auth/api/login') return await handleLogin(req, res);
    if (req.method === 'POST' && p === '/auth/api/mfa/totp') return await handleMfaTotp(req, res);
    if (req.method === 'POST' && p === '/auth/api/mfa/backup') return await handleMfaBackup(req, res);
    if (req.method === 'POST' && p === '/auth/api/idp/decide') return await handleIdpDecide(req, res);
    if (req.method === 'POST' && p === '/auth/api/logout') return handleLogout(req, res);
    if (req.method === 'POST' && p === '/auth/api/sessions/revoke') return await handleSessionsRevoke(req, res);
    if (req.method === 'POST' && p === '/auth/api/backup/regenerate') return await handleBackupRegenerate(req, res);
    if (req.method === 'POST' && p === '/auth/api/totp/setup') return await handleTotpSetup(req, res);
    if (req.method === 'POST' && p === '/auth/api/totp/confirm') return await handleTotpConfirm(req, res);
    if (req.method === 'POST' && p === '/auth/api/stepup/start') return await handleStepupStart(req, res);
    if (req.method === 'POST' && p === '/auth/api/stepup/totp') return await handleStepupTotp(req, res);
    if (req.method === 'POST' && p === '/auth/api/stepup/passkey') return await handleStepupPasskey(req, res);
    if (req.method === 'POST' && p === '/auth/api/stepup/consume') return await handleStepupConsume(req, res);
    if (req.method === 'GET' && p === '/auth/api/device') return handleDeviceInfo(req, res);
    if (req.method === 'POST' && p === '/auth/api/device/login') return handleDeviceLogin(req, res);
    if (req.method === 'POST' && p === '/auth/api/device/toggle') return await handleDeviceToggle(req, res);
    if (req.method === 'POST' && p === '/auth/api/passkey/login/options') return handlePasskeyLoginOptions(req, res);
    if (req.method === 'POST' && p === '/auth/api/passkey/login') return await handlePasskeyLogin(req, res);
    if (req.method === 'POST' && p === '/auth/api/passkey/remove') return handlePasskeyRemove(req, res);
    if (req.method === 'POST' && p === '/auth/api/passkey/register/options') return handlePasskeyOptions(req, res);
    if (req.method === 'POST' && p === '/auth/api/passkey/register') return await handlePasskeyRegister(req, res);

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
