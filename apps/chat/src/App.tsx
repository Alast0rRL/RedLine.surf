import { useEffect, useState } from 'react';
import { useMatrix } from './state/MatrixContext';
import { attach as attachCall, detach as detachCall } from './call/CallManager';
import { CallOverlay } from './call/CallOverlay';
import { navigate, useHashRoute } from './hooks/useHashRoute';
import { useEdgeSwipeBack } from './hooks/useEdgeSwipeBack';
import { Button, Card, Icon, Modal, RedLines } from './components/ui';
import { Blobs, Waves } from './components/Waves';
import { useSmoothWheelSelector } from './hooks/useSmoothWheel';
import { isPinUser } from './lib/pin';
import { ThemeToggle } from './components/ThemeToggle';
import { McRegister } from './screens/McRegister';
import { Splash } from './screens/Splash';
import { Login } from './screens/Login';
import { PinEntry } from './screens/PinEntry';
import { JoinFamily } from './screens/JoinFamily';
import { ChatList } from './screens/ChatList';
import { RoomView } from './screens/RoomView';
import { Settings } from './screens/Settings';
import { People } from './screens/People';
import { Roles } from './screens/Roles';
import { RoomInfo } from './screens/RoomInfo';
import { RoomMedia } from './screens/RoomMedia';
import { UserProfile } from './screens/UserProfile';
import { TgDetail, TgListPage } from './tg/TgArea';
import { ListPager } from './components/ListPager';
import { TgConnect } from './tg/TgConnect';
import { isTgConnected } from './tg/client';
import { useTgVersion } from './tg/hooks';
import { PushPrompt } from './components/PushPrompt';

const OFFLINE_DELAY_MS = 5000;

/** Тонкая полоска сверху: нет интернета или сервер не отвечает дольше 5 секунд. */
function OfflineBar() {
  const { syncProblem } = useMatrix();
  const [online, setOnline] = useState(() => navigator.onLine);
  const [stalled, setStalled] = useState(false);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);

  useEffect(() => {
    if (!syncProblem) {
      setStalled(false);
      return;
    }
    const t = window.setTimeout(() => setStalled(true), OFFLINE_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [syncProblem]);

  if (online && !stalled) return null;
  return (
    <div className="offline-bar" role="status">
      Нет связи — сообщения отправятся, когда интернет появится
    </div>
  );
}

/** Один раз на аккаунт: что делать после первого входа. */
function Onboarding() {
  const { client } = useMatrix();
  const userId = client?.getUserId() ?? null;
  const key = userId ? `rl.welcomed:${userId}` : null;
  const [open, setOpen] = useState(() => {
    if (!key) return false;
    try {
      return !localStorage.getItem(key);
    } catch {
      return false;
    }
  });
  if (!key || !userId) return null;
  const pin = isPinUser(userId);
  if (pin) return null;
  const done = (toSettings: boolean) => {
    try {
      localStorage.setItem(key, '1');
    } catch {
      /* без хранилища покажем снова — не страшно */
    }
    setOpen(false);
    if (toSettings) navigate.settings();
  };
  return (
    <Modal
      open={open}
      onClose={() => done(false)}
      title="Добро пожаловать в Redline"
      actions={
        <>
          <Button variant="primary" size="lg" onClick={() => done(true)}>Настроить</Button>
          <Button variant="ghost" size="lg" data-rl-close>Позже</Button>
        </>
      }
    >
      <div className="onboarding">
        <p>Перейдите на вход по номеру телефона и PIN: так переписка откроется на любом устройстве.</p>
        <ol>
          <li>В настройках нажмите «Перейти на номер и PIN».</li>
          <li>Пароль больше не понадобится.</li>
          <li>Номер никому не показывается.</li>
        </ol>
      </div>
    </Modal>
  );
}

/** Один фон на весь экран: у панелей своих линий нет. */
function AppLines() {
  // клавиатура (interactive-widget=resizes-content) уменьшает окно, а наклон и место линий считаются
  // от высоты — линии прыгали при входе в поиск. Высоту берём наибольшую, сбрасываем при повороте.
  useEffect(() => {
    const root = document.documentElement;
    let w = window.innerWidth;
    let h = window.innerHeight;
    const set = () => root.style.setProperty('--rl-lines-h', `${h}px`);
    set();
    const on = () => {
      if (window.innerWidth !== w) {
        w = window.innerWidth;
        h = window.innerHeight;
      } else h = Math.max(h, window.innerHeight);
      set();
    };
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return <RedLines noIntro speed={0.5} brightness={0.22} className="app__lines" />;
}

/** Звонок не привязан к маршруту: смена экрана не должна его обрывать. */
function CallHost() {
  const { status, client } = useMatrix();
  useEffect(() => {
    if (status !== 'ready' || !client) return;
    attachCall(client);
    return () => detachCall();
  }, [status, client]);
  if (status !== 'ready' || !client) return null;
  return <CallOverlay />;
}

function AppContent() {
  const { status, error, progress, client } = useMatrix();
  const route = useHashRoute();
  useEdgeSwipeBack();
  useTgVersion();
  useSmoothWheelSelector('.settings');

  // клик по уведомлению: service worker просит открыть комнату
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type !== 'open-room' || typeof e.data.roomId !== 'string') return;
      const roomId: string = e.data.roomId;
      navigate.room(roomId);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (status !== 'ready') return;
    const ownLocalpart = client?.getUserId()?.replace(/^@/, '').split(':')[0];
    if (
      route.name === 'old-invite' ||
      route.name === 'mc' ||
      route.name === 'mc-login' ||
      route.name === 'family-login' ||
      route.name === 'join' ||
      (route.name === 'personal' && ownLocalpart === route.link.user)
    ) {
      history.replaceState(null, '', '/#/');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  }, [status, route, client]);

  if (status === 'boot') return <Splash />;
  if (status === 'fatal') return <Splash error={error} />;
  if (status === 'logged-out') {
    if (route.name === 'join') return <JoinFamily code={route.code} />;
    if (route.name === 'personal') {
      return <PinEntry key={route.link.user + route.link.key} link={route.link} />;
    }
    if (route.name === 'mc') return <McRegister />;
    if (route.name === 'mc-login') return <Login mode="mc" />;
    if (route.name === 'family-login') return <Login mode="family" />;
    if (route.name === 'old-invite') {
      return (
        <main className="screen login">
          <Blobs className="screen__blobs" />
          <RedLines />
          <ThemeToggle className="screen__theme" />
          <div className="login__glow" aria-hidden="true" />
          <Card solid className="login__card">
            <p className="login__note">Ссылка устарела. Попроси новую</p>
          </Card>
          <Waves />
        </main>
      );
    }
    return <Login mode="any" />;
  }
  if (status === 'starting') return <Splash text={progress ?? 'Синхронизация…'} />;
  if (route.name === 'old-invite') return null;

  if (route.name === 'personal') {
    const userId = client?.getUserId();
    const ownName = userId ? client?.getUser(userId)?.displayName : null;
    return (
      <div className="app" data-view="detail">
        <Blobs className="app__blobs" />
        <Waves className="app__waves" />
        <AppLines />
        <OfflineBar />
        <Onboarding />
        <ChatList />
        <section className="pane pane--room" aria-label="Ссылка">
          <header className="topbar topbar--room">
            <Button variant="ghost" icon aria-label="Назад" onClick={() => { location.hash = '#/'; }}>
              <Icon name="back" />
            </Button>
            <span className="topbar__title"><span className="topbar__name">Ссылка</span></span>
          </header>
          <div className="settings">
            <Card solid className="settings-card">
              <p className="settings-card__text">На этом устройстве уже открыт чат: {ownName ?? ''}</p>
              <Button variant="primary" onClick={() => { location.hash = '#/'; }}>Перейти к чатам</Button>
            </Card>
          </div>
        </section>
      </div>
    );
  }

  const tgOn = isTgConnected();
  const onTg = tgOn && (route.name === 'tg' || route.name === 'tg-chat');
  const isList = route.name === 'list' || route.name === 'start' || route.name === 'tg';
  const view = isList ? 'list' : 'detail';
  const roomId = route.name === 'room' || route.name === 'room-info' || route.name === 'room-media' ? route.roomId : undefined;
  // «Чаты» и Telegram — две страницы одной ленты: обе живут всё время, между ними листаем пальцем
  return (
    <div className="app" data-view={view}>
      <Blobs className="app__blobs" />
      <Waves className="app__waves" />
      <AppLines />
      <OfflineBar />
      {!onTg && <><Onboarding /><PushPrompt /></>}
      <ListPager
        tab={onTg ? 'tg' : 'chats'}
        chats={<ChatList activeRoomId={roomId} />}
        tg={tgOn ? <TgListPage activeId={route.name === 'tg-chat' ? route.peerId : undefined} /> : null}
      />
      {onTg ? (
        <TgDetail peerId={route.name === 'tg-chat' ? route.peerId : undefined} />
      ) : (
        <>
          {route.name === 'room' && <RoomView key={route.roomId} roomId={route.roomId} />}
          {route.name === 'room-info' && <RoomInfo key={route.roomId} roomId={route.roomId} />}
          {route.name === 'room-media' && <RoomMedia key={route.roomId} roomId={route.roomId} />}
          {route.name === 'user' && <UserProfile key={route.userId} userId={route.userId} />}
          {route.name === 'settings' && <Settings />}
          {route.name === 'people' && <People />}
          {route.name === 'roles' && <Roles />}
          {route.name === 'tg-connect' && <TgConnect />}
          {isList && (
            <section className="pane pane--room pane--placeholder" aria-hidden="true">
              <p>Выберите чат</p>
            </section>
          )}
        </>
      )}
    </div>
  );
}

export function App() {
  return <><AppContent /><CallHost /></>;
}
