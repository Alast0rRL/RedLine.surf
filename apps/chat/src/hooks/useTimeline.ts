import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Direction,
  KnownMembership,
  MatrixEventEvent,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { onOptimistic } from '../lib/optimistic';
import { isBotUser } from '../bots/registry';
import { isMessageLike, isStateNotice } from '../lib/events';
import { getClearedTs, visibleAfterClear } from '../lib/clear';
import { useThrottledVersion } from './useThrottledVersion';

const PAGE = 30;

export function useTimeline(client: MatrixClient, room: Room) {
  const [version, bump] = useThrottledVersion();
  const [loadingOlder, setLoadingOlder] = useState(false);

  useEffect(() => {
    const roomEvents = [
      RoomEvent.Timeline,
      RoomEvent.TimelineReset,
      RoomEvent.LocalEchoUpdated,
      RoomEvent.Redaction,
      RoomEvent.Receipt,
      RoomEvent.AccountData,
    ] as const;
    roomEvents.forEach((e) => room.on(e as never, bump as never));
    client.on(MatrixEventEvent.Decrypted, bump);
    client.on(MatrixEventEvent.Replaced, bump);
    const offOptimistic = onOptimistic(bump);
    return () => {
      offOptimistic();
      roomEvents.forEach((e) => room.off(e as never, bump as never));
      client.off(MatrixEventEvent.Decrypted, bump);
      client.off(MatrixEventEvent.Replaced, bump);
    };
  }, [client, room, bump]);

  const events = useMemo(() => {
    const live = room.getLiveTimeline().getEvents().filter((e) => isMessageLike(e) || isStateNotice(e));
    const pending = room.getPendingEvents().filter(isMessageLike);
    return [...visibleAfterClear(room, live), ...pending];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, version]);

  // всё, что старше метки очистки, скрыто: дальше назад не листаем
  const clearedTs = getClearedTs(room);
  const clearedHit = clearedTs > 0 && room.getLiveTimeline().getEvents().some((e) => e.getTs() <= clearedTs);
  const canLoadOlder = !clearedHit && room.getLiveTimeline().getPaginationToken(Direction.Backward) !== null;

  const loadOlder = useCallback(async () => {
    if (loadingOlder) return;
    setLoadingOlder(true);
    try {
      await client.paginateEventTimeline(room.getLiveTimeline(), { backwards: true, limit: PAGE });
    } catch (e) {
      console.warn('paginate failed', e);
    } finally {
      setLoadingOlder(false);
      bump();
    }
  }, [client, room, loadingOlder, bump]);

  return { events, loadOlder, loadingOlder, canLoadOlder, cleared: clearedHit, version };
}

/**
 * Прочитал ли это сообщение живой участник, кроме автора.
 * Не считаются: сам автор, боты (их «прочитано» автоматическое) и те, кто уже вышел.
 * Неявная квитанция у отправителя события тоже не в счёт — проверяем только своё.
 */
export function isReadByOthers(room: Room, ev: MatrixEvent, me: string): boolean {
  const id = ev.getId();
  if (!id || ev.getSender() !== me) return false;
  return room.getUsersReadUpTo(ev).some(
    (u) => u !== me && !isBotUser(u) && room.getMember(u)?.membership === KnownMembership.Join,
  );
}
