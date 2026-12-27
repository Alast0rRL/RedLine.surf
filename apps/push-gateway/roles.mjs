/**
 * Роли и разрешения контактов. SQLite (node:sqlite), синхронно, prepared statements.
 * Роли задают, кому можно писать и в какие комнаты пускать.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const BUILTIN = new Set(['admin', 'family', 'minecraft']);
const ROLE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const USER_RE = /^@[a-z0-9._=/+-]+:[a-z0-9.-]+$/i;

function normMxid(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  return USER_RE.test(v) ? v : null;
}

function parseJsonArray(v, fallback = []) {
  if (typeof v !== 'string') return fallback;
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) ? a : fallback;
  } catch {
    return fallback;
  }
}

export function createRoles({
  dbPath = process.env.ROLES_DB || '/data/roles.db',
  phoneAdmins = (process.env.PHONE_ADMINS ?? 'admin').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
  botUsers = (process.env.BOT_USERS ?? '@mari:redline.surf').split(',').map((x) => x.trim()).filter(Boolean),
  serverName = process.env.SERVER_NAME || 'redline.surf',
  playersStore = null, // { hasUser(userId) } или { users(): string[] }
  familyStore = null,  // { users(): string[] }
  log = () => {},
} = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      contacts TEXT NOT NULL DEFAULT '[]',
      rooms TEXT NOT NULL DEFAULT '[]',
      manage INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS user_roles (
      user_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      PRIMARY KEY (user_id, role_id),
      FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS users_seen (
      user_id TEXT PRIMARY KEY,
      first_seen INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_roles_user ON user_roles(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_roles_role ON user_roles(role_id);
  `);

  const st = {
    roleCount: db.prepare('SELECT COUNT(*) AS n FROM roles'),
    insertRole: db.prepare('INSERT OR IGNORE INTO roles (id,name,color,position,contacts,rooms,manage) VALUES (?,?,?,?,?,?,?)'),
    getRole: db.prepare('SELECT * FROM roles WHERE id = ?'),
    listRoles: db.prepare('SELECT * FROM roles ORDER BY position DESC, id ASC'),
    updateRole: db.prepare('UPDATE roles SET name=?, color=?, position=?, contacts=?, rooms=?, manage=? WHERE id=?'),
    deleteRole: db.prepare('DELETE FROM roles WHERE id = ?'),
    userRoleRows: db.prepare('SELECT role_id FROM user_roles WHERE user_id = ?'),
    hasUserRoles: db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? LIMIT 1'),
    insertUserRole: db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)'),
    deleteUserRoles: db.prepare('DELETE FROM user_roles WHERE user_id = ?'),
    deleteUserRole: db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?'),
    allUserRoles: db.prepare('SELECT user_id, role_id FROM user_roles ORDER BY user_id'),
    seenUpsert: db.prepare('INSERT OR IGNORE INTO users_seen (user_id, first_seen) VALUES (?, ?)'),
    seenAll: db.prepare('SELECT user_id FROM users_seen'),
    adminCount: db.prepare("SELECT COUNT(*) AS n FROM user_roles WHERE role_id = 'admin'"),
  };

  const botSet = new Set(botUsers.map((x) => normMxid(x)).filter(Boolean));
  const adminMxids = phoneAdmins.map((u) => `@${u}:${serverName}`);

  function seed() {
    const n = st.roleCount.get().n;
    if (n > 0) return;
    st.insertRole.run('admin', 'Админ', '#ff2d55', 100, JSON.stringify(['*']), JSON.stringify([]), 1);
    st.insertRole.run('family', 'Семья', '#e11d48', 50, JSON.stringify(['family']), JSON.stringify([]), 0);
    st.insertRole.run('minecraft', 'Minecraft', '#22c55e', 40, JSON.stringify(['minecraft']), JSON.stringify(['minecraft']), 0);
    for (const mxid of adminMxids) {
      st.insertUserRole.run(mxid, 'admin');
      st.insertUserRole.run(mxid, 'family');
      st.insertUserRole.run(mxid, 'minecraft');
    }
    log('info', 'roles seeded');
  }
  seed();

  function migrate() {
    if (familyStore?.users) {
      for (const u of familyStore.users()) {
        const id = normMxid(u);
        if (id && !st.hasUserRoles.get(id)) st.insertUserRole.run(id, 'family');
      }
    }
    if (playersStore?.users) {
      for (const u of playersStore.users()) {
        const id = normMxid(u);
        if (id) st.insertUserRole.run(id, 'minecraft');
      }
    }
  }
  migrate();

  function markSeen(userId) {
    const id = normMxid(userId);
    if (id) st.seenUpsert.run(id, Date.now());
  }

  function playerHas(userId) {
    if (!playersStore) return false;
    if (typeof playersStore.hasUser === 'function') return !!playersStore.hasUser(userId);
    if (typeof playersStore.users === 'function') return playersStore.users().includes(userId);
    return false;
  }

  function rolesOf(userId) {
    if (typeof userId !== 'string' || !USER_RE.test(userId.trim())) return [];
    const id = userId.trim();
    const rows = st.userRoleRows.all(id);
    if (rows.length > 0) return rows.map((r) => r.role_id);
    return playerHas(id) ? ['minecraft'] : ['family'];
  }

  /** Только явно выданная роль: без роли по умолчанию («family» у незнакомых аккаунтов). */
  function hasAssignedRole(userId, roleId) {
    const id = normMxid(userId);
    return !!id && st.userRoleRows.all(id).some((r) => r.role_id === roleId);
  }

  function isAdmin(userId) {
    return rolesOf(userId).includes('admin');
  }

  function roleRow(id) {
    const r = st.getRole.get(id);
    if (!r) return null;
    return { ...r, contacts: parseJsonArray(r.contacts, []), rooms: parseJsonArray(r.rooms, []), manage: !!r.manage };
  }

  function listRoles() {
    return st.listRoles.all().map((r) => ({ ...r, contacts: parseJsonArray(r.contacts, []), rooms: parseJsonArray(r.rooms, []), manage: !!r.manage }));
  }

  function canContact(a, b) {
    const A = normMxid(a);
    const B = normMxid(b);
    if (!A || !B) return false;
    if (A === B) return true;
    const ra = rolesOf(A);
    const rb = rolesOf(B);
    if (isBot(A) || isBot(B)) return true;
    if (ra.includes('admin') || rb.includes('admin')) return true;
    const roleMap = new Map(listRoles().map((r) => [r.id, r]));
    for (const rid of ra) {
      const role = roleMap.get(rid);
      if (!role) continue;
      if (role.contacts.includes('*')) return true;
      for (const c of role.contacts) if (rb.includes(c)) return true;
    }
    return false;
  }

  function setRoles(userId, roleIds) {
    const id = normMxid(userId);
    if (!id) throw Object.assign(new Error('bad user'), { status: 400 });
    if (!Array.isArray(roleIds) || roleIds.length === 0) throw Object.assign(new Error('roles required'), { status: 400 });
    const uniq = [...new Set(roleIds.map(String))];
    for (const rid of uniq) {
      if (!ROLE_ID_RE.test(rid) || !st.getRole.get(rid)) throw Object.assign(new Error(`unknown role: ${rid}`), { status: 400 });
    }
    db.exec('BEGIN');
    try {
      st.deleteUserRoles.run(id);
      for (const rid of uniq) st.insertUserRole.run(id, rid);
      db.exec('COMMIT');
      markSeen(id);
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  function createRole({ id, name, color, position = 0, contacts = [], rooms = [], manage = false }) {
    if (typeof id !== 'string' || !ROLE_ID_RE.test(id)) throw Object.assign(new Error('bad id'), { status: 400 });
    if (typeof name !== 'string' || name.length < 1 || name.length > 32) throw Object.assign(new Error('bad name'), { status: 400 });
    if (typeof color !== 'string' || !COLOR_RE.test(color)) throw Object.assign(new Error('bad color'), { status: 400 });
    if (st.getRole.get(id)) throw Object.assign(new Error('exists'), { status: 409 });
    if (!Array.isArray(contacts) || !Array.isArray(rooms)) throw Object.assign(new Error('bad contacts/rooms'), { status: 400 });
    st.insertRole.run(id, name, color.toLowerCase(), Number(position) | 0, JSON.stringify(contacts.map(String)), JSON.stringify(rooms.map(String)), manage ? 1 : 0);
    return roleRow(id);
  }

  function updateRole(id, patch) {
    const cur = roleRow(id);
    if (!cur) throw Object.assign(new Error('not found'), { status: 404 });
    const next = {
      name: patch.name ?? cur.name,
      color: patch.color ?? cur.color,
      position: patch.position ?? cur.position,
      contacts: patch.contacts ?? cur.contacts,
      rooms: patch.rooms ?? cur.rooms,
      manage: patch.manage ?? cur.manage,
    };
    if (typeof next.name !== 'string' || next.name.length < 1 || next.name.length > 32) throw Object.assign(new Error('bad name'), { status: 400 });
    if (typeof next.color !== 'string' || !COLOR_RE.test(next.color)) throw Object.assign(new Error('bad color'), { status: 400 });
    if (!Array.isArray(next.contacts) || !Array.isArray(next.rooms)) throw Object.assign(new Error('bad contacts/rooms'), { status: 400 });
    st.updateRole.run(next.name, next.color.toLowerCase(), Number(next.position) | 0, JSON.stringify(next.contacts.map(String)), JSON.stringify(next.rooms.map(String)), next.manage ? 1 : 0, id);
    return roleRow(id);
  }

  function deleteRole(id) {
    if (BUILTIN.has(id)) throw Object.assign(new Error('builtin'), { status: 400 });
    const r = st.getRole.get(id);
    if (!r) throw Object.assign(new Error('not found'), { status: 404 });
    st.deleteRole.run(id);
  }

  function allUsers() {
    const map = new Map();
    const ensure = (u) => { const id = normMxid(u); if (id) { if (!map.has(id)) map.set(id, new Set()); } return id; };
    for (const r of st.allUserRoles.all()) { const id = ensure(r.user_id); if (id) map.get(id).add(r.role_id); }
    for (const r of st.seenAll.all()) ensure(r.user_id);
    if (playersStore?.users) for (const u of playersStore.users()) ensure(u);
    if (familyStore?.users) for (const u of familyStore.users()) ensure(u);
    for (const mxid of adminMxids) ensure(mxid);
    for (const [id, set] of map) if (set.size === 0) for (const rid of rolesOf(id)) set.add(rid);
    return [...map.entries()].map(([user_id, set]) => ({ user_id, roles: [...set] })).sort((a, b) => a.user_id.localeCompare(b.user_id));
  }

  function roomsFor(userId) {
    const ids = rolesOf(userId);
    const out = [];
    // в базе — localpart'ы алиасов, клиенту — полные алиасы
    for (const r of listRoles()) {
      if (!ids.includes(r.id)) continue;
      for (const room of r.rooms) {
        const local = String(room).replace(/^#/, '').split(':')[0];
        if (local) out.push(`#${local}:${serverName}`);
      }
    }
    return [...new Set(out)];
  }

  function isBot(userId) {
    const id = normMxid(userId);
    return !!id && botSet.has(id);
  }

  function adminCount() {
    return st.adminCount.get().n;
  }

  function close() { db.close(); }

  return {
    rolesOf, canContact, setRoles, listRoles, createRole, updateRole, deleteRole,
    allUsers, markSeen, roomsFor, isAdmin, hasAssignedRole, isBot, roleRow, adminCount, migrate, BUILTIN, close, dbPath,
  };
}
