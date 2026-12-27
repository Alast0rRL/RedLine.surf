import type { MatrixClient } from 'matrix-js-sdk';
import type { RedHeadItem } from '../api';
import { sendOrQueue, type OutboxDraft } from '../outbox';

/** Номер текущей серии попыток: та же еда повторно — тот же номер (и после закрытия окна). */
let series: { key: string; id: string } | null = null;

export const newId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Отметка самой еды: другой текст или другое фото — новая серия. */
export const payloadKey = (p: string | File): string => (typeof p === 'string' ? `t:${p}` : `f:${p.name}:${p.size}:${p.lastModified}`);

/**
 * Отправка еды без дублей: повтор после ошибки идёт с тем же номером, сервер второй раз не запишет.
 * null — связи нет, еда ждёт в очереди.
 */
export function useFoodSubmit(client: MatrixClient) {
  return async (
    key: string,
    draft: OutboxDraft,
    send: (requestId: string, at: string) => Promise<{ items: RedHeadItem[] }>,
  ): Promise<RedHeadItem[] | null> => {
    if (series?.key !== key) series = { key, id: newId() };
    const r = await sendOrQueue(client, { ...draft, id: series.id }, send);
    series = null;
    return r.queued ? null : r.result.items;
  };
}
