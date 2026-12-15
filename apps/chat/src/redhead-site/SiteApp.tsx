import { useHashRoute } from '../hooks/useHashRoute';
import { Waves } from '../components/Waves';
import { RedHeadHome } from '../redhead/v3/RedHeadHome';
import { RedHeadScreen } from '../redhead/RedHeadScreen';
import { MonitorScreen } from '../redhead/MonitorScreen';

/** Корень отдельного сайта RedHead: тот же каркас `.app`, что и в чате, но только экраны RedHead. */
export function SiteApp() {
  const route = useHashRoute();
  return (
    <div className="app" data-view="detail">
      <Waves className="app__waves" />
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
