// node --test apps/push-gateway/contact-guard.test.mjs
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRoles } from './roles.mjs';
import { createContactGuard } from './contact-guard.mjs';

const TOKENS = {
  tokFam: '@mama:redline.surf',
  tokDad: '@dad:redline.surf',
  tokPlayer: '@steve:redline.surf',
  tokAlex: '@alex:redline.surf',
  tokAdmin: '@admin:redline.surf',
};
const PLAYERS = ['@steve:redline.surf', '@alex:redline.surf'];
const FAMILY = ['@mama:redline.surf', '@dad:redline.surf'];

let hs, gw, base, dir, roles, hsUrl;
let proxyHits = [];

async function call(method, route, body, token, target = base) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const data = typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body);
  const r = await fetch(target + route, { method, headers, body: data });
  return { status: r.status, json: await r.json().catch(() => null) };
}

before(async () => {
  hs = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://gateway');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (u.pathname === '/_matrix/client/v3/account/whoami') {
      return TOKENS[token] ? send(200, { user_id: TOKENS[token] }) : send(401, { errcode: 'M_UNKNOWN_TOKEN' });
    }
    if (u.pathname.startsWith('/_matrix/client/v3/directory/room/')) {
      const alias = decodeURIComponent(u.pathname.slice('/_matrix/client/v3/directory/room/'.length));
      return send(200, { room_id: alias.includes('minecraft') ? '!mc:redline.surf' : '!other:redline.surf' });
    }
    proxyHits.push({ method: req.method, path: u.pathname, raw, auth: !!token });
    if (u.pathname.endsWith('/user_directory/search')) {
      return send(200, {
        results: FAMILY.concat(PLAYERS).map((user_id) => ({ user_id, display_name: user_id })),
        limited: true,
      });
    }
    return send(200, { ok: true });
  });
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));
  hsUrl = `http://127.0.0.1:${hs.address().port}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-guard-test-'));
  roles = createRoles({
    dbPath: path.join(dir, 'roles.db'),
    serverName: 'redline.surf',
    phoneAdmins: ['admin'],
    playersStore: { hasUser: (id) => PLAYERS.includes(id), users: () => PLAYERS },
    familyStore: { users: () => FAMILY },
  });
  const guard = createContactGuard({ homeserverUrl: hsUrl, roles, serverName: 'redline.surf', log: () => {} });
  gw = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway');
    if (await guard(req, res, url)) return;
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

test('createRoom: чужой игрок — 403 и запрос не ушёл на homeserver', async () => {
  proxyHits = [];
  const r = await call('POST', '/_matrix/client/v3/createRoom', { invite: ['@steve:redline.surf'] }, 'tokFam');
  assert.equal(r.status, 403);
  assert.equal(r.json.errcode, 'M_FORBIDDEN');
  assert.equal(r.json.error, 'Этому человеку нельзя написать');
  assert.equal(proxyHits.length, 0);
});

test('createRoom: все приглашения доступны — тело пересылается побайтово', async () => {
  proxyHits = [];
  const raw = '{"name":"группа", "invite":["@dad:redline.surf"]}';
  const r = await call('POST', '/_matrix/client/r0/createRoom', raw, 'tokFam');
  assert.equal(r.status, 200);
  assert.equal(proxyHits.length, 1);
  assert.equal(proxyHits[0].raw, raw);
  const ext = await call('POST', '/_matrix/client/v3/createRoom', { invite_3pid: [{ medium: 'email' }] }, 'tokFam');
  assert.equal(ext.status, 403);
  assert.equal(proxyHits.length, 1);
});

test('invite: проверка цели, админ может пригласить кого угодно', async () => {
  proxyHits = [];
  assert.equal((await call('POST', '/_matrix/client/v3/rooms/!abc:redline.surf/invite', { user_id: '@steve:redline.surf' }, 'tokFam')).status, 403);
  assert.equal((await call('POST', '/_matrix/client/v3/rooms/!abc:redline.surf/invite', { user_id: '@dad:redline.surf' }, 'tokPlayer')).status, 403);
  assert.equal(proxyHits.length, 0);
  assert.equal((await call('POST', '/_matrix/client/v3/rooms/!abc:redline.surf/invite', { user_id: '@alex:redline.surf' }, 'tokPlayer')).status, 200);
  assert.equal((await call('POST', '/_matrix/client/v3/rooms/!abc:redline.surf/invite', { user_id: '@steve:redline.surf' }, 'tokAdmin')).status, 200);
  assert.equal(proxyHits.length, 2);
});

test('join в группу роли: по алиасу и по room id', async () => {
  proxyHits = [];
  const alias = '/_matrix/client/v3/join/%23minecraft%3Aredline.surf';
  const byId = '/_matrix/client/v3/rooms/!mc:redline.surf/join';
  assert.equal((await call('POST', alias, {}, 'tokFam')).status, 403);
  assert.equal((await call('POST', byId, {}, 'tokFam')).status, 403);
  assert.equal(proxyHits.length, 0);
  assert.equal((await call('POST', alias, {}, 'tokPlayer')).status, 200);
  assert.equal((await call('POST', '/_matrix/client/v3/join/%23other%3Aredline.surf', {}, 'tokFam')).status, 200);
  assert.equal((await call('POST', '/_matrix/client/v3/knock/%23other%3Aredline.surf', {}, 'tokFam')).status, 200);
  assert.equal(proxyHits.length, 3);
});

test('user_directory: выдача фильтруется, limited сохраняется, админ видит всех', async () => {
  const route = '/_matrix/client/v3/user_directory/search';
  const fam = await call('POST', route, { search_term: 'a' }, 'tokFam');
  assert.equal(fam.status, 200);
  assert.deepEqual(fam.json.results.map((u) => u.user_id), FAMILY);
  assert.equal(fam.json.limited, true);
  const admin = await call('POST', route, { search_term: 'a' }, 'tokAdmin');
  assert.deepEqual(admin.json.results.map((u) => u.user_id), FAMILY.concat(PLAYERS));
});

test('без токена запрос пересылается без изменений', async () => {
  proxyHits = [];
  const raw = '{"invite":[]}';
  assert.equal((await call('POST', '/_matrix/client/v3/createRoom', raw)).status, 200);
  assert.equal(proxyHits.length, 1);
  assert.equal(proxyHits[0].raw, raw);
  assert.equal(proxyHits[0].auth, false);
});

test('ошибка homeserver при whoami — 502 M_UNKNOWN', async () => {
  const bad = createContactGuard({ homeserverUrl: 'http://127.0.0.1:1', roles, serverName: 'redline.surf', log: () => {} });
  const gw2 = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway');
    if (await bad(req, res, url)) return;
    res.writeHead(404).end('{}');
  });
  await new Promise((r) => gw2.listen(0, '127.0.0.1', r));
  try {
    const r = await call('POST', '/_matrix/client/v3/createRoom', {}, 'tokFam', `http://127.0.0.1:${gw2.address().port}`);
    assert.equal(r.status, 502);
    assert.equal(r.json.errcode, 'M_UNKNOWN');
  } finally {
    await new Promise((r) => gw2.close(r));
  }
});
