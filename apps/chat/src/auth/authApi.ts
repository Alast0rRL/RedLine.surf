export type AuthUser = string;

export type LoginOk = { ok: true; user: AuthUser };
export type LoginMfa = { step: 'mfa'; number: number; push: boolean; totp: boolean };
export type LoginEnroll = { step: 'enroll'; secret: string; otpauth: string };
export type LoginRes = LoginOk | LoginMfa | LoginEnroll;

export type SessionInfo = {
  id: string;
  created: number;
  lastSeen: number;
  ip: string;
  ua: string;
  current: boolean;
};

export type MeRes = {
  user: AuthUser;
  totp: boolean;
  backupLeft: number;
  sessions: SessionInfo[];
  /** Вход в один клик с домашнего компьютера; null — не настроен. */
  device: { enabled: boolean } | null;
};

export type ApiErr = { error?: string; status?: string };

async function readJson<T>(res: Response): Promise<T | null> {
  return (await res.json().catch(() => null)) as T | null;
}

/** POST JSON, возвращает {res, data}. */
export async function postJson<T>(url: string, body: unknown): Promise<{ res: Response; data: T | null }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-home': '1' },
    body: JSON.stringify(body),
  });
  const data = await readJson<T>(res);
  return { res, data };
}

export async function getJson<T>(url: string): Promise<{ res: Response; data: T | null }> {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  const data = await readJson<T>(res);
  return { res, data };
}

/** Текст ошибки сервера или запасной. */
export function errMsg(data: ApiErr | null, fallback: string): string {
  return (data && typeof data.error === 'string' && data.error) || fallback;
}
