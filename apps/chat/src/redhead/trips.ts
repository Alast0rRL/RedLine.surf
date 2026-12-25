/**
 * Поездки RedHead на клиенте: последний список с сервера лежит в localStorage (карточка работает без сети),
 * PDF билетов заранее складываются в Cache API, нативная часть получает список для уведомления и будильника.
 */
import { useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { nativeApi, saveNativeTicket, setNativeTrips } from '../lib/native';
import { fetchTicket, getDashboard, type Trip } from './api';

const KEY = 'rh.trips';
const TICKETS = 'rl-tickets-v1';

function read(): Trip[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as Trip[]) : [];
  } catch {
    return [];
  }
}

let current = read();
const listeners = new Set<() => void>();

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useTrips = (): Trip[] => useSyncExternalStore(subscribe, () => current);

/** Свежий список с сервера. Нативной части отдаём каждый раз: будильник ставится, только пока приложение открыто. */
export function saveTrips(client: MatrixClient, trips: Trip[]): void {
  const json = JSON.stringify(trips);
  if (json !== JSON.stringify(current)) {
    current = trips;
    listeners.forEach((l) => l());
  }
  try {
    localStorage.setItem(KEY, json);
  } catch {
    /* нет места — не страшно */
  }
  setNativeTrips(json);
  void prefetchTickets(client, trips);
}

export async function refreshTrips(client: MatrixClient): Promise<void> {
  try {
    const d = await getDashboard(client);
    if (Array.isArray(d.trips)) saveTrips(client, d.trips);
  } catch {
    /* нет сети — остаётся сохранённое */
  }
}

/** Токен отправляем только на свой адрес билета. */
const ticketUrl = (t: Trip): string | null => (t.ticket_url?.startsWith('/mari/ticket/') ? t.ticket_url : null);

/** Билеты, уже отданные нативной части за это посещение: «id:адрес». */
const handed = new Set<string>();

const toDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Не удалось прочитать билет'));
    reader.readAsDataURL(blob);
  });

async function prefetchTickets(client: MatrixClient, trips: Trip[]): Promise<void> {
  // поездка пропала — нативная копия удалена вместе с ней
  for (const key of handed) if (!trips.some((t) => key === `${t.id}:${t.ticket_url}`)) handed.delete(key);
  try {
    const cache = typeof caches === 'undefined' ? null : await caches.open(TICKETS);
    const wanted = new Set<string>();
    for (const t of trips) {
      const url = ticketUrl(t);
      if (!url) continue;
      wanted.add(new URL(url, location.origin).href);
      const key = `${t.id}:${url}`;
      try {
        let res = await cache?.match(url);
        if (!res) {
          if (!cache && handed.has(key)) continue;
          res = await fetchTicket(client, url);
          await cache?.put(url, res.clone());
        }
        if (!handed.has(key) && saveNativeTicket(t.id, await toDataUrl(await res.blob()))) handed.add(key);
      } catch {
        /* скачаем в следующий раз */
      }
    }
    if (cache) for (const req of await cache.keys()) if (!wanted.has(req.url)) await cache.delete(req);
  } catch {
    /* кеш необязателен */
  }
}

async function ticketBlob(client: MatrixClient, url: string): Promise<Blob> {
  try {
    const hit = typeof caches === 'undefined' ? undefined : await (await caches.open(TICKETS)).match(url);
    if (hit) return await hit.blob();
  } catch {
    /* кеш недоступен — берём из сети */
  }
  return (await fetchTicket(client, url)).blob();
}

/** Открыть билет: в приложении — сохранённую копию системным просмотрщиком PDF, в браузере — по blob-адресу. */
export async function openTicket(client: MatrixClient, trip: Trip): Promise<void> {
  if (nativeApi?.openTicket?.(trip.id)) return;
  const url = ticketUrl(trip);
  if (!url) return;
  const blob = await ticketBlob(client, url);
  if (nativeApi) {
    const data = await toDataUrl(blob);
    if (nativeApi.openTicket) {
      // копии ещё не было — сохраняем и открываем
      if (!nativeApi.saveTicket?.(trip.id, data) || !nativeApi.openTicket(trip.id)) throw new Error('Нечем открыть PDF');
    } else if (!nativeApi.saveFile(data, `ticket-${trip.id}.pdf`, 'application/pdf')) {
      throw new Error('Не удалось сохранить билет');
    }
    return;
  }
  const href = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 60_000);
}
