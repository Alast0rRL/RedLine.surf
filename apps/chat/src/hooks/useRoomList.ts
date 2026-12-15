import { useEffect, useMemo } from 'react';
import {
  ClientEvent,
  EventType,
  KnownMembership,
  MatrixEventEvent,
  NotificationCountType,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isMessageLike } from '../lib/events';
import { hasUnreadMention } from '../lib/mentions';
import { isRoomLeaving, isRoomPinned, roomMutedChecker } from '../lib/rooms';
import { onOptimistic } from '../lib/optimistic';
import { getClearedTs } from '../lib/clear';
import { getSavedRoomId } from '../lib/saved';
import { useThrottledVersion } from './useThrottledVersion';

export interface RoomSummary {
  room: Room;
  lastEvent: MatrixEvent | null;
  lastTs: number;
  unread: number;
  highlight: number;
  /** среди непрочитанных есть сообщение, где упомянули меня */
  mentioned: boolean;
  isDm: boolean;
  pinned: boolean;
  muted: boolean;
  /** «Избранное» — личный чат с самим собой */
  saved: boolean;
}

function lastMessage(room: Room): MatrixEvent | null {
  const events = room.getLiveTimeline().getEvents();
  const cleared = getClearedTs(room);
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].getTs() <= cleared) return null;
    if (isMessageLike(events[i])) return events[i];
  }
  return null;
}

/** Все комнаты из m.direct одним множеством. */
function directRoomIds(client: MatrixClient): Set<string> {
  const direct = client.getAccountData(EventType.Direct)?.getContent<Record<string, string[]>>() ?? {};
  return new Set(Object.values(direct).flat());
}

/** Карта roomId -> userId из m.direct, чтобы определить собеседника личного чата. */
function directPartnerByRoom(client: MatrixClient): Map<string, string> {
  const direct = client.getAccountData(EventType.Direct)?.getContent<Record<string, string[]>>() ?? {};
  const map = new Map<string, string>();
  for (const [userId, rooms] of Object.entries(direct)) {
    for (const rid of rooms ?? []) {
      if (!map.has(rid)) map.set(rid, userId);
    }
  }
  return map;
}

/** Личный чат: помечен в m.direct или в комнате ровно двое и у неё нет имени. */
export function isDirectRoom(client: MatrixClient, room: Room, directIds: Set<string> = directRoomIds(client)): boolean {
  if (room.roomId === getSavedRoomId(client)) return false;
  if (directIds.has(room.roomId)) return true;
  return room.getJoinedMemberCount() + room.getInvitedMemberCount() <= 2 && !room.currentState.getStateEvents('m.room.name', '');
}

export function useRoomList(client: MatrixClient) {
  const [version, bump] = useThrottledVersion();

  useEffect(() => {
    const events = [
      [client, ClientEvent.Room],
      [client, ClientEvent.DeleteRoom],
      [client, ClientEvent.AccountData],
      [client, RoomEvent.Timeline],
      [client, RoomEvent.AccountData],
      [client, RoomEvent.Name],
      [client, RoomEvent.Tags],
      [client, RoomEvent.Receipt],
      [client, RoomEvent.UnreadNotifications],
      [client, RoomEvent.MyMembership],
      [client, RoomEvent.LocalEchoUpdated],
      [client, MatrixEventEvent.Decrypted],
    ] as const;
    for (const [emitter, name] of events) emitter.on(name as never, bump as never);
    const offOptimistic = onOptimistic(bump);
    return () => {
      offOptimistic();
      for (const [emitter, name] of events) emitter.off(name as never, bump as never);
    };
  }, [client, bump]);

  return useMemo(() => {
    const joined: RoomSummary[] = [];
    const invites: Room[] = [];
    const directIds = directRoomIds(client);
    const directPartner = directPartnerByRoom(client);
    const isMuted = roomMutedChecker(client);
    const me = client.getUserId();
    const savedId = getSavedRoomId(client);
    for (const room of client.getVisibleRooms()) {
      const membership = room.getMyMembership();
      if (membership === KnownMembership.Invite) {
        invites.push(room);
        continue;
      }
      if (membership !== KnownMembership.Join || isRoomLeaving(room.roomId)) continue;
      const isDm = isDirectRoom(client, room, directIds);
      // Пустой личный чат (кроме «Избранного»), где остались только мы — не показываем.
      if (isDm && room.roomId !== savedId && room.getJoinedMemberCount() + room.getInvitedMemberCount() <= 1) continue;
      const lastEvent = lastMessage(room);
      joined.push({
        room,
        lastEvent,
        lastTs: lastEvent?.getTs() ?? room.getLastActiveTimestamp() ?? 0,
        unread: room.getUnreadNotificationCount(NotificationCountType.Total),
        highlight: room.getUnreadNotificationCount(NotificationCountType.Highlight),
        mentioned: hasUnreadMention(room, me),
        isDm,
        pinned: isRoomPinned(room),
        muted: isMuted(room.roomId),
        saved: room.roomId === savedId,
      });
    }

    // Дедупликация личных чатов по собеседнику: оставляем самый свежий (tie — с последним сообщением).
    const dmByPartner = new Map<string, number>();
    for (let i = 0; i < joined.length; i++) {
      const item = joined[i];
      if (!item.isDm) continue;
      const partner = item.room.getAvatarFallbackMember()?.userId ?? directPartner.get(item.room.roomId);
      if (!partner) continue;
      const prevIdx = dmByPartner.get(partner);
      if (prevIdx === undefined) {
        dmByPartner.set(partner, i);
        continue;
      }
      const prev = joined[prevIdx];
      const keepCurrent = item.lastTs > prev.lastTs || (item.lastTs === prev.lastTs && !!item.lastEvent && !prev.lastEvent);
      if (keepCurrent) {
        (joined[prevIdx] as RoomSummary | null) = null;
        dmByPartner.set(partner, i);
      } else {
        (joined[i] as RoomSummary | null) = null;
      }
    }
    const deduped = joined.filter((x): x is RoomSummary => x !== null);

    deduped.sort((a, b) => Number(b.saved) - Number(a.saved) || Number(b.pinned) - Number(a.pinned) || b.lastTs - a.lastTs);
    // Считаем непрочитанное только по показанным комнатам.
    const totalUnread = deduped.reduce((n, r) => (r.muted ? n : n + r.unread), 0);
    return { rooms: deduped, invites, totalUnread, savedId };
    // version — триггер пересчёта по событиям SDK
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, version]);
}
