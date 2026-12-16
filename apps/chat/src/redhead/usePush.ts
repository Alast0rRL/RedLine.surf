import { useEffect } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { getPushDescriptor } from '../lib/push';
import { registerDevice } from './api';

/**
 * Записать это устройство у RedHead для push-уведомлений (канал «RedHead» со своим звуком, SPEC 0.36).
 * Вызывается при открытии главного экрана и чата RedHead; ошибки молча пропускаем — RedHead может быть
 * не настроена, а чату Redline это мешать не должно.
 */
export function useRedHeadPush(client: MatrixClient): void {
  useEffect(() => {
    if (!client.getAccessToken()) return; // сайт RedHead: токена нет, пушей нет
    let done = false;
    (async () => {
      try {
        const d = await getPushDescriptor();
        if (!d || done) return;
        await registerDevice(client, d);
      } catch {
        /* RedHead не настроена или нет push — не мешаем */
      }
    })();
    return () => {
      done = true;
    };
  }, [client]);
}
