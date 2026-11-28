/**
 * Contact guard: проксирует Matrix client-API запросы на homeserver,
 * проверяя роли/контакты (кто кому может писать, в какие комнаты заходить).
 * Тела и токены в логи не попадают.
 */
import { createUpstream, readBody, upstreamHeaders, resHeaders, createWhoami } from './proxy.mjs';

const MAX_BODY = 64 * 1024;
const ROOM_CACHE_TTL_MS = 10 * 60 * 1000;
const ROOM_CACHE_MAX = 1000;

function bearer(req) {
  const m = /^Bearer\s+(\S{1,2048})$/.exec(req.headers.authorization ?? '');
  return m ? m[1] : null;
}

function normMxid(raw) {
  return typeof raw === 'string' && /^@[^:\s]+:[^:\s]+$/.test(raw.trim()) ? raw.trim() : null;
}

function jsonErr(res, status, errcode, error) {
  const body = JSON.stringify({ errcode, error });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

function cacheGet(map, key, now) {
  const v = map.get(key);
  if (!v) return undefined;
  if (v.until <= now()) { map.delete(key); return undefined; }
  return v.value;
}

function cacheSet(map, key, value, ttl, max, now) {
  if (map.size >= max) {
    for (const [k, v] of map) if (v.until <= now()) map.delete(k);
    if (map.size >= max) map.delete(map.keys().next().value);
  }
  map.set(key, { value, until: now() + ttl });
}

export function createContactGuard({ homeserverUrl, roles, serverName, log = () => {}, now = Date.now }) {
  const up = createUpstream(homeserverUrl, { timeoutMs: 30_000 });
  const base = String(homeserverUrl).replace(/\/+$/, '');
  const aliasCache = new Map(); // алиас -> room id, 10 минут
  const whoami = createWhoami({ homeserverUrl, now, onUser: (id) => roles.markSeen(id) });

  function deny(res, route, reason) {
    log('info', 'contact denied', { route, reason });
    jsonErr(res, 403, 'M_FORBIDDEN', 'Этому человеку нельзя написать');
  }

  function handleError(e, res) {
    if (res.headersSent) return res.destroy();
    if (e.status === 413) return jsonErr(res, 413, 'M_TOO_LARGE', 'Слишком большой запрос');
    jsonErr(res, 502, 'M_UNKNOWN', 'Сервер недоступен');
  }

  async function resolveRoomId(ref, token) {
    if (ref.startsWith('!')) return ref;
    if (!ref.startsWith('#')) return null;
    const hit = cacheGet(aliasCache, ref, now);
    if (hit !== undefined) return hit || null;
    let r;
    try {
      r = await fetch(`${base}/_matrix/client/v3/directory/room/${encodeURIComponent(ref)}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return null; // сам join покажет ошибку homeserver'а
    }
    const data = r.ok ? await r.json().catch(() => null) : null;
    const id = typeof data?.room_id === 'string' ? data.room_id : null;
    cacheSet(aliasCache, ref, id || '', ROOM_CACHE_TTL_MS, ROOM_CACHE_MAX, now);
    return id;
  }

  function roleRoomIds() {
    // localpart алиаса роли -> полный алиас на нашем сервере
    const out = [];
    for (const role of roles.listRoles()) {
      for (const alias of role.rooms) {
        const local = String(alias).replace(/^#/, '').split(':')[0];
        if (local) out.push({ roleId: role.id, alias: `#${local}:${serverName}` });
      }
    }
    return out;
  }

  async function checkJoin(req, res, roomRef) {
    const requester = await whoami(req);
    if (!requester) return up.passthrough(req, res, log, 'contact upstream error');
    const token = bearer(req);
    const roomId = await resolveRoomId(roomRef, token);
    if (roomId) {
      for (const rr of roleRoomIds()) {
        const rrId = await resolveRoomId(rr.alias, token);
        if (!rrId || rrId !== roomId) continue;
        const mine = roles.rolesOf(requester);
        if (!mine.includes('admin') && !mine.includes(rr.roleId)) return deny(res, 'join', 'role room');
      }
    }
    return up.passthrough(req, res, log, 'contact upstream error');
  }

  async function parseBody(req, res) {
    const raw = await readBody(req, MAX_BODY);
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      jsonErr(res, 400, 'M_BAD_JSON', 'bad json');
      return null;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      jsonErr(res, 400, 'M_BAD_JSON', 'bad json');
      return null;
    }
    return { raw, body };
  }

  function forward(req, res, raw) {
    const upReq = up.open(req, upstreamHeaders(req, raw.length), (r) => {
      res.writeHead(r.statusCode, resHeaders(r));
      r.pipe(res);
    });
    upReq.on('error', up.onUpstreamError(res, log, 'contact upstream error'));
    upReq.end(raw);
  }

  async function handleCreateRoom(req, res) {
    const requester = await whoami(req);
    if (!requester) return up.passthrough(req, res, log, 'contact upstream error');
    const parsed = await parseBody(req, res);
    if (!parsed) return;
    const { raw, body } = parsed;
    if (body.invite_3pid && (!Array.isArray(body.invite_3pid) || body.invite_3pid.length > 0)) {
      return deny(res, 'createRoom', 'invite_3pid');
    }
    const invites = Array.isArray(body.invite) ? body.invite : [];
    for (const inv of invites) {
      const target = normMxid(inv);
      if (!target || !roles.canContact(requester, target)) return deny(res, 'createRoom', 'invite');
    }
    forward(req, res, raw); // тело пересылаем как есть
  }

  async function handleInvite(req, res) {
    const requester = await whoami(req);
    if (!requester) return up.passthrough(req, res, log, 'contact upstream error');
    const parsed = await parseBody(req, res);
    if (!parsed) return;
    const { raw, body } = parsed;
    const target = normMxid(body.user_id);
    if (!target) return jsonErr(res, 400, 'M_BAD_JSON', 'bad json');
    if (!roles.isAdmin(requester) && !roles.canContact(requester, target)) return deny(res, 'invite', 'target');
    forward(req, res, raw);
  }

  async function handleUserDirectory(req, res) {
    const requester = await whoami(req);
    if (!requester) return up.passthrough(req, res, log, 'contact upstream error');
    const raw = await readBody(req, MAX_BODY);
    const isAdmin = roles.isAdmin(requester);
    const upReq = up.open(req, upstreamHeaders(req, raw.length), (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('error', up.onUpstreamError(res, log, 'contact upstream error'));
      r.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (r.statusCode < 200 || r.statusCode >= 300 || isAdmin) {
          res.writeHead(r.statusCode, { ...resHeaders(r), 'content-length': buf.length });
          return res.end(buf);
        }
        let out = buf;
        try {
          const data = JSON.parse(buf.toString('utf8'));
          if (Array.isArray(data.results)) {
            data.results = data.results.filter((u) => roles.canContact(requester, normMxid(u?.user_id)));
          }
          out = Buffer.from(JSON.stringify(data));
        } catch {
          /* не JSON — пересылаем как есть */
        }
        const headers = { ...resHeaders(r), 'content-length': out.length };
        delete headers['transfer-encoding'];
        res.writeHead(r.statusCode, headers);
        res.end(out);
      });
    });
    upReq.on('error', up.onUpstreamError(res, log, 'contact upstream error'));
    upReq.end(raw);
  }

  const CREATE_RE = /^\/_matrix\/client\/(r0|v3)\/createRoom\/?$/;
  const INVITE_RE = /^\/_matrix\/client\/(r0|v3)\/rooms\/([^/]+)\/invite\/?$/;
  const JOIN_RE = /^\/_matrix\/client\/(r0|v3)\/(?:rooms\/([^/]+)\/join|join\/([^/]+)|knock\/([^/]+))\/?$/;
  const USERDIR_RE = /^\/_matrix\/client\/(r0|v3)\/user_directory\/search\/?$/;

  /** true — запрос обработан здесь */
  return async function contactGuard(req, res, url) {
    if (req.method !== 'POST') return false;
    const p = url.pathname;
    let m;
    if ((m = CREATE_RE.exec(p))) return await guard(res, () => handleCreateRoom(req, res));
    if (INVITE_RE.test(p)) return await guard(res, () => handleInvite(req, res));
    if ((m = JOIN_RE.exec(p))) return await guard(res, () => checkJoin(req, res, decodeURIComponent(m[2] || m[3] || m[4])));
    if (USERDIR_RE.test(p)) return await guard(res, () => handleUserDirectory(req, res));
    return false;
  };

  async function guard(res, fn) {
    try {
      await fn();
    } catch (e) {
      handleError(e, res);
    }
    return true;
  }
}
