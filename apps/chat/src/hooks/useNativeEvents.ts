import { useEffect, useRef } from 'react';
import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { accept, getSnapshot, hangup, reject, subscribe } from '../call/CallManager';
import { isNativeApp, nativeApi, onNative } from '../lib/native';
import { sendText } from '../lib/send';
import { navigate } from './useHashRoute';

/** Сколько ждём входящий звонок после ответа из шторки (приложение могло ещё синхронизироваться). */
const ACCEPT_GRACE_MS = 30_000;

function lastLiveEvent(client: MatrixClient, roomId: string): MatrixEvent | null {
  const room = client.getRoom(roomId);
  if (!room) return null;
  const events = room.getLiveTimeline().getEvents();
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].getId()?.startsWith('$')) return events[i];
  }
  return null;
}

function markRoomRead(client: MatrixClient, roomId: string): void {
  const last = lastLiveEvent(client, roomId);
  if (last) client.sendReadReceipt(last).catch(() => {});
  nativeApi?.clearRoom(roomId);
}

/**
 * События нативной оболочки: открытие комнаты из уведомления, ответ из шторки,
 * прочтение и управление звонком. ready() зовём после подписки — оболочка отдаст очередь.
 */
export function useNativeEvents(client: MatrixClient | null): void {
  const clientRef = useRef(client);
  clientRef.current = client;
  const pendingAccept = useRef(new Map<string, number>());

  useEffect(() => {
    if (!isNativeApp()) return;

    // Ответ из шторки мог прийти до синхронизации: принимаем, как только появится входящий в этой комнате.
    const maybeAccept = () => {
      const s = getSnapshot();
      if (s.phase !== 'incoming' || !s.roomId) return;
      const until = pendingAccept.current.get(s.roomId);
      if (!until) return;
      pendingAccept.current.delete(s.roomId);
      if (Date.now() <= until) void accept(false);
    };

    const off = [
      onNative('open-room', ({ roomId }) => navigate.room(roomId)),
      onNative('open-route', ({ route }) => { location.hash = route.replace(/^\/?#?/, ''); }),
      onNative('reply', ({ roomId, text }) => {
        const c = clientRef.current;
        if (!c) return;
        void sendText(c, roomId, text)
          .then(() => markRoomRead(c, roomId))
          .catch(() => undefined);
      }),
      onNative('mark-read', ({ roomId }) => {
        const c = clientRef.current;
        if (c) markRoomRead(c, roomId);
      }),
      onNative('call-accept', ({ roomId }) => {
        const s = getSnapshot();
        if (s.phase === 'incoming' && s.roomId === roomId) void accept(false);
        else {
          pendingAccept.current.set(roomId, Date.now() + ACCEPT_GRACE_MS);
          maybeAccept();
        }
      }),
      onNative('call-decline', ({ roomId }) => {
        const s = getSnapshot();
        if (s.phase === 'incoming' && s.roomId === roomId) void reject();
      }),
      onNative('call-hangup', ({ roomId }) => {
        const s = getSnapshot();
        if (s.roomId === roomId && s.phase !== 'idle' && s.phase !== 'ended') void hangup();
      }),
    ];
    const offCall = subscribe(maybeAccept);
    // ready() после установки слушателей: оболочка сбросит накопленные события
    nativeApi?.ready();
    return () => {
      off.forEach((fn) => fn());
      offCall();
    };
  }, []);
}
