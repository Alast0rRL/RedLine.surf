/**
 * Contact guard: проксирует Matrix client-API запросы на homeserver,
 * проверяя роли/контакты (кто кому может писать, в какие комнаты заходить).
 * Тела и токены в логи не попадают.
 */
import { createUpstream, readBody, upstreamHeaders, resHeaders, createWhoami, extractToken } from './proxy.mjs';

const MAX_BODY = 64 * 1024;
const ROOM_CACHE_TTL_MS = 10 * 60 * 1000;
const ROOM_CACHE_MAX = 1000;

function normMxid(raw) {
  return typeof raw === 'string' && /^@[^:\s]+:[^:\s]+$/.test(raw.trim()) ? raw.trim() : null;
}

function safeDecode(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function normalizePath(pathname) {
  // Без раскодирования: homeserver сопоставляет маршруты по сырому пути, а %2F внутри id
  // комнаты не должен превращаться в лишний сегмент и уводить запрос мимо проверки.
  // Сегменты раскодируются по одному (safeDecode) уже после сопоставления.
  let p = String(pathname || '/');
  p = p.replace(/\/+/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  const m = /^\/_matrix\/client\/([^/]+)(\/.*)?$/.exec(p);
  if (m && /^(r0|v1|v3|unstable)$/.test(m[1])) {
    p = `/_matrix/client/:v${m[2] || ''}`;
  }
  return p;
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
  const up = createUpstream(homeserverUrl, { timeoutMs: 120_000 });
  const base = String(homeserverUrl).replace(/\/+$/, '');
  const aliasCache = new Map();
  const whoami = createWhoami({ homeserverUrl, now, onUser: (id) => roles.markSeen(id) });

  function deny(res, route, reason) {
    log('info', 'contact denied', { route, reason });
    jsonErr(res, 403, 'M_FORBIDDEN', 'Этому человеку нельзя написать');
  }

  function denyCustom(res, route, reason, error) {
    log('info', 'contact denied', { route, reason });
    jsonErr(res, 403, 'M_FORBIDDEN', error);
  }

  function handleError(e, res) {
    if (res.headersSent) return res.destroy();
    if (e.status === 413) return jsonErr(res, 413, 'M_TOO_LARGE', 'Слишком большой запрос');
    if (e.status === 400) return jsonErr(res, 400, 'M_BAD_JSON', e.message || 'bad json');
    jsonErr(res, 502, 'M_UNKNOWN', 'Сервер недоступен');
  }

  async function resolveRoomId(ref, token) {
    if (typeof ref !== 'string') return null;
    if (ref.startsWith('!')) return ref;
    if (!ref.startsWith('#')) return null;
    const hit = cacheGet(aliasCache, ref, now);
    if (hit) return hit;
    let r;
    try {
      r = await fetch(`${base}/_matrix/client/v3/directory/room/${encodeURIComponent(ref)}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return null;
    }
    const data = r.ok ? await r.json().catch(() => null) : null;
    const id = typeof data?.room_id === 'string' ? data.room_id : null;
    // «нет такой группы» не кэшируем: её могут создать через минуту, и проверка должна это увидеть
    if (id) cacheSet(aliasCache, ref, id, ROOM_CACHE_TTL_MS, ROOM_CACHE_MAX, now);
    return id;
  }

  function roleRoomRefs() {
    const out = [];
    for (const role of roles.listRoles()) {
      for (const alias of role.rooms) {
        const local = String(alias).replace(/^#/, '').split(':')[0];
        if (local) out.push({ roleId: role.id, alias: `#${local}:${serverName}` });
      }
    }
    return out;
  }

  /**
   * Ролевая комната закрыта для requester, если она числится за ролями и ни одной из них у него нет.
   * Одна комната может быть у нескольких ролей (общий чат «Баги» — семья и игроки).
   */
  async function roleRoomClosed(roomId, requester, token) {
    const refs = roleRoomRefs();
    const ids = await Promise.all(refs.map((rr) => resolveRoomId(rr.alias, token)));
    const owners = refs.filter((rr, i) => ids[i] && ids[i] === roomId).map((rr) => rr.roleId);
    if (owners.length === 0) return false;
    const mine = roles.rolesOf(requester);
    return !owners.some((r) => mine.includes(r));
  }

  async function identify(req) {
    const token = extractToken(req);
    if (!token) return null;
    // сбой whoami (сервер недоступен) — ошибка, а не пропуск без проверки
    const user = await whoami(req, token);
    return user ? { user, token } : null;
  }

  async function checkJoin(req, res, roomRef, requester, token) {
    let roomId = roomRef;
    if (typeof roomRef === 'string' && roomRef.startsWith('#')) roomId = await resolveRoomId(roomRef, token);
    if (!roomId || typeof roomId !== 'string' || !roomId.startsWith('!')) {
      return up.passthrough(req, res, log, 'contact upstream error');
    }
    if (roles.rolesOf(requester).includes('admin')) return up.passthrough(req, res, log, 'contact upstream error');
    if (await roleRoomClosed(roomId, requester, token)) return deny(res, 'join', 'role room');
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

  function hasInitialMember(body) {
    return Array.isArray(body.initial_state) && body.initial_state.some((e) => e && typeof e === 'object' && e.type === 'm.room.member');
  }

  function createRoomDeniedForNonAdmin(body) {
    if (body.preset === 'public_chat') return true;
    if (body.visibility === 'public') return true;
    if (Array.isArray(body.initial_state)) {
      for (const e of body.initial_state) {
        if (!e || typeof e !== 'object' || e.type !== 'm.room.join_rules') continue;
        const jr = e.content?.join_rule;
        if (jr !== 'invite' && jr !== 'private') return true;
      }
    }
    return false;
  }

  async function handleCreateRoom(req, res, requester) {
    const parsed = await parseBody(req, res);
    if (!parsed) return;
    const { raw, body } = parsed;
    if (hasInitialMember(body)) return denyCustom(res, 'createRoom', 'initial_member', 'Нельзя создать такую группу');
    if (body.invite_3pid && (!Array.isArray(body.invite_3pid) || body.invite_3pid.length > 0)) {
      return deny(res, 'createRoom', 'invite_3pid');
    }
    const isAdmin = roles.isAdmin(requester);
    if (!isAdmin && createRoomDeniedForNonAdmin(body)) {
      return denyCustom(res, 'createRoom', 'public', 'Нельзя создать такую группу');
    }
    const invites = Array.isArray(body.invite) ? body.invite : [];
    for (const inv of invites) {
      const target = normMxid(inv);
      if (!target || (!isAdmin && !roles.canContact(requester, target))) return deny(res, 'createRoom', 'invite');
    }
    forward(req, res, raw);
  }

  async function handleInvite(req, res, requester) {
    const parsed = await parseBody(req, res);
    if (!parsed) return;
    const { raw, body } = parsed;
    const target = normMxid(body.user_id);
    if (!target) return jsonErr(res, 400, 'M_BAD_JSON', 'bad json');
    if (!roles.isAdmin(requester) && !roles.canContact(requester, target)) return deny(res, 'invite', 'target');
    forward(req, res, raw);
  }

  async function handleMemberState(req, res, requester, token, roomRaw, stateKeyRaw) {
    const parsed = await parseBody(req, res);
    if (!parsed) return;
    const { raw, body } = parsed;
    const stateKey = safeDecode(stateKeyRaw);
    if (stateKey === null) return jsonErr(res, 400, 'M_BAD_JSON', 'bad json');
    const target = normMxid(stateKey);
    const isAdmin = roles.isAdmin(requester);
    if (body.membership === 'invite') {
      if (!target) return jsonErr(res, 400, 'M_BAD_JSON', 'bad json');
      if (!isAdmin && !roles.canContact(requester, target)) return deny(res, 'member_invite', 'target');
      return forward(req, res, raw);
    }
    if (body.membership === 'join' && target === requester && !isAdmin) {
      const roomRef = safeDecode(roomRaw);
      let joinedRoomId = roomRef;
      if (joinedRoomId && joinedRoomId.startsWith('#')) joinedRoomId = await resolveRoomId(joinedRoomId, token);
      if (joinedRoomId && joinedRoomId.startsWith('!')) {
        if (await roleRoomClosed(joinedRoomId, requester, token)) return deny(res, 'member_join', 'role room');
      }
    }
    forward(req, res, raw);
  }

  async function handleJoinRules(req, res, requester) {
    const parsed = await parseBody(req, res);
    if (!parsed) return;
    const { raw, body } = parsed;
    const jr = body.join_rule;
    if (!roles.isAdmin(requester) && jr !== 'invite' && jr !== 'private') {
      return denyCustom(res, 'join_rules', 'public', 'Открывать группы может только админ');
    }
    forward(req, res, raw);
  }

  async function handleUserDirectory(req, res, requester) {
    const raw = await readBody(req, MAX_BODY);
    const isAdmin = roles.isAdmin(requester);
    const sentHeaders = upstreamHeaders(req, raw.length);
    delete sentHeaders['accept-encoding'];
    const upReq = up.open(req, sentHeaders, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('error', up.onUpstreamError(res, log, 'contact upstream error'));
      r.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (r.statusCode < 200 || r.statusCode >= 300) {
          res.writeHead(r.statusCode, { ...resHeaders(r), 'content-length': buf.length });
          return res.end(buf);
        }
        let data;
        try {
          data = JSON.parse(buf.toString('utf8'));
        } catch {
          const out = Buffer.from(JSON.stringify({ results: [], limited: false }));
          const h = { ...resHeaders(r), 'content-type': 'application/json', 'content-length': out.length };
          delete h['transfer-encoding'];
          delete h['content-encoding'];
          res.writeHead(200, h);
          return res.end(out);
        }
        if (!isAdmin && Array.isArray(data.results)) {
          data.results = data.results.filter((u) => roles.canContact(requester, normMxid(u?.user_id)));
        }
        const out = Buffer.from(JSON.stringify(data));
        const h = { ...resHeaders(r), 'content-length': out.length };
        delete h['transfer-encoding'];
        delete h['content-encoding'];
        res.writeHead(r.statusCode, h);
        res.end(out);
      });
    });
    upReq.on('error', up.onUpstreamError(res, log, 'contact upstream error'));
    upReq.end(raw);
  }

  const CREATE_RE = /^\/_matrix\/client\/:v\/createRoom\/?$/;
  const INVITE_RE = /^\/_matrix\/client\/:v\/rooms\/([^/]+)\/invite\/?$/;
  const JOIN_RE = /^\/_matrix\/client\/:v\/(?:rooms\/([^/]+)\/join|join\/([^/]+)|knock\/([^/]+))\/?$/;
  const USERDIR_RE = /^\/_matrix\/client\/:v\/user_directory\/search\/?$/;
  const MEMBER_RE = /^\/_matrix\/client\/:v\/rooms\/([^/]+)\/state\/m\.room\.member\/([^/]+)\/?$/;
  const JOIN_RULES_RE = /^\/_matrix\/client\/:v\/rooms\/([^/]+)\/state\/m\.room\.join_rules(?:\/[^/]+)?\/?$/;
  const ALIAS_STATE_RE = /^\/_matrix\/client\/:v\/rooms\/([^/]+)\/state\/m\.room\.canonical_alias(?:\/[^/]+)?\/?$/;
  const DIR_ROOM_RE = /^\/_matrix\/client\/:v\/directory\/room\/([^/]+)\/?$/;
  const DIR_LIST_RE = /^\/_matrix\/client\/:v\/directory\/list\/room\/([^/]+)\/?$/;
  const LOGIN_RE = /^\/_matrix\/client\/:v\/login\/?$/;

  return async function contactGuard(req, res, url) {
    const rawPath = url?.pathname ?? new URL(req.url, 'http://localhost').pathname;
    const p = normalizePath(rawPath);
    if (LOGIN_RE.test(p)) return false;
    if (!p.startsWith('/_matrix/client/') && p !== '/_matrix/client') return false;

    const method = req.method;
    let m;
    const isGuarded =
      (method === 'POST' && CREATE_RE.test(p)) ||
      (method === 'POST' && INVITE_RE.test(p)) ||
      (method === 'POST' && JOIN_RE.test(p)) ||
      (method === 'POST' && USERDIR_RE.test(p)) ||
      ((method === 'PUT' || method === 'POST') && MEMBER_RE.test(p)) ||
      (method === 'PUT' && JOIN_RULES_RE.test(p)) ||
      (method === 'PUT' && ALIAS_STATE_RE.test(p)) ||
      ((method === 'POST' || method === 'PUT') && DIR_ROOM_RE.test(p)) ||
      (method === 'PUT' && DIR_LIST_RE.test(p));

    if (!isGuarded) {
      up.passthrough(req, res, log, 'contact upstream error');
      return true;
    }

    return await guard(res, async () => {
      const ident = await identify(req);
      if (!ident) return up.passthrough(req, res, log, 'contact upstream error');
      const { user: requester, token } = ident;

      if (method === 'POST' && CREATE_RE.test(p)) return await handleCreateRoom(req, res, requester);
      if (method === 'POST' && INVITE_RE.test(p)) return await handleInvite(req, res, requester);
      if (method === 'POST' && (m = JOIN_RE.exec(p))) return await checkJoin(req, res, safeDecode(m[1] || m[2] || m[3]), requester, token);
      if (method === 'POST' && USERDIR_RE.test(p)) return await handleUserDirectory(req, res, requester);
      if ((method === 'PUT' || method === 'POST') && (m = MEMBER_RE.exec(p))) return await handleMemberState(req, res, requester, token, m[1], m[2]);
      if (method === 'PUT' && JOIN_RULES_RE.test(p)) return await handleJoinRules(req, res, requester);
      if (method === 'PUT' && ALIAS_STATE_RE.test(p)) {
        if (!roles.isAdmin(requester)) return denyCustom(res, 'canonical_alias', 'admin only', 'Нет прав');
        const parsed = await parseBody(req, res);
        if (!parsed) return;
        return forward(req, res, parsed.raw);
      }
      if ((method === 'POST' || method === 'PUT') && DIR_ROOM_RE.test(p)) {
        if (!roles.isAdmin(requester)) return denyCustom(res, 'directory', 'admin only', 'Нет прав');
        const parsed = await parseBody(req, res);
        if (!parsed) return;
        return forward(req, res, parsed.raw);
      }
      if (method === 'PUT' && DIR_LIST_RE.test(p)) {
        if (!roles.isAdmin(requester)) return denyCustom(res, 'directory_list', 'admin only', 'Нет прав');
        const parsed = await parseBody(req, res);
        if (!parsed) return;
        return forward(req, res, parsed.raw);
      }
      return up.passthrough(req, res, log, 'contact upstream error');
    });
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
