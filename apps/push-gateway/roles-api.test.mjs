// node --test apps/push-gateway/roles-api.test.mjs
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRoles } from './roles.mjs';
import { createRolesApi } from './roles-api.mjs';

const TOKENS = { tokUser: '@mama:redline.surf', tokDad: '@dad:redline.surf', tokAdmin: '@admin:redline.surf' };
let hs, gw, base, dir, roles;

async function call(method, route, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const data = typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body);
  const r = await fetch(base + route, { method, headers, body: data });
  return { status: r.status, json: await r.json().catch(() => null) };
}

before(async () => {
  hs = http.createServer((req, res) => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    res.writeHead(TOKENS[token] ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(TOKENS[token] ? { user_id: TOKENS[token] } : { errcode: 'M_UNKNOWN_TOKEN' }));
  });
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-api-test-'));
  roles = createRoles({
    dbPath: path.join(dir, 'roles.db'),
    serverName: 'redline.surf',
    phoneAdmins: ['admin'],
    playersStore: { hasUser: (id) => id === '@steve:redline.surf', users: () => ['@steve:redline.surf'] },
  });
  const api = createRolesApi({ roles, homeserverUrl: `http://127.0.0.1:${hs.address().port}` });
  gw = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway');
    if (await api(req, res, url)) return;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${gw.address().port}`;
});

after(() => {
  gw?.close();
  hs?.close();
  roles?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('чтение ролей доступно каждому авторизованному', async () => {
  assert.equal((await call('GET', '/api/roles/')).status, 401);
  const list = await call('GET', '/api/roles/', undefined, 'tokUser');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.roles.map((r) => r.id), ['admin', 'family', 'minecraft']);
  const me = await call('GET', '/api/roles/me', undefined, 'tokUser');
  assert.deepEqual(me.json, { roles: ['family'], rooms: [], admin: false });
  const admin = await call('GET', '/api/roles/me', undefined, 'tokAdmin');
  assert.deepEqual(admin.json.roles, ['admin', 'family', 'minecraft']);
  assert.deepEqual(admin.json.rooms, ['#minecraft:redline.surf']);
  assert.equal(admin.json.admin, true);
  const users = await call('GET', '/api/roles/users?ids=@mama:redline.surf,@steve:redline.surf', undefined, 'tokUser');
  assert.deepEqual(users.json.users, { '@mama:redline.surf': ['family'], '@steve:redline.surf': ['minecraft'] });
});

test('все пользователи — только админу', async () => {
  assert.equal((await call('GET', '/api/roles/all', undefined, 'tokUser')).status, 403);
  const all = await call('GET', '/api/roles/all', undefined, 'tokAdmin');
  assert.equal(all.status, 200);
  assert.ok(all.json.users.some((u) => u.user_id === '@mama:redline.surf'));
});

test('роли пользователя меняет только manage, свою админскую роль снять нельзя', async () => {
  const put = '/api/roles/user/@mama:redline.surf';
  assert.equal((await call('PUT', put, { roles: ['minecraft'] }, 'tokUser')).status, 403);
  const ok = await call('PUT', put, { roles: ['minecraft'] }, 'tokAdmin');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.roles, ['minecraft']);
  const self = await call('PUT', '/api/roles/user/@admin:redline.surf', { roles: ['family'] }, 'tokAdmin');
  assert.equal(self.status, 403);
  assert.ok(roles.rolesOf('@admin:redline.surf').includes('admin'));
  const bad = await call('PUT', put, { roles: ['nope'] }, 'tokAdmin');
  assert.equal(bad.status, 400);
});

test('создание/изменение/удаление роли — только админ', async () => {
  const create = { id: 'clan', name: 'Клан', color: '#123abc', contacts: ['minecraft'], rooms: ['clan'] };
  assert.equal((await call('POST', '/api/roles/', create, 'tokUser')).status, 403);
  assert.equal((await call('POST', '/api/roles/', create, 'tokAdmin')).status, 200);
  assert.equal((await call('PUT', '/api/roles/clan', { name: 'Клан 2' }, 'tokDad')).status, 403);
  const upd = await call('PUT', '/api/roles/clan', { name: 'Клан 2' }, 'tokAdmin');
  assert.equal(upd.status, 200);
  assert.equal(upd.json.role.name, 'Клан 2');
  assert.equal((await call('DELETE', '/api/roles/admin', undefined, 'tokAdmin')).status, 400);
  assert.equal((await call('DELETE', '/api/roles/clan', undefined, 'tokAdmin')).status, 200);
  assert.equal((await call('POST', '/api/roles/', { id: 'BAD', name: 'x', color: '#123abc' }, 'tokAdmin')).status, 400);
  assert.equal((await call('POST', '/api/roles/', { id: 'ok', name: '', color: '#123abc' }, 'tokAdmin')).status, 400);
  assert.equal((await call('POST', '/api/roles/', { id: 'ok', name: 'x', color: 'red' }, 'tokAdmin')).status, 400);
});

test('тело запроса: больше 8 КБ — 413', async () => {
  const big = JSON.stringify({ roles: ['x'.repeat(9000)] });
  const r = await call('PUT', '/api/roles/user/@mama:redline.surf', big, 'tokAdmin');
  assert.equal(r.status, 413);
});

test('manager-role non-admin PUT user -> 403', async () => {
  roles.createRole({ id: 'mgr', name: 'Mgr', color: '#112233', contacts: [], rooms: [], manage: true });
  roles.setRoles('@dad:redline.surf', ['family', 'mgr']);
  const r = await call('PUT', '/api/roles/user/@mama:redline.surf', { roles: ['minecraft'] }, 'tokDad');
  assert.equal(r.status, 403);
});

test('removing admin from last admin -> 403 (and removing from one of two admins succeeds)', async () => {
  roles.setRoles('@dad:redline.surf', ['admin', 'family']);
  const ok = await call('PUT', '/api/roles/user/@dad:redline.surf', { roles: ['family'] }, 'tokAdmin');
  assert.equal(ok.status, 200);
  const last = await call('PUT', '/api/roles/user/@admin:redline.surf', { roles: ['family'] }, 'tokAdmin');
  assert.equal(last.status, 403);
});

test('auto-accept: админ — всем, семья — только между выданными ролями', async () => {
  const ask = async (inviter, token) =>
    (await call('GET', `/api/roles/auto-accept?inviter=${encodeURIComponent(inviter)}`, undefined, token)).json.accept;
  assert.equal((await call('GET', '/api/roles/auto-accept?inviter=@admin:redline.surf')).status, 401);
  assert.equal(await ask('@admin:redline.surf', 'tokUser'), true);
  // роли по умолчанию не считаются
  assert.equal(await ask('@dad:redline.surf', 'tokUser'), false);
  roles.setRoles('@dad:redline.surf', ['family']);
  assert.equal(await ask('@dad:redline.surf', 'tokUser'), false);
  roles.setRoles('@mama:redline.surf', ['family']);
  assert.equal(await ask('@dad:redline.surf', 'tokUser'), true);
  assert.equal(await ask('@mama:redline.surf', 'tokUser'), false);
  assert.equal(await ask('@steve:redline.surf', 'tokUser'), false);
  assert.equal(await ask('мусор', 'tokUser'), false);
});
