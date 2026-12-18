import { useEffect } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { getPushDescriptor } from './push';

/**
 * Записать это устройство у RedHead для push-уведомлений (канал «RedHead» со своим звуком).
 * Остаётся в чате: сайт RedHead в iframe токена Matrix не имеет. Ошибки молча пропускаем.
 */
export function useRedHeadPush(client: MatrixClient): void {
  useEffect(() => {
    const token = client.getAccessToken();
    if (!token) return;
    let done = false;
    (async () => {
      try {
        const d = await getPushDescriptor();
        if (!d || done) return;
        await fetch('/mari/devices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(d),
        });
      } catch {
        /* RedHead не настроена или нет push — не мешаем */
      }
    })();
    return () => {
      done = true;
    };
  }, [client]);
}
