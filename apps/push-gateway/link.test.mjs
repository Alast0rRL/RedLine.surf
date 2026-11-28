// node --test apps/push-gateway/link.test.mjs — старая связка убрана, игроки регистрируются на основной homeserver
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createPhoneApi } from './phone.mjs';
import { createRoles } from './roles.mjs';

const TOKENS = { tokMama: '@mama:redline.surf', tokAdmin: '@admin:redline.surf' };
const SECRET = 'family-secret-token';
const PASSWORD = 'c'.repeat(64);
const KEY = 'd'.repeat(32);
const proof = (pin, id, salt) => crypto.pbkdf2Sync(pin, salt + id, 1000, 32, 'sha256').toString('hex');
const nickProof = (pin, nick) => proof(pin, nick, 'redline-login-v1\n');

let hs, gw, base, dir, roles;
const hsCalls = [];
const registrations = [];

async function call(method, route, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + route, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
}

before(async () => {
  hs = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://gateway');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    hsCalls.push(u.pathname);
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (u.pathname === '/_matrix/client/v3/account/whoami') {
      return TOKENS[token] ? send(200, { user_id: TOKENS[token] }) : send(401, { errcode: 'M_UNKNOWN_TOKEN' });
    }
    if (u.pathname === '/_matrix/client/v3/register') {
      const body = JSON.parse(raw || '{}');
      if (body.auth) {
        if (body.auth.token !== SECRET) return send(403, { errcode: 'M_FORBIDDEN' });
        if (registrations.includes(body.username)) return send(409, { errcode: 'M_USER_IN_USE' });
        registrations.push(body.username);
        TOKENS['tok-reg-' + body.username] = `@${body.username}:redline.surf`;
        return send(200, {
          access_token: 'tok-reg-' + body.username,
          user_id: `@${body.username}:redline.surf`,
          device_id: 'dev-' + body.username,
        });
      }
      return send(401, { session: 'uiaa-session', flows: [{ stages: ['m.login.registration_token'] }] });
    }
    if (u.pathname.startsWith('/_matrix/client/v3/profile/') || u.pathname.startsWith('/_matrix/client/v3/join/')) return send(200, {});
    if (u.pathname.startsWith('/_matrix/client/v3/directory/room/')) return send(200, { room_id: '!mc:redline.surf' });
    return send(200, {});
  });
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));
  const hsUrl = `http://127.0.0.1:${hs.address().port}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'players-test-'));
  const log = () => undefined;
  const fam = createPhoneApi({ dbPath: path.join(dir, 'phones.json'), homeserverUrl: hsUrl, log });
  let mc;
  roles = createRoles({
    dbPath: path.join(dir, 'roles.db'),
    serverName: 'redline.surf',
    phoneAdmins: ['admin'],
    familyStore: fam.store,
    playersStore: { hasUser: (id) => !!mc?.store?.hasUser(id), users: () => mc?.store?.users() ?? [] },
  });
  fam.setRoles(roles);
  mc = createPhoneApi({
    dbPath: path.join(dir, 'players.json'),
    homeserverUrl: hsUrl,
    log,
    mode: 'login',
    prefix: '/mc/api/phone/',
    registrationToken: SECRET,
    roles,
    familyStore: fam.store,
    serverName: 'redline.surf',
  });
  gw = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway');
    if (await fam(req, res, url)) return;
    if (await mc(req, res, url)) return;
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

test('старые маршруты связки и ролей убраны', async () => {
  assert.equal((await call('PUT', '/api/phone/link', { login: 'steve' }, 'tokMama')).status, 404);
  assert.equal((await call('GET', '/api/phone/roles', undefined, 'tokAdmin')).status, 404);
  assert.equal((await call('PUT', '/mc/api/phone/link', { login: 'steve' }, 'tokMama')).status, 404);
  assert.equal((await call('GET', '/mc/api/phone/roles', undefined, 'tokAdmin')).status, 404);
});

test('регистрация игрока: роль minecraft и вход в общую группу', async () => {
  hsCalls.length = 0;
  const r = await call('POST', '/mc/api/phone/register', {
    login: 'steve', name: 'Steve', password: PASSWORD, proof: nickProof('9999', 'steve'), key: KEY,
  });
  assert.equal(r.status, 200);
  assert.deepEqual(roles.rolesOf('@steve:redline.surf'), ['minecraft']);
  assert.ok(hsCalls.includes('/_matrix/client/v3/join/%23minecraft%3Aredline.surf'));
  const login = await call('POST', '/mc/api/phone/login', { login: 'steve', proof: nickProof('9999', 'steve') });
  assert.equal(login.status, 200);
  assert.equal(login.json.linked, undefined);
});

test('ник семьи не отдать игроку', async () => {
  assert.equal((await call('PUT', '/api/phone/bind', {
    login: 'mama', proof: nickProof('1111', 'mama'), key: KEY,
  }, 'tokMama')).status, 200);
  const before = registrations.length;
  const r = await call('POST', '/mc/api/phone/register', {
    login: 'mama', name: 'mama', password: PASSWORD, proof: nickProof('2222', 'mama'), key: KEY,
  });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /уже занят/);
  assert.equal(registrations.length, before);
  assert.deepEqual(roles.rolesOf('@mama:redline.surf'), ['family']);
});
