import { RoomEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { isAutoAnswerFrom } from './autoAnswer';
import { shouldAutoAccept } from './roles';

/**
 * Приглашения, которые принимаются сами (иначе чат висит в «Ожидаем, пока примет чат»):
 * - «Домашний экран»: от ID из списка автоответа, иначе звонок не дойдёт;
 * - личный чат от админа или между людьми с ролью «семья» — это решает сервер по ролям.
 * Приглашения от остальных не трогаем.
 */
function myInvite(client: MatrixClient, room: Room) {
  const me = client.getUserId();
  return me ? room.getMember(me)?.events.member : undefined;
}

export function attachAutoJoin(client: MatrixClient): () => void {
  const pending = new Set<string>();
  let stopped = false;

  async function tryJoin(room: Room): Promise<void> {
    if (room.getMyMembership() !== 'invite' || pending.has(room.roomId)) return;
    const invite = myInvite(client, room);
    const inviter = invite?.getSender();
    if (!inviter) return;
    pending.add(room.roomId);
    try {
      let accept = isAutoAnswerFrom(inviter);
      if (!accept && invite?.getContent().is_direct === true) {
        accept = await shouldAutoAccept(client.getAccessToken() ?? '', inviter);
      }
      if (accept && !stopped && room.getMyMembership() === 'invite') await client.joinRoom(room.roomId);
    } catch {
      // приглашение остаётся в списке, его можно принять вручную
    } finally {
      pending.delete(room.roomId);
    }
  }

  for (const room of client.getRooms()) void tryJoin(room);
  const onMembership = (room: Room, membership: string) => {
    if (membership === 'invite') void tryJoin(room);
  };
  client.on(RoomEvent.MyMembership, onMembership);
  return () => {
    stopped = true;
    client.off(RoomEvent.MyMembership, onMembership);
  };
}
