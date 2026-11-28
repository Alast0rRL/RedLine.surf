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

export async function joinRoleRooms(client: MatrixClient): Promise<void> {
  try {
    const token = client.getAccessToken();
    if (!token) return;
    const mine = await getMyRoles(token);
    const joined = new Set<string>();
    for (const room of client.getRooms()) {
      const alias = room.getCanonicalAlias();
      if (alias) joined.add(alias);
      for (const event of room.currentState.getStateEvents('m.room.canonical_alias')) {
        const content = event.getContent<{ alias?: string; alt_aliases?: string[] }>();
        if (content.alias) joined.add(content.alias);
        for (const alt of content.alt_aliases ?? []) joined.add(alt);
      }
    }
    for (const alias of mine.rooms ?? []) {
      if (!alias || joined.has(alias)) continue;
      try {
        await client.joinRoom(alias);
        joined.add(alias);
      } catch {}
    }
  } catch {}
}
