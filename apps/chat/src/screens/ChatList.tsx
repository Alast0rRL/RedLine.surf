import { useEffect, useLayoutEffect, useMemo, useRef, useState, type TouchEvent as RTouchEvent } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { createPortal } from 'react-dom';
import { useClient } from '../state/MatrixContext';
import { useRoomList, type RoomSummary } from '../hooks/useRoomList';
import { useSecurityState } from '../hooks/useSecurityState';
import { usePinUnlock } from '../hooks/usePinUnlock';
import { navigate, skipNextRouteTransition } from '../hooks/useHashRoute';
import { getClearedTs } from '../lib/clear';
import { formatListTime, previewText } from '../lib/events';
import { OPEN_SIDE_MENU } from '../lib/sideMenu';
export { OPEN_SIDE_MENU } from '../lib/sideMenu';
import { sweepExpiredInvites } from '../lib/invites';
import { ThemeToggle } from '../components/ThemeToggle';
import { ChatSwitch } from '../components/ChatSwitch';
import { isPinUser } from '../lib/pin';
import { isBotUser } from '../bots/registry';
import { leaveRoom, setRoomMuted, setRoomPinned } from '../lib/rooms';
import { Avatar, Button, Icon, toast } from '../components/ui';
import { APK_URL, shouldOfferApkInMenu } from '../components/AppDownload';
import { ExtraIcon, SavedAvatar } from '../components/extraIcons';
import { ensureSavedRoom, SAVED_NAME } from '../lib/saved';
import { NewChatModal } from './NewChat';
import { ConfirmDialog } from './infoParts';
import { InviteModal, useCanInvite } from '../components/InviteModal';
import { toggleTheme, useTheme } from '../lib/theme';
import { useSmoothWheel } from '../hooks/useSmoothWheel';
import { getConfig } from '../config';
import { ServiceLogo } from '../components/ServiceLogo';
import { EASE, exitThen, glide, glideMs } from '../lib/motion';
import '../styles/info.css';

export function roomAvatarMxc(room: Room, isDm: boolean): string | null {
  const own = room.getMxcAvatarUrl();
  if (own) return own;
  if (!isDm) return null;
  return room.getAvatarFallbackMember()?.getMxcAvatarUrl() ?? null;
}

const LONG_PRESS_MS = 450;

interface MenuState {
  s: RoomSummary;
  x: number;
  y: number;
}

function RoomRow({ client, s, active, onMenu }: { client: MatrixClient; s: RoomSummary; active: boolean; onMenu: (m: MenuState) => void }) {
  const { room, lastEvent, unread, isDm, pinned, muted, mentioned, saved } = s;
  const timer = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cancel = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  const me = client.getUserId();
  const pin = isPinUser(me);
  const sender = lastEvent?.getSender();
  const senderName = room.getMember(sender!)?.name;
  const from = pin ? (senderName && senderName !== sender ? senderName : 'Участник') : (senderName ?? sender ?? 'Участник');
  const prefix = saved ? '' : lastEvent && !isDm ? (sender === me ? 'Вы: ' : `${from}: `) : sender === me && lastEvent ? 'Вы: ' : '';
  const dmPeer = isDm ? room.getAvatarFallbackMember()?.userId : undefined;
  const pending = room.getPendingEvents().length > 0;

  return (
    <li>
      <a
        className={`chat-row${unread > 0 ? ' chat-row--unread' : ''}`}
        href={`#/room/${encodeURIComponent(room.roomId)}`}
        aria-current={active ? 'page' : undefined}
        onClick={(e) => {
          e.preventDefault();
          if (fired.current) {
            fired.current = false;
            return;
          }
          navigate.room(room.roomId);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (saved) return;
          cancel();
          fired.current = false;
          onMenu({ s, x: e.clientX, y: e.clientY });
        }}
        onPointerDown={(e) => {
          if (e.pointerType !== 'touch' || saved) return;
          fired.current = false;
          start.current = { x: e.clientX, y: e.clientY };
          cancel();
          timer.current = window.setTimeout(() => {
            fired.current = true;
            navigator.vibrate?.(15);
            onMenu({ s, x: start.current?.x ?? 0, y: start.current?.y ?? 0 });
          }, LONG_PRESS_MS);
        }}
        onPointerMove={(e) => {
          const p = start.current;
          if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancel();
        }}
        onPointerUp={cancel}
        onPointerCancel={cancel}
      >
        {saved ? <SavedAvatar /> : <Avatar client={client} name={room.name} seed={dmPeer ?? room.roomId} mxc={roomAvatarMxc(room, isDm)} />}
        <span className="chat-row__main">
          <span className="chat-row__name">
            <span className="chat-row__title">{saved ? SAVED_NAME : room.name}</span>
            {dmPeer && isBotUser(dmPeer) && <span className="bot-tag">бот</span>}
          </span>
          <span className="chat-row__preview">
            {pending ? <Icon name="clock" size={13} /> : null}
            {lastEvent ? prefix + previewText(lastEvent) : getClearedTs(room) ? 'История очищена' : 'Нет сообщений'}
          </span>
        </span>
        <span className="chat-row__meta">
          <span className="chat-row__time">{s.lastTs ? formatListTime(s.lastTs) : ''}</span>
          <span className="chat-row__icons">
            {muted && <span role="img" aria-label="Без звука"><ExtraIcon name="bellOff" size={14} /></span>}
            {pinned && <span role="img" aria-label="Закреплён"><ExtraIcon name="pin" size={14} /></span>}
            {unread > 0 && mentioned && <span className="chat-row__at" role="img" aria-label="Вас упомянули">@</span>}
            {unread > 0 && (
              <span className={`rl-badge${muted ? ' rl-badge--muted' : ''}`}>{unread > 99 ? '99+' : unread}</span>
            )}
          </span>
        </span>
      </a>
    </li>
  );
}

/** «Избранное», пока комнаты ещё нет: нажатие создаёт её и открывает. */
function SavedStubRow({ client }: { client: MatrixClient }) {
  const [busy, setBusy] = useState(false);
  const open = () => {
    if (busy) return;
    setBusy(true);
    ensureSavedRoom(client).then(
      (id) => navigate.room(id),
      (e) => {
        console.error(e);
        toast('Не удалось открыть «Избранное». Проверьте интернет и попробуйте ещё раз', { variant: 'error' });
      },
    ).finally(() => setBusy(false));
  };
  return (
    <li>
      <a className="chat-row" href="#/" aria-busy={busy || undefined} onClick={(e) => { e.preventDefault(); open(); }}>
        <SavedAvatar />
        <span className="chat-row__main">
          <span className="chat-row__name"><span className="chat-row__title">{SAVED_NAME}</span></span>
          <span className="chat-row__preview">{busy ? 'Открываем…' : 'Заметки и пересланные сообщения'}</span>
        </span>
      </a>
    </li>
  );
}

function InviteRow({ client, room }: { client: MatrixClient; room: Room }) {
  const [busy, setBusy] = useState<'join' | 'leave' | null>(null);
  const inviter = room.getDMInviter() ?? room.currentState.getMember(client.getUserId()!)?.events.member?.getSender();
  const pin = isPinUser(client.getUserId());
  const inviterName = inviter ? room.getMember(inviter)?.name : null;
  const from = pin ? (inviterName && inviterName !== inviter ? inviterName : 'участника') : (inviterName ?? inviter);
  const act = async (kind: 'join' | 'leave') => {
    setBusy(kind);
    try {
      if (kind === 'join') {
        await client.joinRoom(room.roomId);
        navigate.room(room.roomId);
      } else {
        await client.leave(room.roomId);
      }
    } catch (e) {
      toast(kind === 'join' ? 'Не удалось принять приглашение' : 'Не удалось отклонить', { variant: 'error' });
      console.error(e);
      setBusy(null);
    }
  };
  return (
    <li className="invite-row">
      <Avatar client={client} name={room.name} seed={room.roomId} mxc={room.getMxcAvatarUrl()} />
      <span className="chat-row__main">
        <span className="chat-row__name">{room.name}</span>
        <span className="chat-row__preview">Приглашение{inviter ? ` от ${from}` : ''}</span>
      </span>
      <span className="invite-row__actions">
        <Button size="sm" variant="primary" busy={busy === 'join'} disabled={!!busy} onClick={() => act('join')}>Принять</Button>
        <Button size="sm" variant="ghost" busy={busy === 'leave'} disabled={!!busy} onClick={() => act('leave')} aria-label="Отклонить">
          <Icon name="close" size={16} />
        </Button>
      </span>
    </li>
  );
}

function RowMenu({ menu, onClose, onToggle, onLeave }: { menu: MenuState; onClose: () => void; onToggle: (k: 'pin' | 'mute') => void; onLeave: () => void }) {
  const W = 208;
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - W - 8));
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - 160));
  const ref = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLDivElement>(null);
  // уход — короткое исчезание (motion.ts); действие — после него, оно же снимает меню
  const leave = (after?: () => void) => {
    exitThen(back.current, () => {}, { opacity: '0' });
    exitThen(ref.current, () => {
      after?.();
      onClose();
    });
  };
  // в body: иначе меню живёт внутри пейджера списков (overflow + transform) и его край перекрывается
  return createPortal(
    <>
      <div ref={back} className="row-menu-backdrop" onClick={() => leave()} onContextMenu={(e) => { e.preventDefault(); leave(); }} />
      <div
        ref={ref}
        className="row-menu"
        role="menu"
        aria-label={`Действия: ${menu.s.room.name}`}
        style={{ left, top }}
        onKeyDown={(e) => e.key === 'Escape' && leave()}
      >
        <button type="button" role="menuitem" autoFocus onClick={() => leave(() => onToggle('pin'))}>
          <ExtraIcon name="pin" /> {menu.s.pinned ? 'Открепить' : 'Закрепить'}
        </button>
        <button type="button" role="menuitem" onClick={() => leave(() => onToggle('mute'))}>
          <ExtraIcon name="bellOff" /> {menu.s.muted ? 'Включить звук' : 'Без звука'}
        </button>
        <button type="button" role="menuitem" className="is-danger" onClick={() => leave(onLeave)}>
          <Icon name="logout" size={18} /> Покинуть
        </button>
      </div>
    </>,
    document.body,
  );
}

/** Меню слева на телефоне: всё, что на компьютере стоит в шапке. */
/** Волна строк списка уже была в этой сессии. */
let listRevealed = false;

export function SideMenu({ onClose, onInvite, onNewChat, onTgSettings, onRedHead, follow }: {
  onClose: () => void;
  /** Открыто свайпом от края: панель ведёт этот палец (touch.identifier и откуда он начал). */
  follow?: { id: number; x0: number } | null;
  onInvite?: (() => void) | null;
  onNewChat?: () => void;
  /** Вкладка Telegram: подключение и выход из аккаунта TG */
  onTgSettings?: () => void;
  /** Раздел RedHead (только для владельца) */
  onRedHead?: () => void;
}) {
  const theme = useTheme();
  const nav = useRef<HTMLElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const leaving = useRef(false);
  const drag = useRef<{ id: number; x: number; y: number; t: number; mode: 'idle' | 'h'; dx: number; v: number } | null>(null);

  const width = () => nav.current?.getBoundingClientRect().width || window.innerWidth * 0.82;
  /** Положение панели: 0 — открыта, -width — за краем. Пишем прямо в стиль, без перерисовки React. */
  const paint = (x: number) => {
    const w = width();
    const cx = Math.max(-w, Math.min(0, x));
    const el = nav.current;
    if (el) {
      el.getAnimations().forEach((a) => a.cancel());
      el.style.animation = 'none';
      el.style.transition = 'none';
      el.style.transform = `translateX(${cx}px)`;
    }
    const bd = backdrop.current;
    if (bd) {
      bd.getAnimations().forEach((a) => a.cancel());
      bd.style.animation = 'none';
      bd.style.transition = 'none';
      bd.style.opacity = String(1 + cx / w);
    }
  };
  /** Отпустили или нажали: одна доводка — открыть или закрыть за край, со скоростью пальца. */
  const closing = useRef<Promise<void> | null>(null);
  const settle = (open: boolean, v = 0): Promise<void> => {
    const el = nav.current;
    const now = el ? new DOMMatrix(getComputedStyle(el).transform).m41 : 0;
    const ms = glideMs(open ? now : width() + now, v);
    if (open) {
      void glide(el, { transform: 'translateX(0px)' }, { ms });
      void glide(backdrop.current, { opacity: '1' }, { ms });
      return Promise.resolve();
    }
    if (leaving.current && closing.current) return closing.current;
    leaving.current = true;
    if (backdrop.current) backdrop.current.style.pointerEvents = 'none';
    const easing = v ? EASE.out : EASE.in;
    void glide(backdrop.current, { opacity: '0' }, { ms, easing });
    closing.current = glide(el, { transform: 'translateX(-100%)' }, { ms, easing }).then(onClose);
    return closing.current;
  };
  const close = () => void settle(false);
  const inRedHead = /^#\/(redhead|mari)/.test(location.hash);
  // Фокус на первый пункт — без прокрутки. autoFocus прокручивал к панели, пока она ещё за краем
  // экрана (открытие свайпом), — отсюда «глич на миллисекунду» при открытии (баг из бота, 15.12.2026).
  useEffect(() => {
    nav.current?.querySelector<HTMLElement>('.side-menu__item')?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // открыли свайпом от края: панель сразу едет за тем же пальцем, отпустили — та же доводка
  useLayoutEffect(() => {
    if (!follow) return;
    let last = { x: follow.x0, t: performance.now() };
    let v = 0;
    paint(-width());
    const find = (list: TouchList) => Array.from(list).find((t) => t.identifier === follow.id);
    const onMove = (e: TouchEvent) => {
      const t = find(e.touches);
      if (!t) return;
      if (e.cancelable) e.preventDefault();
      v = 0.6 * v + 0.4 * ((t.clientX - last.x) / Math.max(1, e.timeStamp - last.t));
      last = { x: t.clientX, t: e.timeStamp };
      paint(t.clientX - follow.x0 - width());
    };
    const off = () => {
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);
    };
    const onEnd = (e: TouchEvent) => {
      const t = find(e.changedTouches);
      if (!t) return;
      off();
      const dx = t.clientX - follow.x0;
      settle(e.type === 'touchend' && (dx >= width() * 0.35 || (dx >= 30 && v >= 0.4)), Math.abs(v));
    };
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onEnd, { passive: true });
    document.addEventListener('touchcancel', onEnd, { passive: true });
    return off;
    // жест один на всё время жизни меню
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onTouchStart = (e: RTouchEvent) => {
    // долгое нажатие на логотип открывает меню сервисов, а не свайп панели
    if ((e.target as HTMLElement).closest?.('.topbar__logo')) return;
    if (leaving.current || e.touches.length !== 1) return;
    const t = e.touches[0];
    drag.current = { id: t.identifier, x: t.clientX, y: t.clientY, t: e.timeStamp, mode: 'idle', dx: 0, v: 0 };
  };
  const onTouchMove = (e: RTouchEvent) => {
    const s = drag.current;
    if (!s) return;
    const t = Array.from(e.touches).find((x) => x.identifier === s.id);
    if (!t) return;
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    if (s.mode === 'idle') {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      if (-dx > Math.abs(dy) * 1.2) s.mode = 'h';
      else {
        drag.current = null;
        return;
      }
    }
    if (e.cancelable) e.preventDefault();
    const prev = s.dx;
    s.dx = Math.min(0, dx);
    s.v = 0.6 * s.v + 0.4 * ((s.dx - prev) / Math.max(1, e.timeStamp - s.t));
    s.t = e.timeStamp;
    paint(s.dx);
  };
  const onTouchEnd = (e: RTouchEvent) => {
    const s = drag.current;
    drag.current = null;
    if (!s || s.mode !== 'h') return;
    const shut = e.type === 'touchend' && (-s.dx >= width() * 0.35 || (-s.dx >= 30 && -s.v >= 0.4));
    settle(!shut, Math.abs(s.v));
  };
  const touch = { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel: onTouchEnd };
  // сначала меню уезжает, потом открывается экран: иначе снимок перехода ловил меню на полпути
  // и оно замирало серой полосой поверх въезжающих настроек
  const item = (fn: () => void) => () => {
    void settle(false).then(fn);
  };
  // RedHead — наоборот: экран открывается сразу, без перехода, а меню уезжает уже поверх него
  // (владелец, 09.12.2026: «закрывается — и оп, уже интерфейс»). Меню в портале, поэтому
  // список чатов под ним может спрятаться, а панель доедет до конца.
  const now = (fn: () => void) => () => {
    skipNextRouteTransition();
    fn();
    void settle(false);
  };

  return createPortal(
    <>
      <div ref={backdrop} className="side-menu-backdrop" onClick={close} {...touch} />
      <nav ref={nav} className="side-menu" aria-label="Меню" {...touch}>
        <div className="side-menu__head">
          <ServiceLogo />
          <Button variant="ghost" icon aria-label="Закрыть меню" onClick={close}><Icon name="close" /></Button>
        </div>
        {/* Самый верх — переход между чатами и RedHead (баг из бота, 15.12.2026: «почему в RedHead есть
            RedHead, пусть меняются местами»): в RedHead здесь «Чаты», в остальных местах — «RedHead». */}
        {inRedHead ? (
          <button type="button" className="side-menu__item" onClick={now(() => { location.hash = '#/'; })}>
            <Icon name="chat" size={20} /> Чаты
          </button>
        ) : onRedHead ? (
          <button type="button" className="side-menu__item" onClick={now(onRedHead)}>
            <Icon name="bot" size={20} /> RedHead
          </button>
        ) : null}
        {/* с других экранов (настройки, профиль…) — дорога обратно к списку чатов (11.12.2026) */}
        {!inRedHead && !/^#\/?$/.test(location.hash) && (
          <button type="button" className="side-menu__item" onClick={now(() => { location.hash = '#/'; })}>
            <Icon name="chat" size={20} /> Чаты
          </button>
        )}
        {onInvite && (
          <button type="button" className="side-menu__item" onClick={item(onInvite)}>
            <Icon name="userPlus" size={20} /> Пригласить
          </button>
        )}
        {onNewChat && (
          <button type="button" className="side-menu__item" onClick={item(onNewChat)}>
            <Icon name="plus" size={20} /> Новый чат
          </button>
        )}
        {onTgSettings && (
          <button type="button" className="side-menu__item" onClick={item(onTgSettings)}>
            <Icon name="settings" size={20} /> Настройки Telegram
          </button>
        )}
        <button type="button" className="side-menu__item" onClick={item(() => navigate.settings())}>
          <Icon name="settings" size={20} /> Настройки
        </button>
        <button type="button" className="side-menu__item" onClick={toggleTheme}>
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={20} />
          {theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
        </button>
        {/* меню есть только в телефонной раскладке; на iPhone APK не поставить — там пункта нет */}
        {shouldOfferApkInMenu() && (
          <a className="side-menu__item" href={APK_URL} download="Redline.apk" onClick={close}>
            <Icon name="download" size={20} /> Скачать приложение
          </a>
        )}
      </nav>
    </>,
    document.body,
  );
}

export function ChatList({ activeRoomId }: { activeRoomId?: string }) {
  const client = useClient();
  const { rooms, invites, totalUnread, savedId } = useRoomList(client);
  const [security, refreshSecurity] = useSecurityState(client);
  usePinUnlock(client, security, refreshSecurity);
  const [newChat, setNewChat] = useState(false);
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [leaving, setLeaving] = useState<Room | null>(null);
  const canInvite = useCanInvite();
  const [inviting, setInviting] = useState(false);
  const [sideMenu, setSideMenu] = useState<false | true | { id: number; x0: number }>(false);
  // боковое меню открывают и с других экранов (кнопка в RedHead): событие OPEN_SIDE_MENU
  useEffect(() => {
    const open = () => setSideMenu(true);
    window.addEventListener(OPEN_SIDE_MENU, open);
    return () => window.removeEventListener(OPEN_SIDE_MENU, open);
  }, []);
  const isRedHeadOwner = client.getUserId() === getConfig().mariOwner && !!getConfig().mariOwner;
  const scrollRef = useRef<HTMLDivElement>(null);
  // волна строк — один раз за сессию и когда строки уже есть: раньше она шла при каждом монтировании
  // списка (возврат из чата) и обрывалась на полпути, если список перерисовывался раньше её конца
  const [reveal, setReveal] = useState(() => !listRevealed);
  useSmoothWheel(scrollRef);


  // свайп вправо по списку «Чатов» (в любом месте, не только от края — край на Android занят
  // системным «назад») открывает меню; лента «Чаты | Telegram» отдаёт этот жест сюда сама
  useEffect(() => {
    let st: { id: number; x: number; y: number; t: number; mode: 'idle' | 'h' } | null = null;
    const onStart = (e: TouchEvent) => {
      st = null;
      if (e.touches.length !== 1 || !matchMedia('(max-width: 899px)').matches) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"], .side-menu')) return;
      if (!document.querySelector('.app[data-view="list"]')) return;
      if (location.hash.startsWith('#/tg')) return;
      const target = e.target as HTMLElement;
      if (!target.closest?.('.pane--list') || target.closest('input, textarea, .chat-switch__track')) return;
      const t = e.touches[0];
      // у самого края в приложении жест забирает системный «назад» — меню отсюда не открываем, иначе мелькает прошлый экран.
      if ((window as { RedlineNative?: unknown }).RedlineNative && t.clientX < 32) return;
      st = { id: t.identifier, x: t.clientX, y: t.clientY, t: e.timeStamp, mode: 'idle' };
    };
    const onEnd = () => {
      st = null;
    };
    const onMove = (e: TouchEvent) => {
      const s = st;
      if (!s || s.mode !== 'idle') return;
      const t = Array.from(e.touches).find((x) => x.identifier === s.id);
      if (!t) return;
      const dx = t.clientX - s.x;
      const dy = t.clientY - s.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      st = null;
      // жест уже забрала лента страниц (листает к Telegram)
      if (e.defaultPrevented) return;
      if (dx <= Math.abs(dy) * 1.2) return;
      if (e.cancelable) e.preventDefault();
      // дальше панель ведёт сама SideMenu, тем же пальцем — без прыжка на отпускании
      setSideMenu({ id: s.id, x0: s.x });
    };
    document.addEventListener('touchstart', onStart, { passive: true });
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onEnd, { passive: true });
    document.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      document.removeEventListener('touchstart', onStart);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);
    };
  }, []);

  const q = query.trim().toLocaleLowerCase('ru');
  const savedMatch = !q || SAVED_NAME.toLocaleLowerCase('ru').includes(q);
  const shown = useMemo(
    () => (q ? rooms.filter((s) => (s.saved ? savedMatch : s.room.name.toLocaleLowerCase('ru').includes(q))) : rooms),
    [rooms, q, savedMatch],
  );
  // комнаты «Избранного» ещё нет (или синк её не принёс) — строка-заглушка сверху
  const savedStub = savedMatch && !rooms.some((s) => s.saved) && !(savedId && client.getRoom(savedId));
  const hasRows = shown.length > 0 || invites.length > 0 || savedStub;
  // Волна — через Web Animations, а не CSS-класс: CSS-анимация перезапускается, когда React
  // переставляет строку (подгрузились закреплённые, приехало «Избранное»), и строки сверху
  // снова пропадали и проявлялись. Анимация элемента переживает перестановку в DOM.
  useLayoutEffect(() => {
    if (!reveal || !hasRows) return;
    listRevealed = true;
    setReveal(false);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const rows = scrollRef.current?.querySelectorAll<HTMLElement>('.chat-list > li') ?? [];
    rows.forEach((li, i) => {
      li.animate([{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }], {
        duration: 380,
        delay: Math.min(i, 8) * 35,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
        fill: 'backwards',
      });
    });
  }, [reveal, hasRows]);

  // список меняется сразу (оптимистично), запрос идёт в фоне; при ошибке значение откатывается
  const toggle = (kind: 'pin' | 'mute') => {
    const target = menu?.s;
    setMenu(null);
    if (!target) return;
    const req = kind === 'pin' ? setRoomPinned(client, target.room.roomId, !target.pinned) : setRoomMuted(client, target.room.roomId, !target.muted);
    req.catch((e) => {
      console.error(e);
      toast(kind === 'pin' ? 'Не удалось закрепить' : 'Не получилось изменить уведомления', { variant: 'error' });
    });
  };

  const doLeave = () => {
    if (!leaving) return;
    const id = leaving.roomId;
    setLeaving(null);
    if (activeRoomId === id) location.hash = '#/';
    leaveRoom(client, id).catch((e) => {
      console.error(e);
      toast('Не удалось покинуть чат. Проверьте интернет и попробуйте ещё раз', { variant: 'error' });
    });
  };

  useEffect(() => {
    void sweepExpiredInvites(client);
  }, [client]);

  useEffect(() => {
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (!nav.setAppBadge) return;
    (totalUnread > 0 ? nav.setAppBadge(totalUnread) : nav.clearAppBadge?.())?.catch(() => {});
  }, [totalUnread]);

  return (
    <section className="pane pane--list" aria-label="Чаты">
      <header className="topbar">
        <Button variant="ghost" icon aria-label="Меню" className="topbar__menu" onClick={() => setSideMenu(true)}>
          <Icon name="menu" />
        </Button>
        <ServiceLogo />
        <span className="topbar__actions">
          <ThemeToggle className="topbar__wide" />
          {canInvite && (
            <Button variant="ghost" icon aria-label="Пригласить" title="Пригласить" onClick={() => setInviting(true)}>
              <Icon name="userPlus" />
            </Button>
          )}
          <Button variant="ghost" icon aria-label="Новый чат" onClick={() => setNewChat(true)}>
            <Icon name="plus" />
          </Button>
          <Button variant="ghost" icon aria-label="Настройки" className="topbar__wide" onClick={() => navigate.settings()}>
            <Icon name="settings" />
          </Button>
        </span>
      </header>
      <ChatSwitch />

      {rooms.length > 0 && (
        <div className="chat-search" role="search">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск"
            aria-label="Поиск по чатам"
            autoComplete="off"
            enterKeyHint="search"
          />
          {query && (
            <Button variant="ghost" size="sm" icon className="chat-search__clear" aria-label="Очистить поиск" onClick={() => setQuery('')}>
              <Icon name="close" size={16} />
            </Button>
          )}
        </div>
      )}

      <div className="pane__scroll" ref={scrollRef}>
        {!q && invites.length > 0 && (
          <>
            <h2 className="list-heading">Приглашения</h2>
            <ul className="chat-list">
              {invites.map((r) => <InviteRow key={r.roomId} client={client} room={r} />)}
            </ul>
          </>
        )}
        {q && shown.length === 0 && !savedStub ? (
          <div className="empty"><p>Ничего не найдено</p></div>
        ) : shown.length > 0 || savedStub ? (
          <ul className="chat-list">
            {savedStub && <SavedStubRow client={client} />}
            {shown.map((s) => <RoomRow key={s.room.roomId} client={client} s={s} active={s.room.roomId === activeRoomId} onMenu={setMenu} />)}
          </ul>
        ) : null}
        {!q && invites.length === 0 && rooms.every((s) => s.saved) && (
          <div className="empty">
            <p>Пока нет чатов</p>
            <Button variant="primary" onClick={() => setNewChat(true)}>Начать чат</Button>
          </div>
        )}
      </div>

      {menu && (
        <RowMenu
          menu={menu}
          onClose={() => setMenu(null)}
          onToggle={(k) => void toggle(k)}
          onLeave={() => {
            setLeaving(menu.s.room);
            setMenu(null);
          }}
        />
      )}
      <ConfirmDialog
        open={!!leaving}
        title="Покинуть чат"
        text={`Покинуть «${leaving?.name ?? ''}»?`}
        confirmLabel="Покинуть"
        onConfirm={doLeave}
        onClose={() => setLeaving(null)}
      />
      <NewChatModal open={newChat} onClose={() => setNewChat(false)} />
      {canInvite && <InviteModal open={inviting} onClose={() => setInviting(false)} />}
      {sideMenu && (
        <SideMenu
          onClose={() => setSideMenu(false)}
          follow={typeof sideMenu === 'object' ? sideMenu : null}
          onInvite={canInvite ? () => setInviting(true) : null}
          onNewChat={() => setNewChat(true)}
          onRedHead={isRedHeadOwner ? () => navigate.redhead() : undefined}
        />
      )}
    </section>
  );
}
