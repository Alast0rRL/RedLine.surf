import { useEffect, useMemo, useRef, useState, type TouchEvent as RTouchEvent } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { createPortal } from 'react-dom';
import { useClient } from '../state/MatrixContext';
import { useRoomList, type RoomSummary } from '../hooks/useRoomList';
import { useSecurityState } from '../hooks/useSecurityState';
import { usePinUnlock } from '../hooks/usePinUnlock';
import { navigate } from '../hooks/useHashRoute';
import { getClearedTs } from '../lib/clear';
import { formatListTime, previewText } from '../lib/events';
import { sweepExpiredInvites } from '../lib/invites';
import { ThemeToggle } from '../components/ThemeToggle';
import { ChatSwitch } from '../components/ChatSwitch';
import { isPinUser } from '../lib/pin';
import { isBotUser } from '../bots/registry';
import { leaveRoom, setRoomMuted, setRoomPinned } from '../lib/rooms';
import { Avatar, Button, Icon, toast } from '../components/ui';
import { ExtraIcon } from '../components/extraIcons';
import { NewChatModal } from './NewChat';
import { ConfirmDialog } from './infoParts';
import { InviteModal, useCanInvite } from '../components/InviteModal';
import { toggleTheme, useTheme } from '../lib/theme';
import { useSmoothWheel } from '../hooks/useSmoothWheel';
import { useMyAdmin } from '../hooks/useUserRoles';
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
  const { room, lastEvent, unread, isDm, pinned, muted, mentioned } = s;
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
  const prefix = lastEvent && !isDm ? (sender === me ? 'Вы: ' : `${from}: `) : sender === me && lastEvent ? 'Вы: ' : '';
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
          cancel();
          fired.current = false;
          onMenu({ s, x: e.clientX, y: e.clientY });
        }}
        onPointerDown={(e) => {
          if (e.pointerType !== 'touch') return;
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
        <Avatar client={client} name={room.name} seed={dmPeer ?? room.roomId} mxc={roomAvatarMxc(room, isDm)} />
        <span className="chat-row__main">
          <span className="chat-row__name">
            <span className="chat-row__title">{room.name}</span>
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
  // в body: иначе меню живёт внутри пейджера списков (overflow + transform) и его край перекрывается
  return createPortal(
    <>
      <div className="row-menu-backdrop" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div
        className="row-menu"
        role="menu"
        aria-label={`Действия: ${menu.s.room.name}`}
        style={{ left, top }}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <button type="button" role="menuitem" autoFocus onClick={() => onToggle('pin')}>
          <ExtraIcon name="pin" /> {menu.s.pinned ? 'Открепить' : 'Закрепить'}
        </button>
        <button type="button" role="menuitem" onClick={() => onToggle('mute')}>
          <ExtraIcon name="bellOff" /> {menu.s.muted ? 'Включить звук' : 'Без звука'}
        </button>
        <button type="button" role="menuitem" className="is-danger" onClick={onLeave}>
          <Icon name="logout" size={18} /> Покинуть
        </button>
      </div>
    </>,
    document.body,
  );
}

/** Меню слева на телефоне: всё, что на компьютере стоит в шапке. */
export function SideMenu({ onClose, onInvite, onNewChat, onTgSettings }: {
  onClose: () => void;
  onInvite?: (() => void) | null;
  onNewChat?: () => void;
  /** Вкладка Telegram: подключение и выход из аккаунта TG */
  onTgSettings?: () => void;
}) {
  const theme = useTheme();
  const admin = useMyAdmin();
  const nav = useRef<HTMLElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  const [closing, setClosing] = useState(false);
  const drag = useRef<{ id: number; x: number; y: number; t: number; mode: 'idle' | 'h'; dx: number } | null>(null);

  const close = (dragged: boolean) => {
    if (closing) return;
    setClosing(true);
    if (dragged) {
      // панель уже едет за пальцем — дотягиваем её до края без прыжка
      if (nav.current) {
        nav.current.style.transition = 'transform 0.25s var(--rl-ease-out-expo)';
        nav.current.style.transform = 'translateX(-100%)';
      }
      if (backdrop.current) {
        backdrop.current.style.transition = 'opacity 0.25s';
        backdrop.current.style.opacity = '0';
      }
    }
    timer.current = window.setTimeout(onClose, 250);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // close меняется при смене closing — слушатель просто переподключается
  });

  const width = () => nav.current?.getBoundingClientRect().width || window.innerWidth * 0.82;
  const paint = (dx: number) => {
    const x = Math.min(0, dx);
    if (nav.current) nav.current.style.transform = `translateX(${x}px)`;
    if (backdrop.current) backdrop.current.style.opacity = String(Math.max(0, 1 + x / width()));
  };
  const onTouchStart = (e: RTouchEvent) => {
    if (closing || e.touches.length !== 1) return;
    const t = e.touches[0];
    drag.current = { id: t.identifier, x: t.clientX, y: t.clientY, t: e.timeStamp, mode: 'idle', dx: 0 };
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
      if (-dx > Math.abs(dy) * 1.2) {
        s.mode = 'h';
        if (nav.current) nav.current.style.transition = '';
      } else {
        drag.current = null;
        return;
      }
    }
    if (e.cancelable) e.preventDefault();
    s.dx = Math.min(0, dx);
    paint(s.dx);
  };
  const onTouchEnd = (e: RTouchEvent) => {
    const s = drag.current;
    drag.current = null;
    if (!s || s.mode !== 'h') return;
    const t = Array.from(e.changedTouches).find((x) => x.identifier === s.id);
    const dx = Math.min(0, (t?.clientX ?? s.x + s.dx) - s.x);
    const speed = -dx / Math.max(1, e.timeStamp - s.t);
    if (e.type === 'touchend' && (-dx >= width() * 0.35 || (-dx >= 30 && speed >= 0.5))) {
      close(true);
      return;
    }
    if (nav.current) nav.current.style.transition = 'transform 0.2s ease-out';
    if (backdrop.current) backdrop.current.style.transition = 'opacity 0.2s';
    paint(0);
  };
  const touch = { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel: onTouchEnd };
  const item = (fn: () => void) => () => {
    close(false);
    fn();
  };

  return (
    <>
      <div ref={backdrop} className={`side-menu-backdrop${closing ? ' is-closing' : ''}`} onClick={() => close(false)} {...touch} />
      <nav ref={nav} className={`side-menu${closing ? ' is-closing' : ''}`} aria-label="Меню" {...touch}>
        <div className="side-menu__head">
          <span className="topbar__logo">Redline</span>
          <Button variant="ghost" icon aria-label="Закрыть меню" onClick={() => close(false)}><Icon name="close" /></Button>
        </div>
        {onInvite && (
          <button type="button" className="side-menu__item" autoFocus onClick={item(onInvite)}>
            <Icon name="userPlus" size={20} /> Пригласить
          </button>
        )}
        {onNewChat && (
          <button type="button" className="side-menu__item" autoFocus={!onInvite} onClick={item(onNewChat)}>
            <Icon name="plus" size={20} /> Новый чат
          </button>
        )}
        {onTgSettings && (
          <button type="button" className="side-menu__item" autoFocus={!onInvite && !onNewChat} onClick={item(onTgSettings)}>
            <Icon name="settings" size={20} /> Настройки Telegram
          </button>
        )}
        {admin && (
          <button type="button" className="side-menu__item" onClick={item(() => navigate.roles())}>
            <Icon name="shield" size={20} /> Роли
          </button>
        )}
        <button type="button" className="side-menu__item" onClick={item(() => navigate.settings())}>
          <Icon name="settings" size={20} /> Настройки
        </button>
        <button type="button" className="side-menu__item" onClick={toggleTheme}>
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={20} />
          {theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
        </button>
      </nav>
    </>
  );
}

export function ChatList({ activeRoomId }: { activeRoomId?: string }) {
  const client = useClient();
  const { rooms, invites, totalUnread } = useRoomList(client);
  const [security, refreshSecurity] = useSecurityState(client);
  usePinUnlock(client, security, refreshSecurity);
  const [newChat, setNewChat] = useState(false);
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [leaving, setLeaving] = useState<Room | null>(null);
  const canInvite = useCanInvite();
  const [inviting, setInviting] = useState(false);
  const [sideMenu, setSideMenu] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const revealFirst = useRef(true);
  useSmoothWheel(scrollRef);

  // волна каскада только при первом показе списка
  useEffect(() => {
    revealFirst.current = false;
  }, []);

  // свайп от левого края открывает меню; в комнате тот же жест означает «назад»
  useEffect(() => {
    let st: { id: number; x: number; y: number; t: number; mode: 'idle' | 'h' } | null = null;
    const onStart = (e: TouchEvent) => {
      st = null;
      if (e.touches.length !== 1 || !matchMedia('(max-width: 899px)').matches) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"], .side-menu')) return;
      if (!document.querySelector('.app[data-view="list"]')) return;
      const t = e.touches[0];
      if (t.clientX > 24) return;
      st = { id: t.identifier, x: t.clientX, y: t.clientY, t: e.timeStamp, mode: 'idle' };
    };
    const onEnd = (e: TouchEvent) => {
      const s = st;
      st = null;
      if (!s || s.mode !== 'h') return;
      const t = Array.from(e.changedTouches).find((x) => x.identifier === s.id);
      const dx = (t?.clientX ?? s.x) - s.x;
      const speed = dx / Math.max(1, e.timeStamp - s.t);
      if (e.type === 'touchend' && (dx >= 80 || (dx >= 30 && speed >= 0.5))) setSideMenu(true);
    };
    const onMove = (e: TouchEvent) => {
      const s = st;
      if (!s || s.mode !== 'idle') return;
      const t = Array.from(e.touches).find((x) => x.identifier === s.id);
      if (!t) return;
      const dx = t.clientX - s.x;
      const dy = t.clientY - s.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      s.mode = dx > Math.abs(dy) * 1.2 ? 'h' : 'idle';
      if (s.mode !== 'h') {
        st = null;
        return;
      }
      if (e.cancelable) e.preventDefault();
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
  const shown = useMemo(() => (q ? rooms.filter((s) => s.room.name.toLocaleLowerCase('ru').includes(q)) : rooms), [rooms, q]);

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
        <span className="topbar__logo">Redline</span>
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
            <ul className={`chat-list${revealFirst.current ? ' chat-list--reveal' : ''}`}>
              {invites.map((r) => <InviteRow key={r.roomId} client={client} room={r} />)}
            </ul>
          </>
        )}
        {q && shown.length === 0 ? (
          <div className="empty"><p>Ничего не найдено</p></div>
        ) : shown.length > 0 ? (
          <ul className={`chat-list${revealFirst.current ? ' chat-list--reveal' : ''}`}>
            {shown.map((s) => <RoomRow key={s.room.roomId} client={client} s={s} active={s.room.roomId === activeRoomId} onMenu={setMenu} />)}
          </ul>
        ) : invites.length === 0 ? (
          <div className="empty">
            <p>Пока нет чатов</p>
            <Button variant="primary" onClick={() => setNewChat(true)}>Начать чат</Button>
          </div>
        ) : null}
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
          onInvite={canInvite ? () => setInviting(true) : null}
          onNewChat={() => setNewChat(true)}
        />
      )}
    </section>
  );
}
