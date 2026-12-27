import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useMatrix } from './state/MatrixContext';
import { attach as attachCall, detach as detachCall } from './call/CallManager';
import { CallOverlay } from './call/CallOverlay';
import { attachAdminForceJoin } from './lib/adminAutoJoin';
import { attachAutoJoin } from './lib/autoJoin';
import { navigate, useHashRoute } from './hooks/useHashRoute';
import { useEdgeSwipeBack } from './hooks/useEdgeSwipeBack';
import { Button, Card, Icon, Modal, RedLines } from './components/ui';
import { Waves } from './components/Waves';
import { UpdateBanner } from './components/UpdateBanner';
import { useSmoothWheelSelector } from './hooks/useSmoothWheel';
import { useNativeEvents } from './hooks/useNativeEvents';
import { isPinUser } from './lib/pin';
import { callsEnabled, getConfig } from './config';
import { start as startCall } from './call/CallManager';
import { openDm } from './lib/rooms';
import { ThemeToggle } from './components/ThemeToggle';
import { McRegister } from './screens/McRegister';
import { SplashOverlay } from './screens/Splash';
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
// RedHead — отдельный сайт (redhead.redline.surf) в iframe, только для владельца: см. screens/RedHeadFrame.
import { isTgConnected } from './tg/client';
import { useTgVersion } from './tg/hooks';
import { PushPrompt } from './components/PushPrompt';
import { syncNativeSoundsOnStart } from './lib/nativeSounds';
import { getNotifySound, getRingtone } from './lib/sounds';
import { RedHeadFrame } from './screens/RedHeadFrame';
import { RedHeadBackgroundSender } from './screens/RedHeadBackgroundSender';
import { readOutboxCount, subscribeOutboxCount } from './lib/redheadOutboxCount';
import { LoginConfirmModal } from './redhead/v3/LoginConfirmModal';

// звуки, выбранные в настройках раньше, — в каналы Android-приложения (один раз при запуске)
syncNativeSoundsOnStart(getNotifySound(), getRingtone());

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
    const stopAutoJoin = attachAutoJoin(client);
    const stopAdminForceJoin = attachAdminForceJoin(client);
    return () => {
      stopAdminForceJoin();
      stopAutoJoin();
      detachCall();
    };
  }, [status, client]);
  if (status !== 'ready' || !client) return null;
  return <CallOverlay />;
}

function AppContent() {
  const { status, error, progress, client } = useMatrix();
  const [splashMounted, setSplashMounted] = useState(true);
  const [splashReady, setSplashReady] = useState(false);
  const [outboxCount, setOutboxCount] = useState(readOutboxCount);

  useEffect(() => subscribeOutboxCount(setOutboxCount), []);

  // Показываем оверлей на boot/starting/fatal; на ready/logged-out запускаем выход.
  useEffect(() => {
    if (status === 'boot' || status === 'starting') {
      setSplashMounted(true);
      setSplashReady(false);
      return;
    }
    if (status === 'fatal') {
      setSplashMounted(true);
      setSplashReady(false);
      return;
    }
    if (status === 'ready' || status === 'logged-out') {
      setSplashMounted(true);
      // выход — когда экран под заставкой уже отрисован и поток свободен: первый рендер приложения
      // занимает телефон на ~100 мс, и если выход стартует одновременно, линия выхода замирает
      let raf = 0;
      let idle = 0;
      const hasIdle = 'requestIdleCallback' in window;
      const go = () => setSplashReady(true);
      // страховка: в фоне кадры не идут — не держим заставку дольше секунды
      const fallback = window.setTimeout(go, 1000);
      raf = requestAnimationFrame(() => {
        raf = requestAnimationFrame(() => {
          if (hasIdle) idle = window.requestIdleCallback(go, { timeout: 700 });
          else idle = window.setTimeout(go, 120);
        });
      });
      return () => {
        window.clearTimeout(fallback);
        cancelAnimationFrame(raf);
        if (hasIdle) window.cancelIdleCallback(idle);
        else window.clearTimeout(idle);
      };
    }
  }, [status]);
  const route = useHashRoute();
  const isRedHeadOwner = !!client && !!getConfig().mariOwner && client.getUserId() === getConfig().mariOwner;
  const redheadRoute = route.name === 'redhead' || route.name === 'redhead-chat' || route.name === 'redhead-monitor';
  // не владелец на экране RedHead — уходим в список чатов
  useEffect(() => {
    if (status === 'ready' && client && redheadRoute && !isRedHeadOwner) navigate.list();
  }, [status, client, redheadRoute, isRedHeadOwner]);

  // Домашний экран: ссылка вида #/call/@user:server открывает ЛС и сразу начинает видеозвонок.
  const callRouteHandled = useRef<string | null>(null);
  useEffect(() => {
    if (route.name !== 'call') callRouteHandled.current = null; // повторное нажатие кнопки снова звонит
    if (status !== 'ready' || !client || route.name !== 'call') return;
    if (callRouteHandled.current === route.userId) return;
    callRouteHandled.current = route.userId;
    if (!callsEnabled()) {
      navigate.user(route.userId);
      return;
    }
    void (async () => {
      try {
        const roomId = await openDm(client, route.userId);
        navigate.room(roomId);
        await startCall(roomId, true);
      } catch (e) {
        console.warn('home-call route failed', e);
        navigate.list();
      }
    })();
  }, [status, client, route]);
  useEdgeSwipeBack();
  useTgVersion();
  useSmoothWheelSelector('.settings');
  useNativeEvents(client);

  // клик по уведомлению: service worker просит открыть комнату или раздел
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'open-room' && typeof e.data.roomId === 'string') {
        navigate.room(e.data.roomId);
        return;
      }
      if (e.data?.type === 'open-route' && typeof e.data.route === 'string') {
        location.hash = e.data.route.replace(/^\/?#?/, '');
      }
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

  const splashText = status === 'starting' ? (progress ?? 'Синхронизация…') : undefined;
  const splashError = status === 'fatal' ? error : null;
  // fatal держит сплэш без выхода; ready/logged-out — играем выход поверх целевого экрана.
  const splashShouldExit = splashReady && status !== 'fatal';

  let loggedOutScreen: ReactElement | null = null;
  if (status === 'logged-out') {
    if (route.name === 'join') loggedOutScreen = <JoinFamily code={route.code} />;
    else if (route.name === 'personal') {
      loggedOutScreen = <PinEntry key={route.link.user + route.link.key} link={route.link} />;
    } else if (route.name === 'mc') loggedOutScreen = <McRegister />;
    else if (route.name === 'mc-login') loggedOutScreen = <Login mode="mc" />;
    else if (route.name === 'family-login') loggedOutScreen = <Login mode="family" />;
    else if (route.name === 'old-invite') {
      loggedOutScreen = (
        <main className="screen login">
          <RedLines />
          <ThemeToggle className="screen__theme" />
          <Card solid className="login__card">
            <p className="login__note">Ссылка устарела. Попроси новую</p>
          </Card>
          <Waves />
        </main>
      );
    } else loggedOutScreen = <Login mode="any" />;
  }

  const showReadyApp = status === 'ready' && route.name !== 'old-invite';
  const showPersonalReady = showReadyApp && route.name === 'personal';

  let readyApp: ReactElement | null = null;
  if (showPersonalReady) {
    const userId = client?.getUserId();
    const ownName = userId ? client?.getUser(userId)?.displayName : null;
    readyApp = (
      <div className="app" data-view="detail">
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
  } else if (showReadyApp) {
    const tgOn = isTgConnected();
    const onTg = tgOn && (route.name === 'tg' || route.name === 'tg-chat');
    const isList = route.name === 'list' || route.name === 'start' || route.name === 'tg';
    const view = isList ? 'list' : 'detail';
    const roomId = route.name === 'room' || route.name === 'room-info' || route.name === 'room-media' ? route.roomId : undefined;
    // «Чаты» и Telegram — две страницы одной ленты: обе живут всё время, между ними листаем пальцем
    readyApp = (
      <div className="app" data-view={view}>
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
            {client && isRedHeadOwner && redheadRoute && <RedHeadFrame route={route} client={client} />}
            {(isList || route.name === 'call') && (
              <section className="pane pane--room pane--placeholder" aria-hidden="true">
                <p>Выберите чат</p>
              </section>
            )}
          </>
        )}
      </div>
    );
  }

  // Под оверлеем рендерим целевой экран, чтобы затвор открывал реальное приложение/логин.
  const beneath = status === 'logged-out' ? loggedOutScreen : readyApp;

  return (
    <>
      {beneath}
      {/* Подтверждение входа в Redline ID прямо в чате (только владельцу); на экране RedHead окно показывает сам сайт RedHead */}
      {showReadyApp && client && isRedHeadOwner && !redheadRoute && <LoginConfirmModal client={client} />}
      {showReadyApp && client && isRedHeadOwner && !redheadRoute && outboxCount > 0 && (
        <RedHeadBackgroundSender client={client} />
      )}
      {splashMounted && (
        <SplashOverlay
          text={splashText}
          error={splashError}
          ready={splashShouldExit}
          onExited={() => setSplashMounted(false)}
        />
      )}
    </>
  );
}

export function App() {
  return <><AppContent /><CallHost /><UpdateBanner /></>;
}
