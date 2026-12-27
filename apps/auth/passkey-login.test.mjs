import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RP_ID = 'home.redline.surf';
const ORIGIN = `https://${RP_ID}`;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const CRED_ID = Buffer.from('cred-1').toString('base64url');

function assertion(challenge, { key = privateKey, id = CRED_ID } = {}) {
  const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN }));
  const auth = Buffer.concat([crypto.createHash('sha256').update(RP_ID).digest(), Buffer.from([0x05]), Buffer.alloc(4)]);
  const data = Buffer.concat([auth, crypto.createHash('sha256').update(client).digest()]);
  return {
    id,
    clientDataJSON: client.toString('base64url'),
    authenticatorData: auth.toString('base64url'),
    signature: crypto.sign('sha256', data, key).toString('base64url'),
  };
}

test('вход по ключу через сервер', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlid-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    users: { admin: { totp: null, lastStep: 0, backup: [], passkeys: [
      { id: CRED_ID, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), alg: -7, signCount: 0 },
    ] } },
    sessions: {},
  }));
  const port = 20000 + crypto.randomInt(20000);
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, ALLOWED_USERS: 'admin', HOOK_TOKEN_FILE: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => { child.kill(); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    child.on('exit', (c) => reject(new Error(`server exit ${c}`)));
  });

  const post = async (p, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/auth/api/${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-home': '1', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0], data: await res.json() };
  };
  const options = async () => (await post('passkey/login/options', {})).data;

  assert.equal((await post('passkey/login/options', {}, { 'x-home': '0' })).status, 403);

  const o = await options();
  const ok = await post('passkey/login', { id: o.id, credential: assertion(o.challenge) });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user, 'admin');
  assert.match(ok.cookie, /^rl_id=.+/);
  // тот же challenge второй раз не проходит
  assert.equal((await post('passkey/login', { id: o.id, credential: assertion(o.challenge) })).status, 410);

  // вход ключом не даёт добавить ещё один ключ
  assert.equal((await post('passkey/register/options', {}, { cookie: ok.cookie })).status, 403);

  const o2 = await options();
  const { privateKey: other } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.equal((await post('passkey/login', { id: o2.id, credential: assertion(o2.challenge, { key: other }) })).status, 401);

  const removed = await post('passkey/remove', {}, { cookie: ok.cookie });
  assert.equal(removed.status, 200);
  const o3 = await options();
  assert.equal((await post('passkey/login', { id: o3.id, credential: assertion(o3.challenge) })).status, 401);
});
