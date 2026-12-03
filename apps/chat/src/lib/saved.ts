import { KnownMembership, Preset, Visibility, type MatrixClient, type Room } from 'matrix-js-sdk';
import { encryption } from '../screens/NewChat';

/** «Избранное» (как Saved Messages в Telegram): комната без других участников, её id — в account data. */
export const SAVED_TYPE = 'surf.redline.saved';
export const SAVED_NAME = 'Избранное';

export function getSavedRoomId(client: MatrixClient): string | null {
  const id = (client.getAccountData(SAVED_TYPE as never)?.getContent() as { room_id?: unknown } | undefined)?.room_id;
  return typeof id === 'string' && id ? id : null;
}

export function isSavedRoom(client: MatrixClient, room: Room | string): boolean {
  const id = getSavedRoomId(client);
  return !!id && id === (typeof room === 'string' ? room : room.roomId);
}

let pending: Promise<string> | null = null;

/** id комнаты «Избранное»; при первом обращении создаёт её и помечает в account data. */
export function ensureSavedRoom(client: MatrixClient): Promise<string> {
  const existing = getSavedRoomId(client);
  const room = existing ? client.getRoom(existing) : null;
  if (existing && room?.getMyMembership() === KnownMembership.Join) return Promise.resolve(existing);
  if (pending) return pending;
  pending = (async () => {
    if (existing) {
      // комната есть, но синк её ещё не принёс или мы из неё вышли — пробуем зайти обратно
      try {
        await client.joinRoom(existing);
        return existing;
      } catch {
        /* не вышло — создаём новую */
      }
    }
    const { room_id } = await client.createRoom({
      preset: Preset.PrivateChat,
      visibility: Visibility.Private,
      name: SAVED_NAME,
      topic: 'Заметки и пересланные сообщения',
      initial_state: encryption,
    });
    await client.setAccountData(SAVED_TYPE as never, { room_id } as never);
    return room_id;
  })().finally(() => {
    pending = null;
  });
  return pending;
}
