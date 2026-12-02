import {
  MatrixEventEvent,
  RoomEvent,
  type IRoomTimelineData,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isMessageLike, previewText } from './events';
import { isPinUser } from './pin';
import { playNotifySound } from './sounds';
import { getPushState, pushPermission } from './push';
import { isNativeApp, nativeApi } from './native';
import { isDirectRoom } from '../hooks/useRoomList';

/**
 * Системные уведомления, пока вкладка жива, но скрыта — когда web push выключен.
 * Если push включён, уведомления показывает service worker, а здесь молчим, чтобы не было дублей.
 */

let currentRoomId: string | null = null;
let lastSoundAt = 0;

/** Звук в открытом приложении; web push из SW не может играть свои звуки — только системные. */
function maybeSound(room: Room): void {
  if (!document.hidden && currentRoomId === room.roomId) return;
  if (Date.now() - lastSoundAt < 1500) return;
  lastSoundAt = Date.now();
  playNotifySound();
}

export function setCurrentRoom(roomId: string | null): void {
  currentRoomId = roomId;
  closeRoomNotifications(roomId);
}

/** Комнату читают в приложении — убираем её системные уведомления (счётчик «N новых» не копится). */
function closeRoomNotifications(roomId: string | null): void {
  if (!roomId || document.hidden || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((r) => r.getNotifications({ tag: roomId }))
    .then((list) => list.forEach((n) => n.close()))
    .catch(() => {});
}

document.addEventListener('visibilitychange', () => closeRoomNotifications(currentRoomId));

async function show(client: MatrixClient, ev: MatrixEvent, room: Room) {
  if (ev.getSender() === client.getUserId() || !isMessageLike(ev)) return;
  if (!client.getPushActionsForEvent(ev)?.notify) return;
  maybeSound(room);
  if (!document.hidden && currentRoomId === room.roomId) return;
  if (!document.hidden) return; // во вкладке видно бейдж — системное не нужно
  if (pushPermission() !== 'granted') return;
  if ((await getPushState(client)) === 'on') return;

  const senderId = ev.getSender()!;
  const memberName = room.getMember(senderId)?.name;
  const sender = memberName && memberName !== senderId
    ? memberName
    : isPinUser(client.getUserId()) ? 'Участник' : senderId;
  const isDm = room.getJoinedMemberCount() <= 2;

  if (isNativeApp()) {
    nativeApi?.notify(JSON.stringify({
      event_id: ev.getId() ?? '',
      room_id: room.roomId,
      type: ev.getType(),
      sender: senderId,
      sender_display_name: sender,
      room_name: room.name,
      msgtype: ev.getContent<{ msgtype?: string }>().msgtype ?? '',
      body: previewText(ev),
      is_direct: isDirectRoom(client, room),
    }));
    return;
  }

  const reg = await navigator.serviceWorker?.getRegistration();
  const title = isDm ? sender : room.name;
  const body = isDm ? previewText(ev) : `${sender}: ${previewText(ev)}`;
  const opts: NotificationOptions = {
    body,
    tag: room.roomId,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    data: { room_id: room.roomId },
  };
  if (reg) await reg.showNotification(title, opts);
  else new Notification(title, opts);
}

export function attachForegroundNotifications(client: MatrixClient): void {
  if (!isNativeApp() && !('Notification' in window)) return;
  client.on(RoomEvent.Timeline, (ev: MatrixEvent, room: Room | undefined, toStart: boolean | undefined, _removed: boolean, data: IRoomTimelineData) => {
    if (!room || toStart || !data.liveEvent) return;
    if (ev.isBeingDecrypted() || ev.shouldAttemptDecryption()) {
      ev.once(MatrixEventEvent.Decrypted, () => void show(client, ev, room));
    } else {
      void show(client, ev, room);
    }
  });
}
