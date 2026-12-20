// Room management logic (transport-independent, unit-testable).
// PHASE 3: public/private rooms, invite codes, max 8, host management,
// disconnect grace + reconnect by token. Game state arrives in PHASE 4/5.

import { randomBytes, randomUUID } from 'node:crypto';
import { MAX_PLAYERS } from '../shared/config.js';

export class RoomError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L

export function sanitizeName(raw) {
  const name = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 16);
  return name || 'プレイヤー';
}

export function normalizeCode(raw) {
  return String(raw ?? '').trim().toUpperCase();
}

export class RoomManager {
  constructor({ maxPlayers = MAX_PLAYERS, graceMs = 60_000, now = () => Date.now() } = {}) {
    this.maxPlayers = maxPlayers;
    this.graceMs = graceMs;
    this.now = now;
    this.rooms = new Map(); // code -> room
    this.byToken = new Map(); // token -> { code, id }
    this.byId = new Map(); // member id -> code
  }

  genCode() {
    for (let i = 0; i < 100; i++) {
      const bytes = randomBytes(6);
      let code = '';
      for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
      if (!this.rooms.has(code)) return code;
    }
    throw new RoomError('code_exhausted', 'ルームコードを生成できませんでした');
  }

  uniqueName(room, base) {
    const taken = new Set([...room.members.values()].map((m) => m.name));
    if (!taken.has(base)) return base;
    for (let i = 2; i < 100; i++) {
      const candidate = `${base}#${i}`.slice(0, 16);
      if (!taken.has(candidate)) return candidate;
    }
    return base;
  }

  addMember(room, rawName) {
    const member = {
      id: randomUUID(),
      token: randomBytes(24).toString('base64url'),
      name: this.uniqueName(room, sanitizeName(rawName)),
      connected: true,
      disconnectedAt: null,
      joinedAt: this.now(),
    };
    room.members.set(member.id, member);
    this.byToken.set(member.token, { code: room.code, id: member.id });
    this.byId.set(member.id, room.code);
    return member;
  }

  createRoom({ name, isPublic, map = null }) {
    const room = {
      code: this.genCode(),
      isPublic: !!isPublic,
      hostId: null,
      members: new Map(),
      banned: new Set(),
      phase: 'lobby', // lobby | playing
      map, // sanitized custom map or null (default)
      createdAt: this.now(),
    };
    this.rooms.set(room.code, room);
    const member = this.addMember(room, name);
    room.hostId = member.id;
    return { room, member };
  }

  joinRoom({ code: rawCode, name }) {
    const code = normalizeCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) throw new RoomError('room_not_found', 'ルームが見つかりません。コードを確認してください');
    if (room.members.size >= this.maxPlayers) {
      throw new RoomError('room_full', 'ルームが満員です（最大8人）');
    }
    const member = this.addMember(room, name);
    return { room, member };
  }

  reconnect(token) {
    const ref = this.byToken.get(String(token ?? ''));
    if (!ref) throw new RoomError('bad_token', '再接続情報が無効です');
    const room = this.rooms.get(ref.code);
    const member = room?.members.get(ref.id);
    if (!room || !member) throw new RoomError('bad_token', '再接続情報が無効です');
    if (room.banned.has(member.token)) throw new RoomError('kicked', 'このルームから退出させられています');
    member.connected = true;
    member.disconnectedAt = null;
    return { room, member };
  }

  roomOf(memberId) {
    const code = this.byId.get(memberId);
    return code ? this.rooms.get(code) : undefined;
  }

  removeMember(room, member) {
    room.members.delete(member.id);
    this.byToken.delete(member.token);
    this.byId.delete(member.id);
    let closed = false;
    let newHost = null;
    if (room.members.size === 0) {
      this.rooms.delete(room.code);
      closed = true;
    } else if (room.hostId === member.id) {
      const members = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt);
      newHost = members.find((m) => m.connected) ?? members[0];
      room.hostId = newHost.id;
    }
    return { closed, newHost };
  }

  leave(memberId) {
    const room = this.roomOf(memberId);
    const member = room?.members.get(memberId);
    if (!room || !member) return null;
    const { closed, newHost } = this.removeMember(room, member);
    return { room, member, closed, newHost };
  }

  disconnect(memberId) {
    const room = this.roomOf(memberId);
    const member = room?.members.get(memberId);
    if (!room || !member) return null;
    member.connected = false;
    member.disconnectedAt = this.now();
    return { room, member };
  }

  // Remove members whose reconnect grace expired. Returns change list.
  expireDisconnected() {
    const changes = [];
    const t = this.now();
    for (const room of [...this.rooms.values()]) {
      for (const member of [...room.members.values()]) {
        if (!member.connected && member.disconnectedAt !== null &&
            t - member.disconnectedAt > this.graceMs) {
          const { closed, newHost } = this.removeMember(room, member);
          changes.push({ room, member, closed, newHost });
          if (closed) break;
        }
      }
    }
    return changes;
  }

  kick(hostId, targetId) {
    const room = this.roomOf(hostId);
    if (!room) throw new RoomError('not_in_room', 'ルームに参加していません');
    if (room.hostId !== hostId) throw new RoomError('not_host', 'ホストだけがキックできます');
    if (targetId === hostId) throw new RoomError('bad_target', '自分はキックできません');
    const target = room.members.get(targetId);
    if (!target) throw new RoomError('bad_target', '対象が見つかりません');
    room.banned.add(target.token);
    this.removeMember(room, target);
    return { room, target };
  }

  closeRoom(hostId) {
    const room = this.roomOf(hostId);
    if (!room) throw new RoomError('not_in_room', 'ルームに参加していません');
    if (room.hostId !== hostId) throw new RoomError('not_host', 'ホストだけがルームを閉じられます');
    const members = [...room.members.values()];
    for (const m of members) {
      this.byToken.delete(m.token);
      this.byId.delete(m.id);
    }
    this.rooms.delete(room.code);
    return { room, members };
  }

  listPublic() {
    return [...this.rooms.values()]
      .filter((r) => r.isPublic)
      .map((r) => ({
        room: r,
        connected: [...r.members.values()].filter((m) => m.connected).length,
      }))
      // Rooms whose members all disconnected (reconnect grace) are
      // effectively empty: do not list them as if people were inside.
      .filter(({ connected }) => connected > 0)
      .sort((a, b) => a.room.createdAt - b.room.createdAt)
      .map(({ room: r, connected }) => ({
        code: r.code,
        hostName: r.members.get(r.hostId)?.name ?? '',
        count: connected,
        max: this.maxPlayers,
        joinable: r.members.size < this.maxPlayers,
        mapName: r.map?.name ?? '射撃訓練場',
      }));
  }

  roomState(room) {
    return {
      code: room.code,
      isPublic: room.isPublic,
      phase: room.phase,
      hostId: room.hostId,
      map: room.map ?? null,
      mapName: room.map?.name ?? '射撃訓練場',
      max: this.maxPlayers,
      members: [...room.members.values()]
        .sort((a, b) => a.joinedAt - b.joinedAt)
        .map((m) => ({
          id: m.id,
          name: m.name,
          connected: m.connected,
          isHost: m.id === room.hostId,
        })),
    };
  }
}
