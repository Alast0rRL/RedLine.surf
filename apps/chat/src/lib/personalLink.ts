/** Личная ссылка: тип и разбор без тяжёлых импортов (нужны роутеру, в том числе сайту RedHead без Matrix). */

export type LinkKind = 'family' | 'player';

export interface PersonalLink {
  user: string;
  key: string;
  token: string;
  name: string;
  kind?: LinkKind;
}

/** Логин в личной ссылке: раньше всегда с хвостом `.<12 hex>`, теперь просто `ded`, `ded2`. */
const USER_RE = /^[a-z0-9][a-z0-9._=-]{0,31}$/;
const KEY_RE = /^[0-9a-f]{32}$/;
const TOKEN_RE = /^[A-Za-z0-9]{16}$/;

export function isPersonalLink(value: unknown): value is PersonalLink {
  const v = value as Partial<PersonalLink> | null;
  return (
    typeof v?.user === 'string' && USER_RE.test(v.user) &&
    typeof v.key === 'string' && KEY_RE.test(v.key) &&
    typeof v.token === 'string' && TOKEN_RE.test(v.token) &&
    typeof v.name === 'string' && v.name.length > 0 && v.name.length <= 80 &&
    (v.kind === undefined || v.kind === 'family' || v.kind === 'player')
  );
}

/** Принимает и hash, и целую ссылку, вставленную в поле. */
export function parseLink(input: string): PersonalLink | null {
  const m = /#\/p\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)/.exec(input);
  if (!m) return null;
  try {
    const link = { user: m[1], key: m[2], token: m[3], name: decodeURIComponent(m[4]) };
    return isPersonalLink(link) ? link : null;
  } catch {
    return null;
  }
}
