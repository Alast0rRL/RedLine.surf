/** WebAuthn: вход и привязка ключа (Windows Hello, отпечаток). */
import { errMsg, postJson, type ApiErr } from './authApi';

export function passkeySupported(): boolean {
  return typeof window.PublicKeyCredential === 'function';
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toB64url(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function loginWithPasskey(): Promise<void> {
  const opts = await postJson<ApiErr & { id: string; challenge: string; rpId: string }>('/auth/api/passkey/login/options', {});
  if (!opts.res.ok || !opts.data) throw new Error(errMsg(opts.data, 'Не удалось начать вход'));
  const cred = (await navigator.credentials.get({
    publicKey: { challenge: fromB64url(opts.data.challenge), rpId: opts.data.rpId, userVerification: 'required' },
  })) as PublicKeyCredential;
  const r = cred.response as AuthenticatorAssertionResponse;
  const done = await postJson<ApiErr>('/auth/api/passkey/login', {
    id: opts.data.id,
    credential: {
      id: cred.id,
      clientDataJSON: toB64url(r.clientDataJSON),
      authenticatorData: toB64url(r.authenticatorData),
      signature: toB64url(r.signature),
    },
  });
  if (!done.res.ok) throw new Error(errMsg(done.data, 'Не удалось войти ключом'));
}

export type RegisterOptions = {
  challenge: string;
  rpId: string;
  user: { id: string; name: string };
  excludeCredentials: string[];
};

/** Есть ли в самом устройстве, чем подтверждать (Windows Hello, отпечаток). */
export async function builtInKeyAvailable(): Promise<boolean> {
  if (!passkeySupported()) return false;
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/**
 * Создаёт ключ и отправляет его серверу. Вызывать по нажатию.
 * builtIn — только встроенный ключ этого устройства, без USB и телефона.
 * Возвращает, где ключ сохранён.
 */
export async function createPasskey(o: RegisterOptions, builtIn: boolean): Promise<string> {
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: fromB64url(o.challenge),
      rp: { id: o.rpId, name: 'Redline' },
      user: { id: fromB64url(o.user.id), name: o.user.name, displayName: o.user.name },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
        ...(builtIn ? { authenticatorAttachment: 'platform' as const } : {}),
      },
      // просим браузер начать с Windows Hello, а не с менеджера паролей
      ...(builtIn ? { hints: ['client-device'] } : {}),
      excludeCredentials: o.excludeCredentials.map((id) => ({ type: 'public-key' as const, id: fromB64url(id) })),
      attestation: 'none',
    },
  })) as PublicKeyCredential;
  const r = cred.response as AuthenticatorAttestationResponse;
  const publicKey = r.getPublicKey();
  if (!publicKey) throw new Error('Этот тип ключа не поддерживается');
  const { res, data } = await postJson<ApiErr & { place?: string }>('/auth/api/passkey/register', {
    credential: {
      id: cred.id,
      clientDataJSON: toB64url(r.clientDataJSON),
      authenticatorData: toB64url(r.getAuthenticatorData()),
      publicKey: toB64url(publicKey),
      alg: r.getPublicKeyAlgorithm(),
      transports: r.getTransports?.() ?? [],
      attachment: cred.authenticatorAttachment,
    },
  });
  if (!res.ok) throw new Error(errMsg(data, 'Не удалось привязать ключ'));
  return data?.place ?? '';
}
