import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useClient, useMatrix } from '../state/MatrixContext';
import {
  getMyRoles, getRoles, getUsersRoles, roleCacheSnapshot, subscribeRoleCache, type Role,
} from '../lib/roles';

export { invalidateRoleCache } from '../lib/roles';

const TTL = 5 * 60 * 1000;

interface Cached<T> { value: T; at: number; epoch: number }
interface Pending<T> { promise: Promise<T>; epoch: number }

const definitions = new Map<string, Cached<Role[]>>();
const userRoleIds = new Map<string, Cached<string[]>>();
const admins = new Map<string, Cached<boolean>>();

let definitionsPending: Pending<Role[]> | null = null;
const usersPending = new Map<string, Pending<void>>();
let adminPending: Pending<boolean> | null = null;

const keyOf = (token: string, id: string) => `${token}\u0000${id}`;

function fresh<T>(entry: Cached<T> | undefined, epoch: number): entry is Cached<T> {
  return !!entry && entry.epoch === epoch && Date.now() - entry.at < TTL;
}

function ensureDefinitions(token: string, epoch: number): Promise<Role[]> {
  const cached = definitions.get(token);
  if (fresh(cached, epoch)) return Promise.resolve(cached.value);
  if (definitionsPending?.epoch === epoch) return definitionsPending.promise;
  const started = epoch;
  const promise = getRoles(token)
    .then((roles) => {
      definitions.set(token, { value: roles, at: Date.now(), epoch: started });
      return roles;
    })
    .catch((): Role[] => []);
  definitionsPending = { promise, epoch: started };
  void promise.finally(() => {
    if (definitionsPending?.promise === promise) definitionsPending = null;
  });
  return promise;
}

function ensureUserRoleIds(token: string, ids: string[], epoch: number): Promise<void> {
  const waiting: Promise<void>[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    if (fresh(userRoleIds.get(keyOf(token, id)), epoch)) continue;
    const pending = usersPending.get(keyOf(token, id));
    if (pending?.epoch === epoch) waiting.push(pending.promise);
    else missing.push(id);
  }
  if (missing.length) {
    const batches: string[][] = [];
    for (let i = 0; i < missing.length; i += 200) batches.push(missing.slice(i, i + 200));
    const started = epoch;
    const promise = Promise.all(batches.map((batch) => getUsersRoles(token, batch)))
      .then((parts) => {
        const data: Record<string, string[]> = {};
        for (const part of parts) Object.assign(data, part);
        const at = Date.now();
        for (const id of missing) {
          const roles = data[id];
          userRoleIds.set(keyOf(token, id), { value: Array.isArray(roles) ? roles : [], at, epoch: started });
        }
      })
      .catch(() => undefined);
    for (const id of missing) usersPending.set(keyOf(token, id), { promise, epoch: started });
    void promise.finally(() => {
      for (const id of missing) {
        const pending = usersPending.get(keyOf(token, id));
        if (pending?.promise === promise) usersPending.delete(keyOf(token, id));
      }
    });
    waiting.push(promise);
  }
  return Promise.all(waiting).then(() => undefined);
}

function ensureAdmin(token: string, epoch: number): Promise<boolean> {
  const cached = admins.get(token);
  if (fresh(cached, epoch)) return Promise.resolve(cached.value);
  if (adminPending?.epoch === epoch) return adminPending.promise;
  const started = epoch;
  const promise = getMyRoles(token)
    .then((me) => {
      const value = !!me.admin;
      admins.set(token, { value, at: Date.now(), epoch: started });
      return value;
    })
    .catch(() => false);
  adminPending = { promise, epoch: started };
  void promise.finally(() => {
    if (adminPending?.promise === promise) adminPending = null;
  });
  return promise;
}

export function useUserRoles(userIds: string[]): Record<string, Role[]> {
  const client = useClient();
  const token = client.getAccessToken();
  const epoch = useSyncExternalStore(subscribeRoleCache, roleCacheSnapshot);
  const key = useMemo(() => [...new Set(userIds)].filter(Boolean).sort().join('\u0000'), [userIds]);
  const ids = useMemo(() => (key ? key.split('\u0000') : []), [key]);
  const [version, bump] = useState(0);

  useEffect(() => {
    if (!token || !ids.length) return;
    let alive = true;
    void Promise.all([ensureDefinitions(token, epoch), ensureUserRoleIds(token, ids, epoch)])
      .then(() => {
        if (alive) bump((v) => v + 1);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [token, key, ids, epoch]);

  return useMemo(() => {
    const defs = (token ? definitions.get(token) : undefined)?.value ?? [];
    const out: Record<string, Role[]> = {};
    for (const id of ids) {
      const own = new Set(userRoleIds.get(keyOf(token ?? '', id))?.value ?? []);
      out[id] = defs.filter((role) => own.has(role.id)).sort((a, b) => b.position - a.position);
    }
    return out;
  }, [token, ids, version, epoch]);
}

export function useMyAdmin(): boolean {
  const { client } = useMatrix();
  const token = client?.getAccessToken();
  const epoch = useSyncExternalStore(subscribeRoleCache, roleCacheSnapshot);
  const [admin, setAdmin] = useState(false);

  useEffect(() => {
    if (!token) {
      setAdmin(false);
      return;
    }
    setAdmin(false);
    let alive = true;
    void ensureAdmin(token, epoch).then((value) => {
      if (alive) setAdmin(value);
    });
    return () => {
      alive = false;
    };
  }, [token, epoch]);

  return admin;
}

/** Свои роли (с ролью по умолчанию, как их считает сервер). Пока не загрузились — пусто. */
export function useMyRoleIds(): string[] {
  const { client } = useMatrix();
  const token = client?.getAccessToken();
  const epoch = useSyncExternalStore(subscribeRoleCache, roleCacheSnapshot);
  const [ids, setIds] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    setIds([]);
    if (token) void getMyRoles(token).then((me) => { if (alive) setIds(me.roles ?? []); }).catch(() => {});
    return () => { alive = false; };
  }, [token, epoch]);

  return ids;
}
