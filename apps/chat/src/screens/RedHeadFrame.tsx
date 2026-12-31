import { useEffect, useRef } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { navigate, type Route } from '../hooks/useHashRoute';
import { OPEN_SIDE_MENU } from '../lib/sideMenu';
import { clearNativeMealReminder, clearNativeWaterReminder, saveNativeTicket, setNativeTrips } from '../lib/native';
import { REDHEAD_ORIGIN, redheadHash, redheadSrc } from '../lib/redheadSite';
import { writeOutboxCount } from '../lib/redheadOutboxCount';
import { useRedHeadPush } from '../lib/redheadPush';

/** RedHead — отдельный сайт в iframe (только владельцу). Фрейм не перезагружается при смене экрана RedHead. */
export function RedHeadFrame({ route, client }: { route: Route; client: MatrixClient }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const initialSrc = useRef(redheadSrc(route));
  const hash = redheadHash(route);
  const lastHash = useRef(hash);

  useRedHeadPush(client);

  useEffect(() => {
    if (lastHash.current === hash) return;
    lastHash.current = hash;
    ref.current?.contentWindow?.postMessage({ type: 'rl:redhead-nav', hash }, REDHEAD_ORIGIN);
  }, [hash]);

  // Раздел из уведомления передан фрейму — адрес возвращаем на #/redhead, чтобы такое же уведомление
  // второй раз снова сменило маршрут и дошло до фрейма.
  useEffect(() => {
    if (route.name !== 'redhead' || !route.open) return;
    lastHash.current = '#/redhead';
    navigate.replace('#/redhead');
  }, [route]);

  const sendToken = () => {
    const token = client.getAccessToken();
    if (token) ref.current?.contentWindow?.postMessage({ type: 'rl:redhead-token', token }, REDHEAD_ORIGIN);
  };

  // Отступы от строки состояния и навигации оболочка Android ставит только на страницу чата — передаём их фрейму
  const sendInsets = () => {
    const css = getComputedStyle(document.documentElement);
    const px = (name: string) => parseFloat(css.getPropertyValue(name)) || 0;
    ref.current?.contentWindow?.postMessage(
      { type: 'rl:redhead-insets', top: px('--native-inset-top'), bottom: px('--native-inset-bottom') },
      REDHEAD_ORIGIN,
    );
  };
  useEffect(() => {
    const watch = new MutationObserver(sendInsets);
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== REDHEAD_ORIGIN || e.source !== ref.current?.contentWindow) return;
      const d = e.data as { type?: string; action?: string; json?: unknown; id?: unknown; data?: unknown; count?: unknown } | null;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'rl:redhead-hello') {
        sendInsets();
        sendToken();
      }
      else if (d.type === 'rl:redhead-outbox' && typeof d.count === 'number') writeOutboxCount(d.count);
      else if (d.type === 'rl:open-side-menu') window.dispatchEvent(new Event(OPEN_SIDE_MENU));
      else if (d.type === 'rl:native') {
        if (d.action === 'clear-water') clearNativeWaterReminder();
        else if (d.action === 'clear-meal') clearNativeMealReminder();
        else if (d.action === 'set-trips' && typeof d.json === 'string') setNativeTrips(d.json);
        else if (d.action === 'save-ticket' && typeof d.id === 'number' && typeof d.data === 'string') saveNativeTicket(d.id, d.data);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  return (
    <section className="pane pane--room" aria-label="RedHead">
      <iframe
        ref={ref}
        className="redhead-frame"
        title="RedHead"
        src={initialSrc.current}
        onLoad={() => {
          sendInsets();
          sendToken();
        }}
        allow="clipboard-write"
        style={{ border: 0, width: '100%', height: '100%' }}
      />
    </section>
  );
}
