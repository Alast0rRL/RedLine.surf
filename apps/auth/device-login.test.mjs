import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('вход с домашнего компьютера: только через его порт', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlid-'));
  const port = 20000 + crypto.randomInt(20000);
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, ALLOWED_USERS: 'admin',
      HOOK_TOKEN_FILE: '', DEVICE_LOGIN_PORT: '8444', DEVICE_LOGIN_USER: 'admin',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => { child.kill(); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    child.on('exit', (c) => reject(new Error(`server exit ${c}`)));
  });

  const call = async (method, p, { local, cookie, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/auth/api/${p}`, {
      method,
      redirect: 'manual',
      headers: {
        'content-type': 'application/json', 'x-home': '1',
        ...(local ? { 'x-redline-local': local } : {}), ...(cookie ? { cookie } : {}),
      },
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
    });
    const text = await res.text();
    return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0], data: text ? JSON.parse(text) : null };
  };
  const home = { local: '8444' };

  // снаружи и с другого порта входа нет
  assert.equal((await call('GET', 'device')).data.available, false);
  assert.equal((await call('GET', 'device', { local: '8443' })).data.available, false);
  assert.equal((await call('POST', 'device/login')).status, 403);
  assert.equal((await call('POST', 'device/login', { local: '8443' })).status, 403);

  const ok = await call('POST', 'device/login', home);
  assert.equal(ok.status, 200);
  const { cookie } = ok;
  assert.equal((await call('GET', 'verify', { ...home, cookie })).status, 200);
  // скопированная кука без порта домашнего компьютера не действует
  assert.equal((await call('GET', 'verify', { cookie })).status, 302);
  assert.equal((await call('GET', 'me', { local: '8443', cookie })).status, 401);
  // способы входа из этой сессии не меняются
  for (const p of ['backup/regenerate', 'totp/setup', 'passkey/register/options', 'passkey/remove']) {
    assert.equal((await call('POST', p, { ...home, cookie })).status, 403, p);
  }
  // выключение: сессия гаснет, снова войти нельзя
  assert.equal((await call('POST', 'device/toggle', { ...home, cookie, body: { enabled: false } })).status, 200);
  assert.equal((await call('GET', 'verify', { ...home, cookie })).status, 302);
  assert.equal((await call('POST', 'device/login', home)).status, 403);
});
