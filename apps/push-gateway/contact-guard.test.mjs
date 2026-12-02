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
let dirSearchMode = 'json';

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
      const id = alias.includes('minecraft') ? '!mc:redline.surf' : alias.includes('bugs') ? '!bugs:redline.surf' : '!other:redline.surf';
      return send(200, { room_id: id });
    }
    proxyHits.push({ method: req.method, path: u.pathname, raw, auth: !!token });
    if (u.pathname.endsWith('/user_directory/search')) {
      if (dirSearchMode === 'gzip') {
        const buf = Buffer.from('not-json', 'utf8');
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        return res.end(buf);
      }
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

test('query access_token invite is checked', async () => {
  proxyHits = [];
  const r = await fetch(`${base}/_matrix/client/v3/rooms/!abc:redline.surf/invite?access_token=tokFam`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: '@steve:redline.surf' }),
  });
  assert.equal(r.status, 403);
  assert.equal(proxyHits.length, 0);
});

test('state member invite forbidden', async () => {
  proxyHits = [];
  const r = await call('PUT', '/_matrix/client/v3/rooms/!abc:redline.surf/state/m.room.member/%40steve%3Aredline.surf', { membership: 'invite' }, 'tokFam');
  assert.equal(r.status, 403);
  assert.equal(proxyHits.length, 0);
});

test('state member join self to role room forbidden', async () => {
  proxyHits = [];
  const r = await call('PUT', '/_matrix/client/v3/rooms/!mc:redline.surf/state/m.room.member/%40mama%3Aredline.surf', { membership: 'join' }, 'tokFam');
  assert.equal(r.status, 403);
  assert.equal(proxyHits.length, 0);
});

test('room shared by several roles: anyone with one of them may join', async () => {
  const fam = roles.roleRow('family');
  const mc = roles.roleRow('minecraft');
  roles.updateRole('family', { rooms: [...fam.rooms, 'bugs'] });
  roles.updateRole('minecraft', { rooms: [...mc.rooms, 'bugs'] });
  try {
    proxyHits = [];
    const fam1 = await call('PUT', '/_matrix/client/v3/rooms/!bugs:redline.surf/state/m.room.member/%40mama%3Aredline.surf', { membership: 'join' }, 'tokFam');
    assert.equal(fam1.status, 200);
    const pl = await call('PUT', '/_matrix/client/v3/rooms/!bugs:redline.surf/state/m.room.member/%40steve%3Aredline.surf', { membership: 'join' }, 'tokPlayer');
    assert.equal(pl.status, 200);
    // чисто ролевая комната minecraft для семьи по-прежнему закрыта
    const famMc = await call('PUT', '/_matrix/client/v3/rooms/!mc:redline.surf/state/m.room.member/%40mama%3Aredline.surf', { membership: 'join' }, 'tokFam');
    assert.equal(famMc.status, 403);
  } finally {
    roles.updateRole('family', { rooms: fam.rooms });
    roles.updateRole('minecraft', { rooms: mc.rooms });
  }
});

test('createRoom initial_state member -> 403', async () => {
  proxyHits = [];
  const r = await call('POST', '/_matrix/client/v3/createRoom', { initial_state: [{ type: 'm.room.member', content: { membership: 'invite' } }] }, 'tokFam');
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'Нельзя создать такую группу');
  assert.equal(proxyHits.length, 0);
});

test('createRoom public_chat/visibility public by non-admin -> 403 and by admin -> forwarded', async () => {
  proxyHits = [];
  const pub = { preset: 'public_chat', invite: [] };
  assert.equal((await call('POST', '/_matrix/client/v3/createRoom', pub, 'tokFam')).status, 403);
  assert.equal((await call('POST', '/_matrix/client/v3/createRoom', { visibility: 'public' }, 'tokFam')).status, 403);
  assert.equal(proxyHits.length, 0);
  assert.equal((await call('POST', '/_matrix/client/v3/createRoom', pub, 'tokAdmin')).status, 200);
  assert.equal(proxyHits.length, 1);
});

test('join_rules public by non-admin -> 403', async () => {
  proxyHits = [];
  const r = await call('PUT', '/_matrix/client/v3/rooms/!abc:redline.surf/state/m.room.join_rules/', { join_rule: 'public' }, 'tokFam');
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'Открывать группы может только админ');
  assert.equal(proxyHits.length, 0);
});

test('canonical_alias publish -> 403', async () => {
  proxyHits = [];
  const r = await call('PUT', '/_matrix/client/v3/rooms/!abc:redline.surf/state/m.room.canonical_alias/', { alias: '#x:redline.surf' }, 'tokFam');
  assert.equal(r.status, 403);
  assert.equal(proxyHits.length, 0);
});

test('directory room publish POST/PUT -> 403', async () => {
  proxyHits = [];
  assert.equal((await call('PUT', '/_matrix/client/v3/directory/room/%23x%3Aredline.surf', { room_id: '!abc:redline.surf' }, 'tokFam')).status, 403);
  assert.equal((await call('POST', '/_matrix/client/v3/directory/room/%23x%3Aredline.surf', { room_id: '!abc:redline.surf' }, 'tokFam')).status, 403);
  assert.equal(proxyHits.length, 0);
});

test('directory/list publish -> 403', async () => {
  proxyHits = [];
  const r = await call('PUT', '/_matrix/client/v3/directory/list/room/!abc:redline.surf', { visibility: 'public' }, 'tokFam');
  assert.equal(r.status, 403);
  assert.equal(proxyHits.length, 0);
});

test('double/trailing slash createRoom still checked', async () => {
  proxyHits = [];
  const r = await call('POST', '/_matrix/client/v3//createRoom/', { invite: ['@steve:redline.surf'] }, 'tokFam');
  assert.equal(r.status, 403);
  assert.equal(proxyHits.length, 0);
});

test('unguarded PUT streams through with original path/query and identical body', async () => {
  proxyHits = [];
  const raw = '{"typing":true}';
  const r = await fetch(`${base}/_matrix/client/v3/rooms/!abc:redline.surf/typing/%40mama%3Aredline.surf?x=1`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer tokFam' },
    body: raw,
  });
  assert.equal(r.status, 200);
  assert.equal(proxyHits.length, 1);
  assert.equal(proxyHits[0].method, 'PUT');
  assert.equal(proxyHits[0].path, '/_matrix/client/v3/rooms/!abc:redline.surf/typing/%40mama%3Aredline.surf');
  assert.equal(proxyHits[0].raw, raw);
});

test('gzip/unparseable directory search -> 200 empty results', async () => {
  dirSearchMode = 'gzip';
  proxyHits = [];
  const r = await call('POST', '/_matrix/client/v3/user_directory/search', { search_term: 'a' }, 'tokFam');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { results: [], limited: false });
  dirSearchMode = 'json';
});

test('login path is not handled by contactGuard (returns false)', async () => {
  const guard = createContactGuard({ homeserverUrl: hsUrl, roles, serverName: 'redline.surf', log: () => {} });
  const req = { method: 'POST', url: '/_matrix/client/v3/login', headers: {} };
  const res = { headersSent: false };
  const handled = await guard(req, res, new URL(req.url, 'http://localhost'));
  assert.equal(handled, false);
});

test('закодированный id комнаты и %2F в сегменте не уводят join мимо проверки', async () => {
  proxyHits = [];
  // id целиком в %-кодировке — раскодируется только сам сегмент
  assert.equal((await call('POST', '/_matrix/client/v3/rooms/%21mc%3Aredline.surf/join', {}, 'tokFam')).status, 403);
  // %2F внутри сегмента не дробит путь: запрос всё равно попадает под правило join
  assert.equal((await call('POST', '/_matrix/client/v3/join/%23minecraft%3Aredline.surf%2Fx', {}, 'tokPlayer')).status, 200);
  assert.equal(proxyHits.length, 1);
});
