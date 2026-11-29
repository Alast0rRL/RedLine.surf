import { Button } from '../components/ui';
import { TgList } from './TgList';
import { TgChat } from './TgChat';
import { useTgReady } from './hooks';

/** Список Telegram — страница ленты рядом с «Чатами» (components/ListPager). */
export function TgListPage({ activeId }: { activeId?: number }) {
  const [ready, retry] = useTgReady();
  return <TgList ready={ready.state === 'ready'} activeId={activeId} connectError={ready.state === 'error' ? ready.error : null} onRetry={retry} />;
}

/** Правая панель Telegram: переписка или заглушка (на телефоне — только переписка). */
export function TgDetail({ peerId }: { peerId?: number }) {
  const [ready, retry] = useTgReady();
  const ok = ready.state === 'ready';
  if (peerId !== undefined) return <TgChat key={peerId} peerId={peerId} ready={ok} />;
  return (
    <section className="pane pane--room pane--placeholder" aria-hidden={ready.state !== 'error'}>
      {ready.state === 'error' ? (
        <div className="empty">
          <p>{ready.error}</p>
          <Button variant="primary" onClick={retry}>Повторить</Button>
        </div>
      ) : (
        <p>{ok ? 'Выберите чат' : 'Подключаемся к Telegram…'}</p>
      )}
    </section>
  );
}
