import { ClientEvent, RoomEvent, RoomMemberEvent, type MatrixClient, type Room, type RoomMember } from 'matrix-js-sdk';
import { getConfig } from '../config';
import { findAdminRoom, runAdminCommand } from './admin';

function isLocalUser(userId: string): boolean {
  return userId.endsWith(':' + getConfig().serverName);
}

function isDirectRoom(client: MatrixClient, room: Room, userId: string): boolean {
  const ev = room.getMember(userId)?.events.member;
  const content = ev?.getContent() as { is_direct?: unknown } | undefined;
  if (content?.is_direct === true) return true;
  const direct = client.getAccountData('m.direct' as never)?.getContent() as Record<string, unknown> | undefined;
  const rooms = direct?.[userId];
  return Array.isArray(rooms) && rooms.includes(room.roomId);
}

function invitedByMe(client: MatrixClient, room: Room, userId: string): boolean {
  const me = client.getUserId();
  if (!me) return false;
  const ev = room.getMember(userId)?.events.member;
  return ev?.getSender() === me;
}

function qualifyingInvite(client: MatrixClient, room: Room): { userId: string; roomId: string } | null {
  if (room.getMyMembership() !== 'join') return null;
  const others = room.getMembers().filter((m) => m.userId !== client.getUserId() && (m.membership === 'join' || m.membership === 'invite'));
  if (others.length !== 1) return null;
  const other = others[0];
  if (other.membership !== 'invite') return null;
  if (!isLocalUser(other.userId)) return null;
  if (!invitedByMe(client, room, other.userId)) return null;
  if (!isDirectRoom(client, room, other.userId)) return null;
  return { userId: other.userId, roomId: room.roomId };
}

export function attachAdminForceJoin(client: MatrixClient): () => void {
  const done = new Set<string>();

  const maybeForceJoin = async (room: Room): Promise<void> => {
    let target: { userId: string; roomId: string } | null;
    try {
      target = qualifyingInvite(client, room);
    } catch (e) {
      console.warn('adminAutoJoin: check failed', e);
      return;
    }
    if (!target) return;
    const key = `${target.roomId}|${target.userId}`;
    if (done.has(key)) return;

    let adminRoom: string | null;
    try {
      adminRoom = await findAdminRoom(client);
    } catch (e) {
      console.warn('adminAutoJoin: admin room lookup failed', e);
      return;
    }
    if (!adminRoom) return;
    if (done.has(key)) return;

    // Reserve before the async command so parallel events don't duplicate it.
    done.add(key);
    try {
      const reply = await runAdminCommand(client, adminRoom, `!admin users force-join-room ${target.userId} ${target.roomId}`);
      if (/fail|error|not found|not invited/i.test(reply.body)) {
        console.warn('adminAutoJoin: force-join failed', reply.body);
      }
    } catch (e) {
      // Allow retry later (e.g. transient network / server not ready).
      done.delete(key);
      console.warn('adminAutoJoin: force-join error', e);
    }
  };

  const checkRoom = (room: Room): void => {
    void maybeForceJoin(room);
  };

  for (const room of client.getRooms()) checkRoom(room);

  const onMembership = (_event: unknown, member: RoomMember): void => {
    if (member.userId === client.getUserId()) return;
    const room = client.getRoom(member.roomId);
    if (room) checkRoom(room);
  };

  const onNewRoom = (room: Room): void => {
    checkRoom(room);
  };

  // Re-check on our own membership too (state may complete after room appears).
  const onMyMembership = (room: Room): void => {
    checkRoom(room);
  };

  client.on(RoomMemberEvent.Membership, onMembership);
  client.on(ClientEvent.Room, onNewRoom);
  client.on(RoomEvent.MyMembership, onMyMembership);

  return () => {
    client.off(RoomMemberEvent.Membership, onMembership);
    client.off(ClientEvent.Room, onNewRoom);
    client.off(RoomEvent.MyMembership, onMyMembership);
  };
}
