import { useRef } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { RedHeadAuthError, getHistory, type RedHeadItem } from '../api';

/** Отметка сегодняшних записей еды: изменилась — значит, что-то записалось. */
async function foodMark(client: MatrixClient): Promise<string> {
  const h = await getHistory(client, 'food');
  return h.kind === 'food' ? JSON.stringify(h.meals.map((m) => [m.id, m.kcal, m.items.length])) : '';
}

/**
 * Отправка еды без дублей: после ошибки или таймаута сначала перечитываем историю.
 * null — ответ потерялся, но еда записалась. Не удалось проверить — следующая отправка начнёт с проверки.
 */
export function useFoodSubmit(client: MatrixClient) {
  const unchecked = useRef<string | null>(null);
  return async (send: () => Promise<{ items: RedHeadItem[] }>): Promise<RedHeadItem[] | null> => {
    if (unchecked.current !== null) {
      const changed = (await foodMark(client)) !== unchecked.current;
      unchecked.current = null;
      if (changed) throw new Error('Прошлая отправка всё-таки дошла — проверьте записи, прежде чем повторять');
    }
    const before = await foodMark(client);
    try {
      return (await send()).items;
    } catch (e) {
      if (e instanceof RedHeadAuthError) throw e;
      try {
        if ((await foodMark(client)) !== before) return null;
      } catch {
        unchecked.current = before;
      }
      throw e;
    }
  };
}
