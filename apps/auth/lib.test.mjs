import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { base32Encode, base32Decode, totpAt, verifyTotp, newBackupCodes, hashCode, createStore } from './lib.mjs';

test('RFC 6238 vector (SHA1, 8-digit) gives 287082 as 6-digit', () => {
  // RFC 6238 test secret ASCII "12345678901234567890" = base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  const secret = Buffer.from('12345678901234567890', 'ascii');
  const step = Math.floor(59 / 30); // time 59s
  assert.equal(totpAt(secret, step, 8), '94287082');
  assert.equal(totpAt(secret, step, 6).length, 6);
  // 8-digit value is 94287082, 6-digit for same step is last 6? no: 6-digit is mod 10^6
  assert.equal(totpAt(secret, step, 6), '287082');
});

test('base32 round trip', () => {
  const src = Buffer.from('hello redline 2fa!', 'utf8');
  const enc = base32Encode(src);
  const dec = base32Decode(enc);
  assert.deepEqual(dec, src);
  // case-insensitive and ignores spaces/dashes
  assert.deepEqual(base32Decode(enc.toLowerCase()), src);
  assert.deepEqual(base32Decode(enc.slice(0, 4) + ' ' + enc.slice(4)), src);
});

test('verifyTotp accepts window and rejects replay', () => {
  const secretAscii = Buffer.from('12345678901234567890', 'ascii');
  const secretB32 = base32Encode(secretAscii);
  const nowMs = 59000; // step 1
  const code = totpAt(secretAscii, 1, 6);
  const step = verifyTotp(secretB32, code, nowMs, 0);
  assert.equal(step, 1);
  // replay rejected
  assert.equal(verifyTotp(secretB32, code, nowMs, 1), null);
  // previous step accepted when lastStep allows
  const prevCode = totpAt(secretAscii, 0, 6);
  assert.equal(verifyTotp(secretB32, prevCode, nowMs, -1), 0);
  // wrong code
  assert.equal(verifyTotp(secretB32, '000000', nowMs, -1) === 1 ? false : true, true);
});

test('backup code consumed once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-auth-'));
  const file = path.join(dir, 'state.json');
  const store = createStore(file, { sessionDays: 7 });
  const codes = newBackupCodes();
  assert.equal(codes.length, 10);
  assert.match(codes[0], /^[a-z2-9]{4}-[a-z2-9]{4}$/);
  const hashes = codes.map(hashCode);
  store.setBackupHashes('admin', hashes);
  assert.equal(store.consumeBackup('admin', codes[0]), true);
  assert.equal(store.consumeBackup('admin', codes[0]), false); // already consumed
  // normalization (case/spaces/dash)
  assert.equal(store.consumeBackup('admin', codes[1].toUpperCase().replace('-', ' ')), true);
  assert.equal(store.consumeBackup('admin', codes[1]), false);
});

test('store save/load round trip in temp dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-auth-'));
  const file = path.join(dir, 'nested', 'state.json');
  const store = createStore(file, { sessionDays: 7 });
  const token = store.createSession('admin', { ip: '1.2.3.4', ua: 'test', mfaAt: 100 });
  assert.ok(token.length > 20);
  const s1 = store.getSession(token);
  assert.equal(s1.user, 'admin');
  assert.equal(s1.ip, '1.2.3.4');
  // reload from disk
  const store2 = createStore(file, { sessionDays: 7 });
  const s2 = store2.getSession(token);
  assert.equal(s2.user, 'admin');
  assert.equal(s2.mfaAt, 100);
  // list
  const list = store2.listSessions('admin');
  assert.equal(list.length, 1);
  assert.equal(list[0].id.length, 12);
});

test('expired session returns null and is removed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-auth-'));
  const file = path.join(dir, 'state.json');
  const store = createStore(file, { sessionDays: 0 }); // expires immediately
  // force sessionDays 0: exp = now
  const token = store.createSession('u', { ip: 'x', ua: 'y' });
  // make it expired by tweaking state
  const st = store.getState();
  const hash = Object.keys(st.sessions)[0];
  st.sessions[hash].exp = Math.floor(Date.now() / 1000) - 10;
  store.save();
  assert.equal(store.getSession(token), null);
  // removed
  const store2 = createStore(file, { sessionDays: 7 });
  assert.equal(Object.keys(store2.getState().sessions).length, 0);
});

test('reset2fa clears user and sessions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-auth-'));
  const file = path.join(dir, 'state.json');
  const store = createStore(file, { sessionDays: 7 });
  store.createSession('admin', { ip: '1', ua: 'a' });
  store.createSession('admin', { ip: '2', ua: 'b' });
  store.setTotp('admin', { secret: 'ABC', enabledAt: 1 });
  store.addPasskey('admin', { id: 'k1', publicKey: 'p1', alg: -7, signCount: 0, created: 1 });
  store.reset2fa('admin');
  const u = store.getUser('admin');
  assert.equal(u.totp, null);
  assert.deepEqual(u.backup, []);
  assert.deepEqual(store.listPasskeys('admin'), []);
  assert.equal(store.listSessions('admin').length, 0);
});

test('passkeys: добавление, лимит 5, счётчик и старый state.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-auth-'));
  const file = path.join(dir, 'state.json');
  // старый формат без passkeys
  fs.writeFileSync(file, JSON.stringify({ users: { admin: { totp: null, lastStep: 0, backup: [] } }, sessions: {} }));
  const store = createStore(file, { sessionDays: 7 });
  assert.deepEqual(store.listPasskeys('admin'), []);
  for (let i = 1; i <= 6; i++) {
    store.addPasskey('admin', { id: `k${i}`, publicKey: `p${i}`, alg: -7, signCount: 0, created: i });
  }
  const list = store.listPasskeys('admin');
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((p) => p.id), ['k2', 'k3', 'k4', 'k5', 'k6']);
  assert.equal(store.setPasskeyCounter('admin', 'k6', 7), true);
  assert.equal(store.setPasskeyCounter('admin', 'miss', 1), false);
  const store2 = createStore(file, { sessionDays: 7 });
  assert.equal(store2.listPasskeys('admin').find((p) => p.id === 'k6').signCount, 7);
  // повторное добавление того же id заменяет запись, не увеличивая список
  store2.addPasskey('admin', { id: 'k6', publicKey: 'new', alg: -257, signCount: 0, created: 9 });
  const list2 = store2.listPasskeys('admin');
  assert.equal(list2.length, 5);
  assert.equal(list2.find((p) => p.id === 'k6').publicKey, 'new');
});
