import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function rawGet(port, rawPath, ua) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: rawPath,
      method: 'GET',
      headers: ua ? { 'user-agent': ua } : {},
      timeout: 5000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        text: Buffer.concat(chunks).toString('utf8'),
        type: res.headers['content-type'] || '',
      }));
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end();
  });
}

test('lite login page: old iOS gets lite, modern gets normal, allowlist enforced', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlid-lite-'));
  const staticDir = path.join(dir, 'static');
  const liteDir = path.join(dir, 'lite');
  write(path.join(staticDir, 'index.html'), '<!doctype html><html><body>NORMAL</body></html>');
  write(path.join(liteDir, 'index.html'), '<!doctype html><html><body>LITE</body></html>');
  write(path.join(liteDir, 'lite.js'), 'console.log("lite");');
  write(path.join(liteDir, 'lite.css'), 'body{color:red}');
  write(path.join(liteDir, 'icon.png'), 'PNG');

  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: path.join(dir, 'data'),
      STATIC_DIR: staticDir,
      LITE_DIR: liteDir,
      ALLOWED_USERS: 'admin',
      HOOK_TOKEN_FILE: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errOut = '';
  child.stderr.on('data', (d) => { errOut += String(d); });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
    await exited;
    clearTimeout(timer);
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout: ' + errOut)), 5000);
    child.stdout.on('data', (d) => {
      if (String(d).includes('listening')) { clearTimeout(timer); resolve(); }
    });
    child.on('exit', (c) => { clearTimeout(timer); reject(new Error('server exit ' + c + ': ' + errOut)); });
  });

  const get = (p, ua) => rawGet(port, p, ua);

  const oldUa = 'Mozilla/5.0 (iPad; CPU OS 10_3_4 like Mac OS X) AppleWebKit/603.3.8 (KHTML, like Gecko) Version/10.0 Mobile/14G61 Safari/602.1';
  const modernUa = 'Mozilla/5.0 (iPad; CPU OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1';

  const oldRes = await get('/auth/', oldUa);
  assert.equal(oldRes.status, 200);
  assert.match(oldRes.text, /LITE/);
  assert.doesNotMatch(oldRes.text, /NORMAL/);

  const modernRes = await get('/auth/', modernUa);
  assert.equal(modernRes.status, 200);
  assert.match(modernRes.text, /NORMAL/);
  assert.doesNotMatch(modernRes.text, /LITE/);

  const ios133 = await get('/auth/', 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_3 like Mac OS X) AppleWebKit/605.1.15');
  assert.equal(ios133.status, 200);
  assert.match(ios133.text, /LITE/);

  const ios134 = await get('/auth/', 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_4 like Mac OS X) AppleWebKit/605.1.15');
  assert.equal(ios134.status, 200);
  assert.match(ios134.text, /NORMAL/);

  const noUa = await get('/auth/');
  assert.equal(noUa.status, 200);
  assert.match(noUa.text, /NORMAL/);

  const explicitLite = await get('/auth/lite/', modernUa);
  assert.equal(explicitLite.status, 200);
  assert.match(explicitLite.text, /LITE/);

  const js = await get('/auth/lite/lite.js', oldUa);
  assert.equal(js.status, 200);
  assert.match(js.type, /javascript/);
  assert.match(js.text, /console\.log\("lite"\)/);

  const css = await get('/auth/lite/lite.css', oldUa);
  assert.equal(css.status, 200);
  assert.match(css.type, /text\/css/);

  const icon = await get('/auth/lite/icon.png', oldUa);
  assert.equal(icon.status, 200);
  assert.match(icon.type, /image\/png/);

  for (const p of [
    '/auth/lite/secret.txt',
    '/auth/lite/%2e%2e%2findex.html',
    '/auth/lite/..%2f..%2fserver.mjs',
    '/auth/lite/%2e%2e%5cindex.html',
    '/auth/lite/sub/lite.js',
    '/auth/lite/index.html.bak',
  ]) {
    const bad = await get(p, oldUa);
    assert.equal(bad.status, 404, 'expected 404 for ' + p);
  }
});
