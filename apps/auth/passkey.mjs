import crypto from 'node:crypto';

function b64urlDecode(s) {
  if (typeof s !== 'string' || !s) throw new Error('Некорректные данные');
  return Buffer.from(s, 'base64url');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function parseClientData(clientDataJSON) {
  const buf = b64urlDecode(clientDataJSON);
  let obj;
  try {
    obj = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('Некорректный clientDataJSON');
  }
  return { buf, obj };
}

function parseAuthData(authDataB64) {
  const buf = b64urlDecode(authDataB64);
  if (buf.length < 37) throw new Error('Некорректный authenticatorData');
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  let offset = 37;
  let credentialId = null;
  let aaguid = null;
  // Attested credential data (только при регистрации, флаг AT 0x40)
  if (flags & 0x40) {
    if (buf.length < offset + 18) throw new Error('Некорректный authenticatorData');
    aaguid = buf.subarray(offset, offset + 16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
    offset += 16;
    const credIdLen = buf.readUInt16BE(offset);
    offset += 2;
    if (buf.length < offset + credIdLen) throw new Error('Некорректный authenticatorData');
    credentialId = buf.subarray(offset, offset + credIdLen);
  }
  return { buf, rpIdHash, flags, signCount, credentialId, aaguid };
}

function checkCommon({ clientDataJSON, authenticatorData, challenge, origin, rpId, expectedType }) {
  const { buf: clientBuf, obj: client } = parseClientData(clientDataJSON);
  if (client.type !== expectedType) throw new Error('Неверный тип операции');
  if (client.challenge !== challenge) throw new Error('Неверный challenge');
  if (client.origin !== origin) throw new Error('Неверный origin');

  const auth = parseAuthData(authenticatorData);
  const expectedRp = sha256(Buffer.from(String(rpId), 'utf8'));
  if (!crypto.timingSafeEqual(auth.rpIdHash, expectedRp)) throw new Error('Неверный rpId');
  if (!(auth.flags & 0x01)) throw new Error('Нет подтверждения присутствия');
  if (!(auth.flags & 0x04)) throw new Error('Нет подтверждения пользователя');
  return { clientBuf, auth };
}

function algOptions(alg) {
  if (alg === -7) return { hash: 'sha256', type: 'ec', padding: 0 }; // ES256: DER ECDSA
  if (alg === -257) return { hash: 'sha256', type: 'rsa', padding: crypto.constants.RSA_PKCS1_PADDING }; // RS256: PKCS1
  throw new Error('Неподдерживаемый алгоритм ключа');
}

// Где лежит ключ. AAGUID присылает сам браузер (attestation: 'none'), это подпись для человека, не проверка.
const AAGUID_NAMES = {
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Менеджер паролей Google',
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'Связка ключей Apple',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
};

export function passkeyPlace({ aaguid, transports = [], attachment } = {}) {
  if (Object.hasOwn(AAGUID_NAMES, aaguid)) return AAGUID_NAMES[aaguid];
  if (transports.some((t) => t === 'usb' || t === 'nfc' || t === 'ble')) return 'USB-ключ или NFC';
  if (transports.includes('hybrid') && !transports.includes('internal')) return 'Телефон';
  if (attachment === 'cross-platform') return 'Внешний ключ или телефон';
  if (attachment === 'platform') return 'На самом устройстве';
  return 'Где сохранён, неизвестно';
}

export function verifyRegistration({ clientDataJSON, authenticatorData, publicKey, alg, challenge, origin, rpId, credentialId }) {
  const { auth } = checkCommon({
    clientDataJSON, authenticatorData, challenge, origin, rpId, expectedType: 'webauthn.create',
  });
  if (!(auth.flags & 0x40)) throw new Error('Нет данных ключа');
  if (!auth.credentialId) throw new Error('Нет credentialId');
  const expectedId = b64urlDecode(credentialId);
  if (auth.credentialId.length !== expectedId.length || !crypto.timingSafeEqual(auth.credentialId, expectedId)) {
    throw new Error('credentialId не совпадает');
  }
  const opts = algOptions(alg);
  const der = b64urlDecode(publicKey);
  const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  // проверяем, что ключ реально подходит под заявленный алгоритм
  if (key.asymmetricKeyType !== opts.type) throw new Error('Тип ключа не совпадает с алгоритмом');
  if (alg === -7) {
    const detail = key.asymmetricKeyDetails || {};
    if (detail.namedCurve && detail.namedCurve !== 'prime256v1') {
      throw new Error('Неподдерживаемая кривая');
    }
  }
  return { credentialId, publicKey, alg, signCount: auth.signCount, aaguid: auth.aaguid };
}

export function verifyAssertion({ clientDataJSON, authenticatorData, signature, publicKey, alg, challenge, origin, rpId, prevSignCount }) {
  const { clientBuf, auth } = checkCommon({
    clientDataJSON, authenticatorData, challenge, origin, rpId, expectedType: 'webauthn.get',
  });
  const opts = algOptions(alg);
  const der = b64urlDecode(publicKey);
  const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  const data = Buffer.concat([auth.buf, sha256(clientBuf)]);
  const sig = b64urlDecode(signature);
  const verifyKey = opts.padding ? { key, padding: opts.padding } : key;
  const ok = crypto.verify(opts.hash, data, verifyKey, sig);
  if (!ok) throw new Error('Неверная подпись');

  const prev = Number(prevSignCount || 0);
  const next = Number(auth.signCount || 0);
  if ((prev !== 0 || next !== 0) && next <= prev) {
    throw new Error('Счётчик подписи откатился');
  }
  return { signCount: next };
}
