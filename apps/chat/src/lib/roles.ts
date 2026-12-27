import type { MatrixClient } from 'matrix-js-sdk';

export interface Role { id: string; name: string; color: string; position: number; contacts: string[]; rooms: string[]; manage?: boolean }
export interface MyRoles { roles: string[]; rooms: string[]; admin: boolean }
export interface RoleUser { user_id: string; roles: string[] }
export type NewRole = Pick<Role, 'id' | 'name' | 'color' | 'contacts' | 'rooms'> & { position?: number; manage?: boolean };

let cacheEpoch = 0;
const listeners = new Set<() => void>();

export function roleCacheSnapshot(): number {
  return cacheEpoch;
}

export function subscribeRoleCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function invalidateRoleCache(): void {
  cacheEpoch += 1;
  for (const listener of [...listeners]) listener();
}

function changed<T>(request: Promise<T>): Promise<T> {
  return request.then((value) => {
    invalidateRoleCache();
    return value;
  });
}

async function api<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/roles/${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Нет связи с сервером');
  }
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !data) throw new Error(data?.error || 'Не удалось выполнить запрос');
  return data;
}

export function getRoles(token: string): Promise<Role[]> {
  return api<{ roles: Role[] }>('GET', '', token).then((data) => data.roles ?? []);
}

export function getMyRoles(token: string): Promise<MyRoles> {
  return api<MyRoles>('GET', 'me', token);
}

/** Решает сервер по ролям: принимать ли личный чат от этого человека сразу. */
export function shouldAutoAccept(token: string, inviter: string): Promise<boolean> {
  return api<{ accept: boolean }>('GET', `auto-accept?${new URLSearchParams({ inviter })}`, token)
    .then((data) => data.accept === true);
}

export async function getUsersRoles(token: string, ids: string[]): Promise<Record<string, string[]>> {
  const unique = [...new Set(ids)].filter(Boolean);
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += 200) batches.push(unique.slice(i, i + 200));
  const parts = await Promise.all(batches.map((batch) =>
    api<{ users: Record<string, string[]> }>('GET', `users?${new URLSearchParams({ ids: batch.join(',') })}`, token),
  ));
  const out: Record<string, string[]> = {};
  for (const part of parts) Object.assign(out, part.users ?? {});
  return out;
}

export function getAllRoleUsers(token: string): Promise<RoleUser[]> {
  return api<{ users: RoleUser[] }>('GET', 'all', token).then((data) => data.users ?? []);
}

export function setUserRoles(token: string, mxid: string, roles: string[]): Promise<void> {
  return changed(api('PUT', `user/${encodeURIComponent(mxid)}`, token, { roles })).then(() => undefined);
}

export function createRole(token: string, data: NewRole): Promise<Role> {
  return changed(api<{ role: Role }>('POST', '', token, data)).then((res) => res.role);
}

export function updateRole(
  token: string,
  id: string,
  patch: Partial<Pick<Role, 'name' | 'color' | 'contacts' | 'rooms' | 'position' | 'manage'>>,
): Promise<Role> {
  return changed(api<{ role: Role }>('PUT', encodeURIComponent(id), token, patch)).then((res) => res.role);
}

export function deleteRole(token: string, id: string): Promise<void> {
  return changed(api('DELETE', encodeURIComponent(id), token)).then(() => undefined);
}

/** Алиасы групп, в которых человек сейчас состоит (по текущему и альтернативным алиасам). */
function joinedAliases(client: MatrixClient): Map<string, string> {
  const out = new Map<string, string>();
  for (const room of client.getRooms()) {
    if (room.getMyMembership() !== 'join') continue;
    const ev = room.currentState.getStateEvents('m.room.canonical_alias', '');
    const c = ev?.getContent<{ alias?: string; alt_aliases?: string[] }>() ?? {};
    for (const a of [c.alias, ...(c.alt_aliases ?? [])]) if (a) out.set(a, room.roomId);
  }
  return out;
}

const isNotFound = (e: unknown) => (e as { errcode?: string })?.errcode === 'M_NOT_FOUND' || (e as { httpStatus?: number })?.httpStatus === 404;

/**
 * Человек с ролью всегда в группах этой роли: вступаем при каждом запуске (вышел — вернёт).
 * Группы ещё нет — её создаёт админ (он и владелец); у остальных просто не выйдет до его запуска.
 */
export async function joinRoleRooms(client: MatrixClient): Promise<void> {
  const token = client.getAccessToken();
  if (!token) return;
  let mine: MyRoles;
  try {
    mine = await getMyRoles(token);
  } catch {
    return;
  }
  const joined = joinedAliases(client);
  let roleNames: Map<string, string> | null = null;
  for (const alias of mine.rooms ?? []) {
    if (!alias || joined.has(alias)) continue;
    try {
      await client.joinRoom(alias);
    } catch (e) {
      if (!mine.admin || !isNotFound(e)) continue;
      // группы нет: админ создаёт её; название — имя роли, к которой она привязана
      try {
        roleNames ??= new Map((await getRoles(token)).flatMap((r) => r.rooms.map((a) => [a.replace(/^#/, '').split(':')[0], r.name] as const)));
        const local = alias.replace(/^#/, '').split(':')[0];
        await client.createRoom({
          name: roleNames.get(local) ?? local,
          room_alias_name: local,
          // вход открыт, но шлюз пускает только людей с этой ролью; в каталог не публикуем
          preset: 'public_chat' as never,
          visibility: 'private' as never,
        });
      } catch (err) {
        console.warn('Не удалось создать группу роли', err);
      }
    }
  }
}

/** Админ снял роль — убираем человека из её групп (админ владелец групп и может исключать). */
export async function leaveRemovedRoleRooms(client: MatrixClient, userId: string, removed: Role[]): Promise<void> {
  const joined = joinedAliases(client);
  for (const role of removed) {
    for (const a of role.rooms) {
      const local = a.replace(/^#/, '').split(':')[0];
      const roomId = [...joined].find(([alias]) => alias.replace(/^#/, '').split(':')[0] === local)?.[1];
      if (!roomId) continue;
      const member = client.getRoom(roomId)?.getMember(userId);
      if (!member || (member.membership !== 'join' && member.membership !== 'invite')) continue;
      await client.kick(roomId, userId, 'Роль снята').catch((e) => console.warn('kick failed', e));
    }
  }
}
