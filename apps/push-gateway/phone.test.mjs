// node --test apps/push-gateway/phone.test.mjs
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKENS = { tokA: '@alice.0123456789ab:test', tokB: '@bob.0123456789cd:test', tokAdmin: '@admin:test' };
const KEY_A = 'a'.repeat(32);
const KEY_B = 'b'.repeat(32);

let hs, gw, base, dir, dbFile, port;

const proof = (pin, phone) =>
  crypto.pbkdf2Sync(pin, 'redline-phone-v1\n' + phone, 1000, 32, 'sha256').toString('hex');

async function call(method, route, body, token, ip) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (ip) headers['x-real-ip'] = ip;
  const r = await fetch(base + route, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
}

before(async () => {
  hs = http.createServer((req, res) => {
    const t = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (req.url === '/_matrix/client/v3/account/whoami' && TOKENS[t]) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ user_id: TOKENS[t] }));
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"errcode":"M_UNKNOWN_TOKEN"}');
  });
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));

  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-test-'));
  dbFile = path.join(dir, 'phones.json');
  port = 18000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  gw = spawn(process.execPath, [path.join(here, 'server.mjs')], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      PHONE_ONLY: '1',
      PHONE_DB: dbFile,
      ROLES_DB: path.join(dir, 'roles.db'),
      PLAYERS_DB: path.join(dir, 'players.json'),
      HOMESERVER_INTERNAL_URL: `http://127.0.0.1:${hs.address().port}`,
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/health')).ok) return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('gateway did not start');
});

after(async () => {
  if (gw && gw.exitCode === null && gw.signalCode === null) {
    const exited = new Promise((r) => gw.once('exit', r));
    gw.kill();
    await exited;
  }
  hs?.close();
  // Windows держит файл базы ещё несколько миллисекунд после выхода процесса
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

const PHONE_A = '+7 (900) 111-22-33';
const NORM_A = '79001112233';

test('bind requires a valid token', async () => {
  const body = { phone: PHONE_A, proof: proof('123456', NORM_A), key: KEY_A };
  assert.equal((await call('PUT', '/api/phone/bind', body)).status, 401);
  assert.equal((await call('PUT', '/api/phone/bind', body, 'bad')).status, 401);
  const ok = await call('PUT', '/api/phone/bind', body, 'tokA');
  assert.equal(ok.status, 200);
  assert.equal(ok.json.mask, '+7 *** ***-**-33');
  assert.equal((await call('GET', '/api/phone/bind', null, 'tokA')).json.mask, '+7 *** ***-**-33');
  assert.equal((await call('GET', '/api/phone/bind', null, 'tokB')).json.mask, null);
});

test('login ok (phone formats are normalised)', async () => {
  const r = await call('POST', '/api/phone/login', { phone: '8 900 111 22 33', proof: proof('123456', NORM_A) });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { user: 'alice.0123456789ab', key: KEY_A });
});

test('wrong proof and unknown phone give the same 401', async () => {
  const wrong = await call('POST', '/api/phone/login', { phone: PHONE_A, proof: proof('000000', NORM_A) });
  const unknown = await call('POST', '/api/phone/login', { phone: '79990000000', proof: proof('123456', '79990000000') });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(wrong.json, unknown.json);
});

test('lockout after 5 wrong attempts', async () => {
  const ip = '10.0.0.5';
  let last;
  for (let i = 0; i < 5; i++) {
    last = await call('POST', '/api/phone/login', { phone: PHONE_A, proof: proof('00000' + i, NORM_A) }, null, ip);
  }
  assert.equal(last.status, 429);
  // даже верный PIN теперь не пускает
  const r = await call('POST', '/api/phone/login', { phone: PHONE_A, proof: proof('123456', NORM_A) }, null, ip);
  assert.equal(r.status, 429);
});

test('phone bound to another user gives 409', async () => {
  const r = await call('PUT', '/api/phone/bind', { phone: PHONE_A, proof: proof('654321', NORM_A), key: KEY_B }, 'tokB');
  assert.equal(r.status, 409);
});

test('rebind replaces the old record', async () => {
  const phone2 = '79005556677';
  const r = await call('PUT', '/api/phone/bind', { phone: phone2, proof: proof('111111', phone2), key: KEY_A }, 'tokA');
  assert.equal(r.status, 200);
  const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  assert.equal(Object.values(db).filter((x) => x.user === 'alice.0123456789ab').length, 1);
  // старый номер освободился: Боб может его занять
  const b = await call('PUT', '/api/phone/bind', { phone: PHONE_A, proof: proof('654321', NORM_A), key: KEY_B }, 'tokB');
  assert.equal(b.status, 200);
  const ok = await call('POST', '/api/phone/login', { phone: phone2, proof: proof('111111', phone2) }, null, '10.0.0.6');
  assert.equal(ok.status, 200);
  assert.equal(ok.json.key, KEY_A);
});

test('db file has no phone, proof or key in clear', () => {
  const raw = fs.readFileSync(dbFile, 'utf8');
  for (const needle of ['79001112233', '79005556677', KEY_A, KEY_B, proof('123456', NORM_A), proof('111111', '79005556677')]) {
    assert.ok(!raw.includes(needle), `leaked: ${needle.slice(0, 6)}`);
  }
});

test('unbind removes own record', async () => {
  await call('DELETE', '/api/phone/bind', null, 'tokB');
  assert.equal((await call('GET', '/api/phone/bind', null, 'tokB')).json.mask, null);
});

test('admin removes a phone binding; non-admin gets 403; number can be rebound', async () => {
  const phone = '79003334455';
  const target = encodeURIComponent('@bob.0123456789cd:test');
  const put = await call('PUT', '/api/phone/bind', { phone, proof: proof('222222', phone), key: KEY_B }, 'tokB');
  assert.equal(put.status, 200);
  assert.equal((await call('DELETE', `/api/phone/user/${target}`)).status, 401);
  assert.equal((await call('DELETE', `/api/phone/user/${target}`, null, 'tokA')).status, 403);
  assert.equal((await call('GET', '/api/phone/bind', null, 'tokB')).json.mask, '+7 *** ***-**-55');
  const ok = await call('DELETE', `/api/phone/user/${target}`, null, 'tokAdmin');
  assert.equal(ok.status, 200);
  assert.equal(ok.json.removed, true);
  assert.equal((await call('DELETE', `/api/phone/user/${target}`, null, 'tokAdmin')).json.removed, false);
  assert.equal((await call('GET', '/api/phone/bind', null, 'tokB')).json.mask, null);
  // номер свободен
  const again = await call('PUT', '/api/phone/bind', { phone, proof: proof('333333', phone), key: KEY_A }, 'tokA');
  assert.equal(again.status, 200);
});

test('admin sets a new PIN: login by login and new PIN, old phone record gone; players untouched', async () => {
  const user = 'bob.0123456789cd';
  const phone = '79005556677';
  assert.equal((await call('PUT', '/api/phone/bind', { phone, proof: proof('111111', phone), key: KEY_B }, 'tokB')).status, 200);
  const body = { user: `@${user}:test`, proof: proof('4321', user), key: KEY_A, name: 'Боб' };
  assert.equal((await call('POST', '/api/phone/admin-pin', body)).status, 401);
  assert.equal((await call('POST', '/api/phone/admin-pin', body, 'tokA')).status, 403);
  assert.equal((await call('POST', '/mc/api/phone/admin-pin', body, 'tokAdmin')).json.updated, false);
  const ok = await call('POST', '/api/phone/admin-pin', body, 'tokAdmin');
  assert.equal(ok.status, 200);
  assert.equal(ok.json.updated, true);
  const login = await call('POST', '/api/phone/login', { login: user, proof: proof('4321', user) }, null, '10.9.9.1');
  assert.equal(login.status, 200);
  assert.equal(login.json.key, KEY_A);
  assert.equal(login.json.user, user);
  const oldPhone = await call('POST', '/api/phone/login', { phone, proof: proof('111111', phone) }, null, '10.9.9.2');
  assert.equal(oldPhone.status, 401);
});

test('admin sees how each person logs in: phone mask or login', async () => {
  const phone = '79007778899';
  assert.equal((await call('PUT', '/api/phone/bind', { phone, proof: proof('5555', phone), key: KEY_A }, 'tokA')).status, 200);
  assert.equal((await call('GET', '/api/phone/logins', null, 'tokA')).status, 403);
  const r = await call('GET', '/api/phone/logins', null, 'tokAdmin');
  assert.equal(r.status, 200);
  const a = r.json.logins.find((l) => l.user === 'alice.0123456789ab');
  assert.deepEqual(a, { user: 'alice.0123456789ab', via: 'phone', mask: '+7 *** ***-**-99' });
  const b = r.json.logins.find((l) => l.user === 'bob.0123456789cd');
  assert.deepEqual(b, { user: 'bob.0123456789cd', via: 'login', mask: 'bob.0123456789cd' });
});
