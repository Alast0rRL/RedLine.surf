import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('роли: владелец — везде, семья — только Home, остальные — никуда', async (t) => {
  // подставной чат: кто входит и какие у него роли, решает номер
  const accounts = { '79000000001': { user: 'admin' }, '79000000002': { user: 'mama', roles: ['family'] }, '79000000003': { user: 'player' } };
  const chat = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const acc = accounts[body.phone];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(acc ?? { salt: crypto.randomBytes(16).toString('base64'), iterations: 1000 }));
    });
  });
  await new Promise((r) => chat.listen(0, '127.0.0.1', r));
  t.after(() => chat.close());

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlid-'));
  const port = 20000 + crypto.randomInt(20000);
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, ALLOWED_USERS: 'admin', HOOK_TOKEN_FILE: '', DISABLE_2FA: '1', CHAT_URL: `http://127.0.0.1:${chat.address().port}` },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => { child.kill(); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    child.on('exit', (c) => reject(new Error(`server exit ${c}`)));
  });
  const base = `http://127.0.0.1:${port}/auth/api/`;
  const login = async (phone) => {
    const res = await fetch(base + 'login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-home': '1' }, body: JSON.stringify({ login: phone, pin: '1234' }) });
    return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const verify = async (cookie, host) => (await fetch(base + 'verify', { redirect: 'manual', headers: { cookie, ...(host ? { 'x-forwarded-host': host } : {}) } })).status;

  const admin = await login('79000000001');
  const mama = await login('79000000002');
  assert.equal(admin.status, 200);
  assert.equal(mama.status, 200);
  assert.equal((await login('79000000003')).status, 403);

  for (const host of ['home.redline.surf', 'redhead.redline.surf', 'dockge.home.redline.surf', 'dvai.home.redline.surf', undefined]) {
    assert.equal(await verify(admin.cookie, host), 200, `admin ${host}`);
  }
  assert.equal(await verify(mama.cookie, 'home.redline.surf'), 200);
  assert.equal(await verify(mama.cookie, 'home.redline.surf:8444'), 200);
  for (const host of ['redhead.redline.surf', 'dockge.home.redline.surf', 'dvai.home.redline.surf', 'ha.home.redline.surf', 'cloud.home.redline.surf', 'home.redline.surf.evil', undefined]) {
    assert.equal(await verify(mama.cookie, host), 403, `mama ${host}`);
  }

  // роль забрали — следующий вход по PIN не пускает, и старая сессия гаснет
  delete accounts['79000000002'].roles;
  assert.equal((await login('79000000002')).status, 403);
  assert.equal(await verify(mama.cookie, 'home.redline.surf'), 302);
});
