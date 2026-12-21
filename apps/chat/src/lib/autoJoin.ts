import { RoomEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { isAutoAnswerFrom } from './autoAnswer';

/**
 * «Домашний экран»: приглашения в чат от ID из списка автоответа принимаются сами,
 * иначе звонок не дойдёт (комната висит в «Ожидаем, пока примет чат»).
 * Приглашения от остальных не трогаем.
 */
function inviterOf(client: MatrixClient, room: Room): string | undefined {
  const me = client.getUserId();
  return me ? room.getMember(me)?.events.member?.getSender() : undefined;
}

function tryJoin(client: MatrixClient, room: Room): void {
  if (room.getMyMembership() !== 'invite') return;
  if (!isAutoAnswerFrom(inviterOf(client, room))) return;
  client.joinRoom(room.roomId).catch(() => {});
}

export function attachAutoJoin(client: MatrixClient): () => void {
  for (const room of client.getRooms()) tryJoin(client, room);
  const onMembership = (room: Room, membership: string) => {
    if (membership === 'invite') tryJoin(client, room);
  };
  client.on(RoomEvent.MyMembership, onMembership);
  return () => client.off(RoomEvent.MyMembership, onMembership);
}
