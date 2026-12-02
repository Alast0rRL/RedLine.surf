// node --test apps/push-gateway/fcm.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createFcmSender, toFcmData } from './fcm.mjs';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

const serviceAccount = {
  project_id: 'redline-test',
  client_email: 'pusher@redline-test.iam.gserviceaccount.com',
  private_key: PRIVATE_PEM,
  token_uri: 'https://oauth2.googleapis.com/token',
};

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() {
    return body;
  },
  async text() {
    return JSON.stringify(body);
  },
});

const isTokenRequest = (url) => String(url).includes('oauth2') || String(url).includes('/token');

test('toFcmData drops undefined and stringifies every value', () => {
  assert.deepEqual(
    toFcmData({ text: 'hello', call: true, muted: false, unread: 7, missing: undefined, empty: null }),
    { text: 'hello', call: 'true', muted: 'false', unread: '7', empty: 'null' },
  );
  assert.deepEqual(toFcmData(null), {});
});

test('JWT is RS256 and verifies with the public key', async () => {
  let tokenBody;
  const fetchImpl = async (url, opts = {}) => {
    if (isTokenRequest(url)) {
      tokenBody = opts.body;
      return response(200, { access_token: 'access-token', expires_in: 3600 });
    }
    return response(200, { name: 'projects/redline-test/messages/1' });
  };
  const sender = createFcmSender({ serviceAccount, fetchImpl, now: () => 1_700_000_000_000 });

  const result = await sender.send('token_value_1234567890', { body: 'hi' }, { ttlSeconds: 60 });
  assert.deepEqual(result, { ok: true });

  const assertion = new URLSearchParams(tokenBody).get('assertion');
  const [headerPart, payloadPart, signaturePart] = assertion.split('.');
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString());
  assert.equal(header.alg, 'RS256');
  assert.equal(header.typ, 'JWT');

  const verified = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerPart}.${payloadPart}`),
    publicKey,
    Buffer.from(signaturePart, 'base64url'),
  );
  assert.equal(verified, true);

  const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString());
  assert.equal(payload.iss, serviceAccount.client_email);
  assert.equal(payload.aud, serviceAccount.token_uri);
  assert.equal(payload.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(payload.exp - payload.iat, 3600);
});

test('caches the access token across sends', async () => {
  let tokenCalls = 0;
  let sendCalls = 0;
  const sendBodies = [];
  const fetchImpl = async (url, opts = {}) => {
    if (isTokenRequest(url)) {
      tokenCalls++;
      return response(200, { access_token: 'cached-token', expires_in: 3600 });
    }
    sendCalls++;
    sendBodies.push(JSON.parse(opts.body));
    return response(200, { name: 'ok' });
  };
  const sender = createFcmSender({ serviceAccount, fetchImpl, now: () => 1_700_000_000_000 });

  await sender.send('token_value_1234567890', { body: 'one' }, { ttlSeconds: 60 });
  await sender.send('token_value_1234567890', { body: 'two' }, { ttlSeconds: 86400 });

  assert.equal(tokenCalls, 1);
  assert.equal(sendCalls, 2);

  const [first] = sendBodies;
  assert.equal(first.message.token, 'token_value_1234567890');
  assert.equal(first.message.data.body, 'one');
  assert.equal(first.message.notification, undefined);
  assert.equal(first.message.android.priority, 'HIGH');
  assert.equal(first.message.android.ttl, '60s');
  assert.equal(sendBodies[1].message.android.ttl, '86400s');
});

test('UNREGISTERED error is reported as unregistered', async () => {
  const fetchImpl = async (url) => {
    if (isTokenRequest(url)) return response(200, { access_token: 't', expires_in: 3600 });
    return response(400, {
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'Request is invalid',
        details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }],
      },
    });
  };
  const sender = createFcmSender({ serviceAccount, fetchImpl, now: () => 1_700_000_000_000 });
  const result = await sender.send('token_value_1234567890', { body: 'hi' }, { ttlSeconds: 60 });
  assert.equal(result.ok, false);
  assert.equal(result.unregistered, true);
  assert.equal(result.status, 400);
});

test('500 error is not treated as unregistered', async () => {
  const fetchImpl = async (url) => {
    if (isTokenRequest(url)) return response(200, { access_token: 't', expires_in: 3600 });
    return response(500, { error: { code: 500, status: 'INTERNAL', message: 'boom' } });
  };
  const sender = createFcmSender({ serviceAccount, fetchImpl, now: () => 1_700_000_000_000 });
  const result = await sender.send('token_value_1234567890', { body: 'hi' }, { ttlSeconds: 60 });
  assert.equal(result.ok, false);
  assert.equal(result.unregistered, false);
  assert.equal(result.status, 500);
});
