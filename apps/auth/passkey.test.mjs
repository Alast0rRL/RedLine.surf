import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { passkeyPlace, verifyRegistration, verifyAssertion } from './passkey.mjs';

const RP_ID = 'home.redline.surf';
const ORIGIN = 'https://home.redline.surf';
const CHALLENGE = crypto.randomBytes(32).toString('base64url');

function makeClientData(type, challenge = CHALLENGE, origin = ORIGIN) {
  return Buffer.from(JSON.stringify({ type, challenge, origin })).toString('base64url');
}

function makeAuthData({ flags = 0x05, signCount = 0, credentialId = 'cred-1' } = {}) {
  const rpIdHash = crypto.createHash('sha256').update(RP_ID).digest();
  const parts = [rpIdHash, Buffer.from([flags]), Buffer.alloc(4)];
  parts[2].writeUInt32BE(signCount);
  if (flags & 0x40) {
    const id = Buffer.from(credentialId, 'utf8');
    const len = Buffer.alloc(2);
    len.writeUInt16BE(id.length);
    parts.push(Buffer.alloc(16), len, id, Buffer.from('cbor-public-key'));
  }
  return Buffer.concat(parts).toString('base64url');
}

function makeSignature({ privateKey, alg = -7, clientDataJSON, authenticatorData }) {
  const authBuf = Buffer.from(authenticatorData, 'base64url');
  const clientBuf = Buffer.from(clientDataJSON, 'base64url');
  const data = Buffer.concat([authBuf, crypto.createHash('sha256').update(clientBuf).digest()]);
  const key = alg === -7
    ? privateKey
    : { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING };
  return crypto.sign('sha256', data, key).toString('base64url');
}

const { publicKey: ecPub, privateKey: ecPriv } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const ecSpki = ecPub.export({ format: 'der', type: 'spki' }).toString('base64url');
const CRED_ID = Buffer.from('cred-1', 'utf8').toString('base64url');

test('verifyRegistration: успех и отказы', () => {
  const clientDataJSON = makeClientData('webauthn.create');
  const authenticatorData = makeAuthData({ flags: 0x45, signCount: 0, credentialId: 'cred-1' });
  const base = {
    clientDataJSON, authenticatorData, publicKey: ecSpki, alg: -7,
    challenge: CHALLENGE, origin: ORIGIN, rpId: RP_ID, credentialId: CRED_ID,
  };
  const ok = verifyRegistration(base);
  assert.equal(ok.credentialId, CRED_ID);
  assert.equal(ok.alg, -7);
  assert.equal(ok.signCount, 0);

  assert.throws(() => verifyRegistration({ ...base, clientDataJSON: makeClientData('webauthn.get') }), /тип операции/);
  assert.throws(() => verifyRegistration({ ...base, challenge: 'другой' }), /challenge/);
  assert.throws(() => verifyRegistration({ ...base, origin: 'https://evil.example' }), /origin/);
  assert.throws(() => verifyRegistration({ ...base, authenticatorData: makeAuthData({ flags: 0x05 }) }), /ключа/);
  assert.throws(() => verifyRegistration({ ...base, credentialId: Buffer.from('other').toString('base64url') }), /credentialId/);
  assert.throws(() => verifyRegistration({ ...base, alg: -257 }), /Тип ключа/);
});

test('verifyAssertion: успех и отказы', () => {
  const clientDataJSON = makeClientData('webauthn.get');
  const authenticatorData = makeAuthData({ flags: 0x05, signCount: 3 });
  const signature = makeSignature({ privateKey: ecPriv, clientDataJSON, authenticatorData });
  const base = {
    clientDataJSON, authenticatorData, signature,
    publicKey: ecSpki, alg: -7, challenge: CHALLENGE,
    origin: ORIGIN, rpId: RP_ID, prevSignCount: 2,
  };
  assert.equal(verifyAssertion(base).signCount, 3);
  // счётчик 0 у обоих допустим
  const zeroAuth = makeAuthData({ flags: 0x05, signCount: 0 });
  assert.equal(verifyAssertion({
    ...base,
    authenticatorData: zeroAuth,
    signature: makeSignature({ privateKey: ecPriv, clientDataJSON, authenticatorData: zeroAuth }),
    prevSignCount: 0,
  }).signCount, 0);

  assert.throws(() => verifyAssertion({ ...base, clientDataJSON: makeClientData('webauthn.create') }), /тип операции/);
  assert.throws(() => verifyAssertion({ ...base, challenge: 'другой' }), /challenge/);
  assert.throws(() => verifyAssertion({ ...base, origin: 'https://evil.example' }), /origin/);
  assert.throws(() => verifyAssertion({ ...base, rpId: 'evil.example' }), /rpId/);
  assert.throws(() => verifyAssertion({ ...base, authenticatorData: makeAuthData({ flags: 0x01, signCount: 3 }) }), /пользователя/);
  assert.throws(() => verifyAssertion({ ...base, signature: Buffer.from('bad').toString('base64url') }), /подпись/);
  assert.throws(() => verifyAssertion({ ...base, prevSignCount: 3 }), /Счётчик/);
});

test('verifyAssertion: RS256 (PKCS1)', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const clientDataJSON = makeClientData('webauthn.get');
  const authenticatorData = makeAuthData({ flags: 0x05, signCount: 1 });
  const signature = makeSignature({ privateKey, alg: -257, clientDataJSON, authenticatorData });
  const out = verifyAssertion({
    clientDataJSON, authenticatorData, signature, publicKey: spki, alg: -257,
    challenge: CHALLENGE, origin: ORIGIN, rpId: RP_ID, prevSignCount: 0,
  });
  assert.equal(out.signCount, 1);
});

test('passkeyPlace: где сохранён ключ', () => {
  assert.equal(passkeyPlace({ aaguid: '08987058-cadc-4b81-b6e1-30de50dcbe96' }), 'Windows Hello');
  assert.equal(passkeyPlace({ transports: ['usb'] }), 'USB-ключ или NFC');
  assert.equal(passkeyPlace({ transports: ['hybrid'] }), 'Телефон');
  assert.equal(passkeyPlace({ attachment: 'platform', transports: ['internal', 'hybrid'] }), 'На самом устройстве');
  assert.equal(passkeyPlace({}), 'Где сохранён, неизвестно');
});
