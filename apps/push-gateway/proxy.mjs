/**
 * Общие хелперы проксирования к homeserver (login-guard, contact-guard).
 * Ничего не логируют из тел/токенов.
 */
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

export const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'x-real-ip', 'x-forwarded-for', 'forwarded']);

export function clientIp(req) {
  const h = req.headers['x-real-ip'];
  const v = Array.isArray(h) ? h[0] : h;
  return (v && String(v).trim().slice(0, 64)) || req.socket.remoteAddress || 'unknown';
}

export function upstreamHeaders(req, bodyLength) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) h[k] = v;
  if (bodyLength !== undefined) h['content-length'] = String(bodyLength);
  else if (req.headers['content-length']) h['content-length'] = req.headers['content-length'];
  return h;
}

export function resHeaders(r) {
  const h = {};
  for (const [k, v] of Object.entries(r.headers)) if (!HOP.has(k)) h[k] = v;
  return h;
}

function cacheGet(map, key, now) {
  const v = map.get(key);
  if (!v) return undefined;
  if (v.until <= now()) { map.delete(key); return undefined; }
  return v.value;
}

function cacheSet(map, key, value, ttlMs, max, now) {
  if (map.size >= max) {
    for (const [k, v] of map) if (v.until <= now()) map.delete(k);
    if (map.size >= max) map.delete(map.keys().next().value);
  }
  map.set(key, { value, until: now() + ttlMs });
}

export function extractToken(req, tokenOverride) {
  if (typeof tokenOverride === 'string' && tokenOverride.length > 0 && tokenOverride.length <= 2048) return tokenOverride;
  const m = /^Bearer\s+(\S{1,2048})$/.exec(req.headers.authorization ?? '');
  if (m) return m[1];
  try {
    const u = new URL(req.url, 'http://localhost');
    const q = u.searchParams.get('access_token');
    if (typeof q === 'string' && q.length > 0 && q.length <= 2048) return q;
  } catch {
    /* ignore */
  }
  return null;
}

/** Кто шлёт запрос: GET whoami с токеном из заголовка или access_token. Токены в логи не попадают. */
export function createWhoami({ homeserverUrl, ttlMs = 60_000, max = 1000, now = Date.now, onUser } = {}) {
  const base = String(homeserverUrl).replace(/\/+$/, '');
  const cache = new Map(); // sha256(token) -> userId | ''
  return async function whoami(req, tokenOverride) {
    const token = extractToken(req, tokenOverride);
    if (!token) return null;
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const hit = cacheGet(cache, key, now);
    if (hit !== undefined) return hit || null;
    let r;
    try {
      r = await fetch(`${base}/_matrix/client/v3/account/whoami`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw Object.assign(new Error('homeserver unavailable'), { status: 502 });
    }
    let userId = null;
    if (r.ok) {
      const data = await r.json().catch(() => null);
      if (typeof data?.user_id === 'string' && /^@[^:\s]+:[^:\s]+$/.test(data.user_id)) userId = data.user_id;
    }
    cacheSet(cache, key, userId || '', ttlMs, max, now);
    if (userId && onUser) onUser(userId);
    return userId;
  };
}

export function readBody(req, maxBody) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBody) {
        done = true;
        reject(Object.assign(new Error('too large'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => !done && resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createUpstream(homeserverUrl, { timeoutMs = 30_000, prefix = '' } = {}) {
  const target = new URL(homeserverUrl);
  const client = target.protocol === 'https:' ? https : http;

  function open(req, headers, onResponse) {
    const u = new URL(req.url, target);
    const pathname = prefix && u.pathname.startsWith(prefix + '/') ? u.pathname.slice(prefix.length) : u.pathname;
    const up = client.request(
      { protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, method: req.method, path: pathname + u.search, headers, timeout: timeoutMs },
      onResponse,
    );
    up.on('timeout', () => up.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    return up;
  }

  function onUpstreamError(res, log, msg = 'upstream error') {
    return (e) => {
      log('warn', msg, { code: e.code });
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ errcode: 'M_UNKNOWN', error: 'Сервер недоступен' }));
      } else res.destroy();
    };
  }

  function passthrough(req, res, log, msg) {
    const up = open(req, upstreamHeaders(req), (r) => {
      res.writeHead(r.statusCode, resHeaders(r));
      r.pipe(res);
    });
    up.on('error', onUpstreamError(res, log, msg));
    req.pipe(up);
  }

  return { target, client, open, onUpstreamError, passthrough };
}
