import { useRef } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { RedHeadAuthError, getHistory, type RedHeadItem } from '../api';

/** Отметка сегодняшних записей еды: изменилась — значит, что-то записалось. */
async function foodMark(client: MatrixClient): Promise<string> {
  const h = await getHistory(client, 'food');
  return h.kind === 'food' ? JSON.stringify(h.meals.map((m) => [m.id, m.kcal, m.items.length])) : '';
}

/** Номер текущей серии попыток: та же еда повторно — тот же номер (и после закрытия окна). */
let series: { key: string; id: string } | null = null;

export const newId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Отметка самой еды: другой текст или другое фото — новая серия. */
export const payloadKey = (p: string | File): string => (typeof p === 'string' ? `t:${p}` : `f:${p.name}:${p.size}:${p.lastModified}`);

/**
 * Отправка еды без дублей: после ошибки или таймаута сначала перечитываем историю.
 * null — ответ потерялся, но еда записалась. Не удалось проверить — следующая отправка начнёт с проверки.
 */
export function useFoodSubmit(client: MatrixClient) {
  const unchecked = useRef<string | null>(null);
  return async (key: string, send: (requestId: string) => Promise<{ items: RedHeadItem[] }>): Promise<RedHeadItem[] | null> => {
    if (unchecked.current !== null) {
      const changed = (await foodMark(client)) !== unchecked.current;
      unchecked.current = null;
      if (changed) {
        series = null;
        throw new Error('Прошлая отправка всё-таки дошла — проверьте записи, прежде чем повторять');
      }
    }
    const before = await foodMark(client);
    if (series?.key !== key) series = { key, id: newId() };
    try {
      const { items } = await send(series.id);
      series = null;
      return items;
    } catch (e) {
      if (e instanceof RedHeadAuthError) throw e;
      try {
        if ((await foodMark(client)) !== before) {
          series = null;
          return null;
        }
      } catch {
        unchecked.current = before;
      }
      throw e;
    }
  };
}
