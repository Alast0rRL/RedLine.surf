import { useEffect } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { getPushDescriptor } from '../lib/push';
import { registerDevice } from './api';

/**
 * Записать это устройство у Мари для push-уведомлений (канал «Мари» со своим звуком, SPEC 0.36).
 * Вызывается при открытии главного экрана и чата Мари; ошибки молча пропускаем — Мари может быть
 * не настроена, а чату Redline это мешать не должно.
 */
export function useMariPush(client: MatrixClient): void {
  useEffect(() => {
    let done = false;
    (async () => {
      try {
        const d = await getPushDescriptor();
        if (!d || done) return;
        await registerDevice(client, d);
      } catch {
        /* Мари не настроена или нет push — не мешаем */
      }
    })();
    return () => {
      done = true;
    };
  }, [client]);
}
