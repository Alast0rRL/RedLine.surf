// node --test apps/push-gateway/push-test.test.mjs
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));
const PUSH = { endpoint: 'https://fcm.googleapis.com/fcm/send/test', p256dh: 'x'.repeat(88), auth: 'y'.repeat(22) };

let child, port, dir, dbPath, logs = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

function post(route, body, ip, raw = false) {
  const data = raw ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(value);
    };
    const req = http.request({
      host: '127.0.0.1', port, path: route, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-real-ip': ip },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(null, { status: res.statusCode, json: text ? JSON.parse(text) : null });
        } catch (e) {
          finish(e);
        }
      });
      res.on('error', finish);
    });
    req.on('error', finish);
    req.end(data);
  });
}

before(async () => {
  port = await freePort();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'redline-push-test-'));
  dbPath = path.join(dir, 'phones.json');
  const env = {
    ...process.env,
    PHONE_ONLY: '1',
    PORT: String(port),
    PHONE_DB: dbPath,
    ROLES_DB: path.join(dir, 'roles.db'),
    PLAYERS_DB: path.join(dir, 'players.json'),
  };
  for (const key of ['VAPID_SUBJECT', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'NODE_TEST_CONTEXT']) delete env[key];
  child = spawn(process.execPath, [SERVER], { env, cwd: path.dirname(SERVER), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { logs += c; });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`gateway timeout: ${logs.slice(-500)}`)), 10000);
    let settled = false;
    let buf = '';
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    child.stdout.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        logs += `${line}\n`;
        try {
          if (JSON.parse(line).msg === 'push gateway listening') done(resolve);
        } catch {
          /* не JSON — игнорируем */
        }
      }
    });
    child.once('error', (e) => done(reject, e));
    child.once('exit', (code) => done(reject, new Error(`gateway exited ${code}: ${logs.slice(-500)}`)));
  });
});

after(async () => {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    force.unref();
    await exited;
    clearTimeout(force);
  }
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test('тестовый push: валидация, 413, лимит и выключенный push', async () => {
  assert.equal((await post('/api/push/test', '{bad', '198.51.100.1', true)).status, 400);
  assert.equal((await post('/api/push/test', {}, '198.51.100.2')).status, 400);
  assert.equal((await post('/api/push/test', { ...PUSH, p256dh: '!!!' }, '198.51.100.3')).status, 400);
  assert.equal((await post('/api/push/test', { ...PUSH, endpoint: 'https://evil.example/x' }, '198.51.100.4')).status, 400);
  const big = JSON.stringify({ ...PUSH, pad: 'x'.repeat(70 * 1024) });
  assert.equal((await post('/api/push/test', big, '198.51.100.5', true)).status, 413);
  assert.equal((await post('/mc/api/push/test', PUSH, '198.51.100.6')).status, 503);
  assert.equal((await post('/api/push/test', PUSH, '198.51.100.7')).status, 503);

  const ip = '198.51.100.8';
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await post('/api/push/test', PUSH, ip)).status);
  assert.deepEqual(codes, Array(5).fill(503));
  assert.equal((await post('/api/push/test', PUSH, ip)).status, 429);

  // в логах нет адреса подписки и текста тестового уведомления
  assert.doesNotMatch(logs, /fcm\.googleapis\.com|Уведомления работают/);
});
