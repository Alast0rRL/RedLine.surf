import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// RFC 4648 base32 (без паддинга), регистр не важен.
export function base32Encode(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/=+$/g, '').replace(/[\s-]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = B32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function dynamicTruncate(hmac) {
  const offset = hmac[hmac.length - 1] & 0x0f;
  return ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
}

export function totpAt(secretBuf, step, digits = 6) {
  const msg = Buffer.alloc(8);
  // step может быть > 2^31, пишем как 64-bit big-endian
  let s = BigInt(step);
  for (let i = 7; i >= 0; i--) {
    msg[i] = Number(s & 0xffn);
    s >>= 8n;
  }
  const hmac = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const code = dynamicTruncate(hmac) % (10 ** digits);
  return String(code).padStart(digits, '0');
}

export function verifyTotp(secretBase32, code, nowMs, lastStep) {
  if (typeof code !== 'string' && typeof code !== 'number') return null;
  const normalized = String(code).replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(normalized)) return null;
  let secret;
  try {
    secret = base32Decode(secretBase32);
  } catch {
    return null;
  }
  const nowStep = Math.floor(Number(nowMs) / 30000);
  for (let delta = -1; delta <= 1; delta++) {
    const step = nowStep + delta;
    if (step <= lastStep) continue;
    if (totpAt(secret, step, 6) === normalized) return step;
  }
  return null;
}

const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function randomChars(n) {
  let out = '';
  for (let i = 0; i < n; i++) {
    out += BACKUP_ALPHABET[crypto.randomInt(0, BACKUP_ALPHABET.length)];
  }
  return out;
}

export function newBackupCodes() {
  const codes = [];
  for (let i = 0; i < 10; i++) {
    codes.push(`${randomChars(4)}-${randomChars(4)}`);
  }
  return codes;
}

export function hashCode(code) {
  const normalized = String(code || '').toLowerCase().replace(/[\s-]/g, '');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function emptyState() {
  return { users: {}, sessions: {} };
}

function loadState(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return emptyState();
    if (!data.users || typeof data.users !== 'object') data.users = {};
    if (!data.sessions || typeof data.sessions !== 'object') data.sessions = {};
    return data;
  } catch {
    return emptyState();
  }
}

function getPasskeys(userRec) {
  if (!Array.isArray(userRec.passkeys)) userRec.passkeys = [];
  return userRec.passkeys;
}

function atomicSave(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  const body = JSON.stringify(data);
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* windows may ignore */ }
}

export function createStore(file, opts = {}) {
  const sessionDays = Number(opts.sessionDays || 7);
  let state = loadState(file);
  let lastSaveAt = 0;

  function save() {
    atomicSave(file, state);
    lastSaveAt = Date.now();
  }

  function getUser(u) {
    if (!state.users[u]) {
      state.users[u] = { totp: null, lastStep: 0, backup: [] };
    }
    const rec = state.users[u];
    if (!Array.isArray(rec.backup)) rec.backup = [];
    if (typeof rec.lastStep !== 'number') rec.lastStep = 0;
    if (rec.totp === undefined) rec.totp = null;
    getPasskeys(rec);
    return rec;
  }

  function createSession(user, meta = {}) {
    const raw = crypto.randomBytes(32).toString('base64url');
    const hash = sha256Hex(raw);
    const created = nowSec();
    state.sessions[hash] = {
      user,
      created,
      exp: created + sessionDays * 86400,
      mfaAt: meta.mfaAt ?? created,
      ip: meta.ip || '',
      ua: String(meta.ua || '').slice(0, 160),
      lastSeen: created,
      ...(meta.device ? { device: true } : {}),
    };
    save();
    return raw;
  }

  function getSession(token) {
    if (typeof token !== 'string' || !token) return null;
    const hash = sha256Hex(token);
    const rec = state.sessions[hash];
    if (!rec) return null;
    if (rec.exp <= nowSec()) {
      delete state.sessions[hash];
      save();
      return null;
    }
    return { ...rec, hash };
  }

  function touch(token, ip) {
    if (typeof token !== 'string' || !token) return;
    const hash = sha256Hex(token);
    const rec = state.sessions[hash];
    if (!rec) return;
    rec.lastSeen = nowSec();
    if (ip) rec.ip = ip;
    if (Date.now() - lastSaveAt >= 5 * 60 * 1000) save();
  }

  function deleteSession(hash) {
    if (state.sessions[hash]) {
      delete state.sessions[hash];
      save();
      return true;
    }
    return false;
  }

  function deleteSessionByToken(token) {
    if (typeof token !== 'string' || !token) return false;
    return deleteSession(sha256Hex(token));
  }

  function listSessions(user) {
    const out = [];
    const now = nowSec();
    let changed = false;
    for (const [hash, rec] of Object.entries(state.sessions)) {
      if (rec.exp <= now) { delete state.sessions[hash]; changed = true; continue; }
      if (rec.user === user) out.push({ ...rec, hash, id: hash.slice(0, 12) });
    }
    if (changed) save();
    out.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
    return out;
  }

  function consumeBackup(user, code) {
    const rec = getUser(user);
    const h = hashCode(code);
    const idx = rec.backup.indexOf(h);
    if (idx === -1) return false;
    rec.backup.splice(idx, 1);
    save();
    return true;
  }

  function setTotp(user, totp) {
    const rec = getUser(user);
    rec.totp = totp;
    save();
  }

  function setFamily(user, family) {
    const rec = getUser(user);
    if (Boolean(rec.family) === family) return;
    rec.family = family;
    save();
  }

  function setLastStep(user, step) {
    const rec = getUser(user);
    rec.lastStep = step;
    save();
  }

  function setBackupHashes(user, hashes) {
    const rec = getUser(user);
    rec.backup = hashes;
    save();
  }

  function listPasskeys(user) {
    const rec = getUser(user);
    return getPasskeys(rec).map((p) => ({ ...p }));
  }

  function addPasskey(user, passkey) {
    const rec = getUser(user);
    const keys = getPasskeys(rec);
    const idx = keys.findIndex((p) => p.id === passkey.id);
    if (idx !== -1) keys.splice(idx, 1);
    keys.push({ ...passkey });
    while (keys.length > 5) keys.shift();
    save();
    return keys.length;
  }

  function setPasskeyCounter(user, id, n) {
    const rec = getUser(user);
    const key = getPasskeys(rec).find((p) => p.id === id);
    if (!key) return false;
    key.signCount = n;
    save();
    return true;
  }

  function clearPasskeys(user) {
    getUser(user).passkeys = [];
    save();
  }

  function setDeviceOff(user, off) {
    getUser(user).deviceOff = Boolean(off);
    if (off) {
      for (const [hash, rec] of Object.entries(state.sessions)) {
        if (rec.user === user && rec.device) delete state.sessions[hash];
      }
    }
    save();
  }

  function reset2fa(user) {
    if (state.users[user]) {
      state.users[user] = { totp: null, lastStep: 0, backup: [], passkeys: [] };
    }
    let removed = 0;
    for (const [hash, rec] of Object.entries(state.sessions)) {
      if (rec.user === user) { delete state.sessions[hash]; removed++; }
    }
    save();
    return removed;
  }

  function getState() { return state; }

  return {
    save,
    getUser,
    createSession,
    getSession,
    touch,
    deleteSession,
    deleteSessionByToken,
    listSessions,
    consumeBackup,
    setTotp,
    setLastStep, setFamily,
    setBackupHashes,
    listPasskeys,
    addPasskey,
    setPasskeyCounter,
    clearPasskeys,
    setDeviceOff,
    reset2fa,
    getState,
  };
}
