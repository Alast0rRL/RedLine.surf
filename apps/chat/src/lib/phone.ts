/**
 * Вход по номеру телефона и PIN (без SMS).
 *
 * Номер и PIN остаются на устройстве: серверу уходят номер (для поиска записи) и proof =
 * PBKDF2(PIN, соль из номера). Личный ключ сервер хранит зашифрованным ключом из proof.
 */
import { createClient } from 'matrix-js-sdk';
import { loadConfig } from '../config';
import { ACCOUNT_DELETED, isPersonalLink, newPerson, pinPassword, type PersonalLink } from './pin';

export type PhoneKind = 'family' | 'player';

const PROOF_SALT = 'redline-phone-v1\n';
const LOGIN_SALT = 'redline-login-v1\n';
const PROOF_ITERATIONS = 200_000;
/** Токен регистрации после входа по номеру не нужен: аккаунт уже существует. */
export const NO_TOKEN = 'PhoneLogin000000';

export function normalizePhone(input: string): string | null {
  let d = input.replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = `7${d.slice(1)}`;
  else if (d.length === 10) d = `7${d}`;
  return d.length >= 11 && d.length <= 15 ? d : null;
}

/** Ник Minecraft как логин: латиница, цифры, _, 3–16 символов; в аккаунте — строчными. */
export function normalizeLogin(input: string): string | null {
  const v = input.trim();
  return /^[A-Za-z0-9_]{3,16}$/.test(v) ? v.toLowerCase() : null;
}

export function normalizeFamilyLogin(input: string): string | null {
  const v = input.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._=-]{0,31}$/.test(v) ? v : null;
}

export function maskPhone(phone: string): string {
  if (phone.length === 11 && phone[0] === '7') return `+7 *** ***-**-${phone.slice(-2)}`;
  return `+${'*'.repeat(Math.max(phone.length - 2, 0))}${phone.slice(-2)}`;
}

export async function phoneProof(id: string, pin: string, kind: PhoneKind = 'family'): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode((kind === 'player' ? LOGIN_SALT : PROOF_SALT) + id), iterations: PROOF_ITERATIONS },
    key,
    256,
  );
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function api<T>(method: string, path: string, body?: unknown, token?: string, kind: PhoneKind = 'family'): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${kind === 'player' ? '/mc' : ''}/api/phone/${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Нет связи с сервером');
  }
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !data) {
    const message = data?.error || 'Не удалось выполнить запрос';
    if (res.status === 401) throw Object.assign(new Error(message), { httpStatus: 401 });
    throw new Error(message);
  }
  return data;
}

/** Неверный логин или PIN. */
export function isWrongCredentials(e: unknown): boolean {
  const err = e as { httpStatus?: number; status?: number; errcode?: string } | null;
  return err?.httpStatus === 401 || err?.status === 401 || err?.errcode === 'M_FORBIDDEN';
}

const savedPhoneKey = (kind: PhoneKind) => (kind === 'player' ? 'rl.player.phone' : 'rl.phone');

/** Номер, привязанный с этого устройства: нужен, чтобы после смены PIN обновить привязку без вопросов. */
export function savedPhone(user: string): string | null {
  for (const kind of ['family', 'player'] as const) {
    try {
      const v: unknown = JSON.parse(localStorage.getItem(savedPhoneKey(kind)) ?? 'null');
      if (v && typeof v === 'object' && (v as { user?: unknown }).user === user) {
        const phone = (v as { phone?: unknown }).phone;
        if (typeof phone === 'string') return phone;
      }
    } catch { /* нет доступа к хранилищу */ }
  }
  return null;
}

function rememberPhone(user: string, phone: string | null, kind: PhoneKind = 'family'): void {
  try {
    if (phone) localStorage.setItem(savedPhoneKey(kind), JSON.stringify({ user, phone }));
    else localStorage.removeItem(savedPhoneKey(kind));
  } catch { /* приватный режим */ }
}

/** забыть номер этого устройства: другой человек не должен наследовать привязку */
export function forgetSavedPhone(kind?: PhoneKind): void {
  try {
    if (kind) localStorage.removeItem(savedPhoneKey(kind));
    else {
      localStorage.removeItem(savedPhoneKey('family'));
      localStorage.removeItem(savedPhoneKey('player'));
    }
  } catch { /* приватный режим */ }
}

/** Ссылка человека по номеру (нику) и PIN; дальше вход идёт как по обычной ссылке. */
export async function fetchLinkByPhone(input: string, pin: string, kind: PhoneKind = 'family'): Promise<PersonalLink> {
  if (kind === 'player') {
    const id = normalizeLogin(input);
    if (!id) throw new Error('Проверьте ник');
    const r = await api<{ user: string; key: string; name?: string }>(
      'POST',
      'login',
      { login: id, proof: await phoneProof(id, pin, 'player') },
      undefined,
      'player',
    );
    const link: PersonalLink = { user: r.user, key: r.key, token: NO_TOKEN, name: r.name || 'Участник', kind: 'player' };
    if (!isPersonalLink(link)) throw new Error('Не удалось войти по номеру');
    rememberPhone(r.user, id, 'player');
    return link;
  }

  const familyLogin = normalizePhone(input) ? null : normalizeFamilyLogin(input);
  const id = familyLogin ?? normalizePhone(input);
  if (!id) throw new Error('Проверьте номер или логин');
  const r = await api<{ user: string; key: string; name?: string }>(
    'POST',
    'login',
    { ...(familyLogin ? { login: familyLogin } : { phone: id }), proof: await phoneProof(id, pin, 'family') },
  );
  const link: PersonalLink = { user: r.user, key: r.key, token: NO_TOKEN, name: r.name || 'Участник' };
  if (!isPersonalLink(link)) throw new Error('Не удалось войти по номеру');
  rememberPhone(r.user, id, 'family');
  return link;
}

/**
 * Есть ли аккаунт с таким логином (ником) на основном homeserver. Занятость логина проверяем
 * через Matrix (/register/available); номера телефонов так не проверяем.
 * null — проверить не удалось.
 */
export async function loginExists(input: string): Promise<boolean | null> {
  if (normalizePhone(input)) return null;
  const login = normalizeFamilyLogin(input);
  const nick = normalizeLogin(input);
  if (!login && !nick) return null;
  try {
    const { homeserverUrl } = await loadConfig();
    const client = createClient({ baseUrl: homeserverUrl.replace(/\/+$/, '') });
    const names = [...new Set([login, nick].filter((v): v is string => !!v))];
    const free = await Promise.all(names.map((name) => client.isUsernameAvailable(name)));
    return free.some((f) => !f);
  } catch {
    return null;
  }
}

export async function getBoundPhone(token: string): Promise<string | null> {
  return (await api<{ mask: string | null }>('GET', 'bind', undefined, token)).mask;
}

export async function bindInvitedLogin(token: string, login: string, link: PersonalLink, pin: string): Promise<void> {
  await api(
    'PUT',
    'bind',
    { login, proof: await phoneProof(login, pin, 'family'), key: link.key, name: link.name },
    token,
  );
}

export async function bindPhone(token: string, link: PersonalLink, phoneInput: string, pin: string): Promise<string> {
  const phone = normalizePhone(phoneInput);
  if (!phone) throw new Error('Проверьте номер');
  const r = await api<{ mask: string }>(
    'PUT',
    'bind',
    { phone, proof: await phoneProof(phone, pin, 'family'), key: link.key, name: link.name },
    token,
  );
  rememberPhone(link.user, phone, 'family');
  return r.mask;
}

export async function unbindPhone(token: string): Promise<void> {
  await api('DELETE', 'bind', undefined, token);
  try {
    localStorage.removeItem(savedPhoneKey('family'));
  } catch { /* приватный режим */ }
}

/** Администратор снимает привязку номера удалённого человека. */
export async function adminUnbindPhone(token: string, mxid: string): Promise<boolean> {
  const r = await api<{ removed: boolean }>('DELETE', `user/${encodeURIComponent(mxid)}`, undefined, token);
  return r.removed;
}

/**
 * Администратор задаёт новый PIN: вход по логину (у игрока — по нику) и этому PIN.
 * Игрока ищем в базе игроков; не нашли — человек из семьи.
 */
export async function adminSetPin(token: string, link: PersonalLink, pin: string): Promise<void> {
  const body = (kind: PhoneKind) =>
    phoneProof(link.user, pin, kind).then((proof) => ({ user: link.user, proof, key: link.key, name: link.name }));
  const nick = normalizeLogin(link.user) === link.user;
  if (nick) {
    const r = await api<{ updated: boolean }>('POST', 'admin-pin', await body('player'), token, 'player');
    if (r.updated) return;
  }
  await api('POST', 'admin-pin', await body('family'), token);
}

export interface LoginInfo {
  via: 'phone' | 'login' | 'none';
  mask?: string;
  player?: boolean;
}

/** Как входит каждый человек (для админа): маска номера или логин; ключ — логин без @сервера. */
export async function adminLogins(token: string): Promise<Map<string, LoginInfo>> {
  type Row = { user: string; via: LoginInfo['via']; mask?: string };
  const [family, players] = await Promise.all([
    api<{ logins: Row[] }>('GET', 'logins', undefined, token).catch(() => ({ logins: [] as Row[] })),
    api<{ logins: Row[] }>('GET', 'logins', undefined, token, 'player').catch(() => ({ logins: [] as Row[] })),
  ]);
  const out = new Map<string, LoginInfo>();
  for (const r of players.logins) out.set(r.user, { via: r.via, mask: r.mask, player: true });
  for (const r of family.logins) if (!out.has(r.user) || out.get(r.user)!.via === 'none') out.set(r.user, { via: r.via, mask: r.mask });
  return out;
}

/** Проверка PIN: заходим с выведенным паролем и сразу закрываем этот лишний сеанс. */
export async function verifyPin(link: PersonalLink, pin: string): Promise<void> {
  await checkPassword(link.user, await pinPassword(link, pin), 'Неверный PIN');
}

/** Подходит ли пароль: пробный вход и сразу выход. Неверный пароль — ошибка с текстом wrong. */
export async function checkPassword(user: string, password: string, wrong: string): Promise<void> {
  const { homeserverUrl } = await loadConfig();
  const base = homeserverUrl.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await fetch(`${base}/_matrix/client/v3/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user },
        password,
        initial_device_display_name: 'Redline: проверка входа',
      }),
    });
  } catch {
    throw new Error('Нет связи с сервером');
  }
  if (res.status === 403) {
    const err = (await res.json().catch(() => null)) as { errcode?: string } | null;
    throw new Error(err?.errcode === 'M_USER_DEACTIVATED' ? ACCOUNT_DELETED : wrong);
  }
  if (res.status === 429) {
    const lim = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(lim?.error || 'Слишком много попыток входа. Попробуйте позже.');
  }
  const data = (await res.json().catch(() => null)) as { access_token?: string } | null;
  if (!res.ok || !data?.access_token) throw new Error('Не удалось проверить вход');
  await fetch(`${base}/_matrix/client/v3/logout`, {
    method: 'POST',
    headers: { authorization: `Bearer ${data.access_token}`, 'content-type': 'application/json' },
    body: '{}',
  }).catch(() => console.warn('Не удалось закрыть проверочный сеанс'));
}

/**
 * Регистрация игрока Minecraft: ник = логин. Ключ и пароль считаются здесь, аккаунт создаёт сервер
 * (секрет регистрации туда не уходит). Дальше вход идёт как по обычной ссылке.
 */
export async function registerPlayer(nickInput: string, pin: string): Promise<PersonalLink> {
  const nick = nickInput.trim();
  const login = normalizeLogin(nick);
  if (!login) throw new Error('Ник: латиница, цифры и _, от 3 до 16 символов');
  const link: PersonalLink = { ...newPerson(nick, login), token: NO_TOKEN, kind: 'player' };
  await api('POST', 'register', {
    login,
    name: nick,
    password: await pinPassword(link, pin),
    proof: await phoneProof(login, pin, 'player'),
    key: link.key,
  }, undefined, 'player');
  rememberPhone(login, login, 'player');
  return link;
}
