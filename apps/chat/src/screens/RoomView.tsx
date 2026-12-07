import { useCallback, useEffect, useState } from 'react';
import { ClientEvent, KnownMembership, RoomEvent, RoomMemberEvent, type MatrixClient, type Room, type RoomMember } from 'matrix-js-sdk';
import { useClient } from '../state/MatrixContext';
import { navigate } from '../hooks/useHashRoute';
import { isDirectRoom } from '../hooks/useRoomList';
import { setCurrentRoom } from '../lib/notifications';
import { isBotUser } from '../bots/registry';
import { callsEnabled } from '../config';
import { useCall, start as startCall } from '../call/CallManager';
import { Avatar, Button, Icon } from '../components/ui';
import { ChatTimeline } from '../chat/ChatTimeline';
import { ChatComposer, type ComposerContext } from '../chat/ChatComposer';
import type { ChatMessage } from '../chat/types';
import { useMatrixChat } from '../room/matrixChat';
import { ClearHistory } from '../room/ClearHistory';
import { RoomSearch, type SearchTarget } from '../room/RoomSearch';
import { ExtraIcon, SavedAvatar } from '../components/extraIcons';
import { isSavedRoom, SAVED_NAME } from '../lib/saved';
import { roomAvatarMxc } from './ChatList';
import { useTabIcon } from '../hooks/useTabIcon';
import { takeRoomSearch } from '../lib/roomSearchRequest';
import '../styles/info.css';

function subtitle(room: Room, typing: string[], isDm: boolean): string {
  if (typing.length === 1) return isDm ? 'печатает…' : `${typing[0]} печатает…`;
  if (typing.length > 1) return `${typing.length} печатают…`;
  if (isDm) {
    const peer = room.getAvatarFallbackMember();
    if (peer && isBotUser(peer.userId)) return 'бот';
    return 'личный чат';
  }
  const n = room.getJoinedMemberCount();
  return `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'участник' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'участника' : 'участников'}`;
}

/** Состояние собеседника в личном чате: ещё не принял приглашение или отклонил его. */
function usePeerInviteState(client: MatrixClient, room: Room, peerId: string | undefined): 'invite' | 'declined' | null {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!peerId) return;
    const onMember = (_e: unknown, member: RoomMember) => {
      if (member.roomId === room.roomId && member.userId === peerId) bump((n) => n + 1);
    };
    client.on(RoomMemberEvent.Membership, onMember);
    return () => {
      client.off(RoomMemberEvent.Membership, onMember);
    };
  }, [client, room, peerId]);
  if (!peerId) return null;
  const member = room.getMember(peerId);
  if (!member) return null;
  if (member.membership === KnownMembership.Invite) return 'invite';
  if (member.membership === KnownMembership.Leave && member.events.member?.getPrevContent()?.membership === KnownMembership.Invite) {
    return 'declined';
  }
  return null;
}

function RoomScreen({ client, room, encrypted }: { client: MatrixClient; room: Room; encrypted: boolean }) {
  const { state, backend } = useMatrixChat(client, room);
  const [context, setContext] = useState<ComposerContext>(null);
  const onReply = useCallback((m: ChatMessage) => setContext({ kind: 'reply', m }), []);
  const onEdit = useCallback((m: ChatMessage) => setContext({ kind: 'edit', m }), []);
  const clearContext = useCallback(() => setContext(null), []);

  // поиск открывают из профиля / сведений о группе: они просят его и возвращаются в чат
  const [searching, setSearching] = useState(() => takeRoomSearch(room.roomId));
  const [searchTarget, setSearchTarget] = useState<SearchTarget | null>(null);
  const closeSearch = useCallback(() => setSearching(false), []);

  const saved = isSavedRoom(client, room);
  const isDm = !saved && isDirectRoom(client, room);
  const peerId = isDm ? room.getAvatarFallbackMember()?.userId : undefined;
  const canCall = !saved && callsEnabled() && !!peerId && !isBotUser(peerId);
  const callBusy = useCall().phase !== 'idle';
  const typing = state.typing;
  const peerInvite = usePeerInviteState(client, room, isDm ? peerId : undefined);
  const peerName = (peerId && room.getMember(peerId)?.name) || room.name;

  return (
    <section className="pane pane--room pane--chat" aria-label={saved ? SAVED_NAME : room.name}>
      {searching ? (
        <RoomSearch client={client} room={room} onClose={closeSearch} onTarget={setSearchTarget} />
      ) : (
        <header className="topbar topbar--room topbar--notch">
          <Button variant="ghost" icon aria-label="Назад к чатам" className="topbar__back" onClick={() => navigate.list()}>
            <Icon name="back" />
          </Button>
          <button
            type="button"
            className="topbar__open"
            aria-label={saved ? `${SAVED_NAME}: медиа и файлы` : isDm ? `Профиль: ${room.name}` : `Информация о группе ${room.name}`}
            onClick={() => (saved ? navigate.roomMedia(room.roomId) : isDm && peerId ? navigate.user(peerId) : navigate.roomInfo(room.roomId))}
          >
            {saved ? <SavedAvatar size="sm" /> : <Avatar client={client} name={room.name} seed={peerId ?? room.roomId} mxc={roomAvatarMxc(room, isDm)} size="sm" />}
            <span className="topbar__title">
              <span className="topbar__name">{saved ? SAVED_NAME : room.name}</span>
              <span className={`topbar__sub${typing.length ? ' is-typing' : ''}`}>
                {saved ? 'личные заметки' : (
                  <>{encrypted && !typing.length && <Icon name="lock" size={11} />}<span className="topbar__subtext">{subtitle(room, typing, isDm)}</span></>
                )}
              </span>
            </span>
          </button>
          {/* звонок — второй каплей справа; видеозвонок и поиск — в профиле собеседника / сведениях о группе */}
          {canCall && (
            <button type="button" className="topbar__drop" aria-label="Позвонить" disabled={callBusy} onClick={() => void startCall(room.roomId, false)}>
              <ExtraIcon name="phone" size={20} />
            </button>
          )}
        </header>
      )}
      {peerInvite && (
        <div className="banner banner--pending" role="status">
          {peerInvite === 'invite' ? <span className="rl-spinner" aria-hidden /> : <Icon name="alert" />}
          <span className="banner__wrap">
            {peerInvite === 'invite'
              ? `Ожидаем, пока ${peerName} примет чат. Сообщения можно писать уже сейчас — они придут после принятия.`
              : `${peerName} отклонил(а) приглашение в чат.`}
          </span>
        </div>
      )}
      <ChatTimeline backend={backend} state={state} onReply={onReply} onEdit={onEdit} highlight={searching ? searchTarget : null} />
      <ChatComposer backend={backend} context={context} onClearContext={clearContext} />
      <ClearHistory client={client} room={room} />
    </section>
  );
}

export function RoomView({ roomId }: { roomId: string }) {
  const client = useClient();
  // комната и наше членство приходят синком: после «Принять» экран должен обновиться сам
  const [, bump] = useState(0);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const onChange = () => bump((n) => n + 1);
    client.on(ClientEvent.Room, onChange);
    client.on(ClientEvent.Sync, onChange);
    client.on(RoomEvent.MyMembership, onChange);
    // комната может появиться без события (кэш, новое «Избранное») — перепроверяем, пока ждём
    const poll = window.setInterval(onChange, 1500);
    const t = window.setTimeout(() => setWaited(true), 10000);
    return () => {
      client.off(ClientEvent.Room, onChange);
      client.off(ClientEvent.Sync, onChange);
      client.off(RoomEvent.MyMembership, onChange);
      window.clearInterval(poll);
      window.clearTimeout(t);
    };
  }, [client, roomId]);
  const [joining, setJoining] = useState(false);
  const room = client.getRoom(roomId);
  const [encrypted, setEncrypted] = useState(false);

  useEffect(() => {
    setCurrentRoom(roomId);
    return () => setCurrentRoom(null);
  }, [roomId]);

  useEffect(() => {
    let alive = true;
    client.getCrypto()?.isEncryptionEnabledInRoom(roomId).then((v) => alive && setEncrypted(v));
    return () => {
      alive = false;
    };
  }, [client, roomId]);

  const joined = !!room && room.getMyMembership() === KnownMembership.Join;
  const tabDm = joined && isDirectRoom(client, room);
  useTabIcon(
    joined
      ? { name: room.name, seed: (tabDm && room.getAvatarFallbackMember()?.userId) || room.roomId, mxc: roomAvatarMxc(room, tabDm) }
      : null,
  );

  if (!room || !joined) {
    return (
      <section className="pane pane--room pane--chat">
        <header className="topbar">
          <Button variant="ghost" icon aria-label="Назад" onClick={() => navigate.list()}><Icon name="back" /></Button>
        </header>
        <div className="empty">
          {room?.getMyMembership() === KnownMembership.Invite ? (
            <>
              <p>Вас пригласили в «{room.name}»</p>
              <Button
                variant="primary"
                busy={joining}
                disabled={joining}
                onClick={() => {
                  setJoining(true);
                  client.joinRoom(roomId).then(
                    () => bump((n) => n + 1),
                    (e) => {
                      console.error(e);
                      setJoining(false);
                    },
                  );
                }}
              >
                Принять
              </Button>
            </>
          ) : waited || room?.getMyMembership() === KnownMembership.Leave ? (
            <>
              <p>Не получается открыть чат: его нет в списке или вы в нём не состоите</p>
              <Button variant="primary" onClick={() => navigate.list()}>К чатам</Button>
            </>
          ) : (
            <p>Открываем чат…</p>
          )}
        </div>
      </section>
    );
  }

  return <RoomScreen key={room.roomId} client={client} room={room} encrypted={encrypted} />;
}
