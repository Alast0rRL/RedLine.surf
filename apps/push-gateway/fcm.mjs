/**
 * FCM HTTP v1 sender для Android-устройств Redline Chat.
 *
 * Аутентификация — OAuth2 access token из сервисного аккаунта: подписываем
 * JWT (RS256) ключом из serviceAccount.private_key и меняем его на токен.
 * Токен кэшируется до момента за 5 минут до истечения.
 *
 * Сообщение — data-only (без notification): приложение само рисует уведомление.
 */
import { createSign } from 'node:crypto';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_SEND_URL = (projectId) =>
  `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;

const shortText = (value) => String(value?.message || value || '').slice(0, 200);

/** Приводит объект payload к FCM data: убирает undefined, все значения — строки. */
export function toFcmData(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj ?? {})) {
    if (value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

function signJwt(serviceAccount, issuedAt) {
  const tokenUri = serviceAccount.token_uri || DEFAULT_TOKEN_URI;
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: serviceAccount.client_email,
    scope: SCOPE,
    aud: tokenUri,
    iat: issuedAt,
    exp: issuedAt + 3600,
  };
  const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url');
  const signingInput = `${encode(header)}.${encode(payload)}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = signer.sign(serviceAccount.private_key, 'base64url');
  return `${signingInput}.${signature}`;
}

function isUnregistered(status, error) {
  if (status === 404) return true;
  if (error?.status === 'NOT_FOUND') return true;
  if (status !== 400) return false;
  const details = Array.isArray(error?.details) ? error.details : [];
  return details.some((detail) => {
    const code = detail?.errorCode;
    if (code === 'UNREGISTERED') return true;
    // INVALID_ARGUMENT про сам токен означает, что pusher больше не валиден
    return code === 'INVALID_ARGUMENT' && /token/i.test(String(error?.message ?? ''));
  });
}

export function createFcmSender({ serviceAccount, fetchImpl = fetch, now = Date.now }) {
  if (!serviceAccount || typeof serviceAccount !== 'object') {
    throw new Error('fcm: serviceAccount is required');
  }

  let cachedToken = null;
  let cachedUntil = 0;

  async function getAccessToken() {
    const current = now();
    if (cachedToken && current < cachedUntil) return cachedToken;

    const tokenUri = serviceAccount.token_uri || DEFAULT_TOKEN_URI;
    const assertion = signJwt(serviceAccount, Math.floor(current / 1000));
    const response = await fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || !json?.access_token) {
      const error = new Error('fcm auth failed');
      error.status = response.status;
      throw error;
    }

    const expiresInMs = (Number(json.expires_in) || 3600) * 1000;
    cachedToken = json.access_token;
    cachedUntil = current + expiresInMs - 5 * 60 * 1000;
    return cachedToken;
  }

  async function send(token, dataObj, { ttlSeconds } = {}) {
    let accessToken;
    try {
      accessToken = await getAccessToken();
    } catch (e) {
      return { ok: false, unregistered: false, status: e?.status, err: shortText(e) };
    }

    const ttl = Number(ttlSeconds) > 0 ? Number(ttlSeconds) : 86400;
    const body = JSON.stringify({
      message: {
        token,
        data: toFcmData(dataObj),
        android: { priority: 'HIGH', ttl: `${ttl}s` },
      },
    });

    let response;
    try {
      response = await fetchImpl(FCM_SEND_URL(serviceAccount.project_id), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body,
      });
    } catch (e) {
      return { ok: false, unregistered: false, status: 0, err: shortText(e) };
    }

    if (response.ok) return { ok: true };

    const json = await response.json().catch(() => null);
    const error = json?.error;
    return {
      ok: false,
      unregistered: isUnregistered(response.status, error),
      status: response.status,
      err: shortText(error) || `HTTP ${response.status}`,
    };
  }

  return { send };
}
