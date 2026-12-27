/**
 * HTTP API ролей: /api/roles/*. Только авторизованные, запись — админ.
 */
import { createWhoami, readBody } from './proxy.mjs';

const MAX_BODY = 8 * 1024;
const WRITE_LIMIT = 30;
const WRITE_WINDOW_MS = 60 * 1000;
const MXID_RE = /^@[^:\s]+:[^:\s]+$/;

function decodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Неверный запрос'), { status: 400 });
  }
}

export function createRolesApi({ roles, homeserverUrl, log = () => {}, prefix = '/api/roles/', now = Date.now }) {
  const whoami = createWhoami({ homeserverUrl, now, onUser: (id) => roles.markSeen(id) });
  const writes = new Map();

  function send(res, status, body) {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(raw),
    });
    res.end(raw);
  }

  function handleError(e, res) {
    if (res.headersSent) return res.destroy();
    const status = e.status === 413 ? 413 : e.status || 500;
    send(res, status, {
      errcode: status === 413 ? 'M_TOO_LARGE' : status === 502 ? 'M_UNKNOWN' : 'M_BAD_JSON',
      error: status === 413 ? 'Слишком большой запрос' : status === 401 ? 'Нужен вход' : status === 403 ? 'Нет прав'
        : status === 502 ? 'Сервер недоступен' : e.message || 'server error',
    });
    if (!e.status) log('error', 'roles api failed', { err: String(e?.message).slice(0, 100) });
  }

  function writeAllowed(user) {
    const t = now();
    const hits = (writes.get(user) ?? []).filter((x) => x > t - WRITE_WINDOW_MS);
    if (hits.length >= WRITE_LIMIT) { writes.set(user, hits); return false; }
    hits.push(t);
    writes.set(user, hits);
    return true;
  }



  async function json(req, res) {
    const raw = await readBody(req, MAX_BODY);
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw Object.assign(new Error('bad json'), { status: 400 });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw Object.assign(new Error('bad json'), { status: 400 });
    }
    return body;
  }

  async function auth(req, res) {
    const user = await whoami(req);
    if (!user) throw Object.assign(new Error('Нужен вход'), { status: 401 });
    return user;
  }

  async function handle(req, res, url) {
    const p = url.pathname.slice(prefix.length).replace(/\/+$/, '');
    const user = await auth(req, res);
    const admin = roles.isAdmin(user);

    if (req.method === 'GET' && p === '') return send(res, 200, { roles: roles.listRoles() });
    if (req.method === 'GET' && p === 'me') {
      return send(res, 200, {
        roles: roles.rolesOf(user).filter((r) => r !== '*bot'),
        rooms: roles.roomsFor(user),
        admin,
      });
    }
    // Принимать ли личный чат без вопроса. Приглашённый — всегда тот, чей токен, а не из запроса.
    if (req.method === 'GET' && p === 'auto-accept') {
      const inviter = url.searchParams.get('inviter') ?? '';
      const accept = MXID_RE.test(inviter) && inviter !== user && (
        roles.hasAssignedRole(inviter, 'admin') ||
        (roles.hasAssignedRole(inviter, 'family') && roles.hasAssignedRole(user, 'family'))
      );
      return send(res, 200, { accept });
    }
    if (req.method === 'GET' && p === 'users') {
      const ids = (url.searchParams.get('ids') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      if (ids.length > 200) throw Object.assign(new Error('too many ids'), { status: 400 });
      const out = {};
      for (const id of ids) if (MXID_RE.test(id)) out[id] = roles.rolesOf(id).filter((r) => r !== '*bot');
      return send(res, 200, { users: out });
    }
    if (req.method === 'GET' && p === 'all') {
      if (!admin) throw Object.assign(new Error('Нет прав'), { status: 403 });
      return send(res, 200, { users: roles.allUsers() });
    }

    if (req.method === 'PUT' && p.startsWith('user/')) {
      if (!roles.isAdmin(user)) throw Object.assign(new Error('Нет прав'), { status: 403 });
      const target = decodeParam(p.slice('user/'.length));
      if (!MXID_RE.test(target)) throw Object.assign(new Error('Неверный запрос'), { status: 400 });
      const body = await json(req, res);
      const next = body.roles;
      if (!Array.isArray(next)) throw Object.assign(new Error('Неверный запрос'), { status: 400 });
      const targetRoles = roles.rolesOf(target);
      const hadAdmin = targetRoles.includes('admin');
      const willHaveAdmin = next.includes('admin');
      if (hadAdmin && !willHaveAdmin) {
        if (target === user) throw Object.assign(new Error('Нельзя снять свою роль админа'), { status: 403 });
        if (roles.adminCount() <= 1) throw Object.assign(new Error('Нельзя снять роль админа с последнего админа'), { status: 403 });
      }
      if (!writeAllowed(user)) throw Object.assign(new Error('Слишком много изменений'), { status: 429 });
      roles.setRoles(target, next);
      log('info', 'roles user updated');
      return send(res, 200, { user: target, roles: roles.rolesOf(target) });
    }

    if (req.method === 'POST' && p === '') {
      if (!admin) throw Object.assign(new Error('Нет прав'), { status: 403 });
      const body = await json(req, res);
      if (!writeAllowed(user)) throw Object.assign(new Error('Слишком много изменений'), { status: 429 });
      const role = roles.createRole(body);
      return send(res, 200, { role });
    }
    if (req.method === 'PUT' && p && !p.includes('/')) {
      if (!admin) throw Object.assign(new Error('Нет прав'), { status: 403 });
      const id = decodeParam(p);
      const body = await json(req, res);
      if (!writeAllowed(user)) throw Object.assign(new Error('Слишком много изменений'), { status: 429 });
      return send(res, 200, { role: roles.updateRole(id, body) });
    }
    if (req.method === 'DELETE' && p && !p.includes('/')) {
      if (!admin) throw Object.assign(new Error('Нет прав'), { status: 403 });
      const id = decodeParam(p);
      if (!writeAllowed(user)) throw Object.assign(new Error('Слишком много изменений'), { status: 429 });
      roles.deleteRole(id);
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { errcode: 'M_NOT_FOUND', error: 'not found' });
  }

  return async function rolesApi(req, res, url) {
    if (!url.pathname.startsWith(prefix)) return false;
    try {
      await handle(req, res, url);
    } catch (e) {
      handleError(e, res);
    }
    return true;
  };
}
