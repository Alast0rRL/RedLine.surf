import { useEffect } from 'react';
import { isParentOrigin } from '../lib/embed';
import { useHashRoute } from '../hooks/useHashRoute';
import { Waves } from '../components/Waves';
import { RedHeadHome } from '../redhead/v3/RedHeadHome';
import { RedHeadScreen } from '../redhead/RedHeadScreen';
import { MonitorScreen } from '../redhead/MonitorScreen';
import { useRedHeadClient } from '../redhead/clientContext';
import { startOutbox } from '../redhead/outbox';

/** Корень отдельного сайта RedHead: тот же каркас `.app`, что и в чате, но только экраны RedHead. */
export function SiteApp() {
  const route = useHashRoute();
  const client = useRedHeadClient();
  // записи, сделанные без связи, досылаются с любого экрана
  useEffect(() => startOutbox(client), [client]);
  // чат (родитель) переключает экран RedHead без перезагрузки iframe
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source !== window.parent || !isParentOrigin(e.origin)) return;
      const d = e.data as { type?: string; hash?: unknown } | null;
      if (d?.type === 'rl:redhead-nav' && typeof d.hash === 'string' && /^#\/(redhead|mari)(\/[a-z]+)?$/.test(d.hash)) location.hash = d.hash;
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);
  return (
    <div className="app app--rhsite" data-view="detail">
      {/* на телефоне — как в чате: в открытой переписке волн нет */}
      <Waves className={route.name === 'redhead-chat' ? 'app__waves' : 'app__waves app__waves--phone'} />
      {route.name === 'redhead-chat' ? (
        <RedHeadScreen />
      ) : route.name === 'redhead-monitor' ? (
        <MonitorScreen />
      ) : (
        <RedHeadHome route={route.name === 'redhead' ? route : { name: 'redhead' }} />
      )}
    </div>
  );
}
