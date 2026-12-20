// FPS 射撃訓練場 ONLINE server (PHASE 3).
// One port serves the static client (public/ + shared/) and WebSocket.
// Rooms are in-memory only; a restart closes all rooms.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { RoomManager, RoomError } from './rooms.js';
import { RoomGame, TICK_RATE, SNAPSHOT_EVERY } from './game.js';
import { createAccountService } from './account.js';
import { sanitizeMap } from '../shared/map.js';

const root = fileURLToPath(new URL('..', import.meta.url));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(req, res) {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    if (path === '/') path = '/index.html';
    const isShared = path.startsWith('/shared/');
    const base = isShared ? join(root, 'shared') : join(root, 'public');
    const rel = isShared ? path.slice('/shared/'.length) : path.slice(1);
    const file = normalize(join(base, rel));
    if (!file.startsWith(base)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    const data = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:",
    });
    res.end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
}

export function startServer({ port = 8080, graceMs = 60_000, expireIntervalMs = 5_000, account = createAccountService() } = {}) {
  const rooms = new RoomManager({ graceMs });
  const sockets = new Map(); // memberId -> ws
  const games = new Map(); // room code -> RoomGame

  const httpServer = createServer(async (req, res) => {
    try {
      if (await account.handle(req, res)) return;
    } catch {
      if (!res.headersSent) res.writeHead(500).end('error');
      return;
    }
    serveStatic(req, res);
  });
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: 65536, // custom maps in createRoom
    verifyClient: ({ origin, req }) => {
      if (!origin) return true; // non-browser clients
      try {
        return new URL(origin).host === req.headers.host;
      } catch {
        return false;
      }
    },
  });

  function send(ws, obj) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }
  function sendError(ws, err) {
    if (err instanceof RoomError) send(ws, { type: 'error', code: err.code, message: err.message });
    else send(ws, { type: 'error', code: 'internal', message: 'サーバーエラーが発生しました' });
  }
  function broadcastRoom(room) {
    const state = rooms.roomState(room);
    for (const m of room.members.values()) {
      const ws = sockets.get(m.id);
      if (ws) send(ws, { type: 'roomState', room: state });
    }
  }
  function notice(room, text) {
    for (const m of room.members.values()) {
      const ws = sockets.get(m.id);
      if (ws) send(ws, { type: 'notice', text });
    }
  }

  function bindMember(ws, room, member) {
    // One live socket per member; a reconnect replaces the old socket.
    const old = sockets.get(member.id);
    if (old && old !== ws) {
      // Detach the previous socket before closing it. Its asynchronous close
      // event must not mark the newly reconnected member as disconnected.
      old.memberId = null;
      old.close(4000, 'replaced');
    }
    ws.memberId = member.id;
    sockets.set(member.id, ws);
    send(ws, {
      type: 'joined',
      you: { id: member.id, name: member.name, token: member.token },
      room: rooms.roomState(room),
    });
    if (room.phase === 'playing') {
      const game = games.get(room.code);
      game?.addPlayer(member.id);
      send(ws, { type: 'gameStart', room: rooms.roomState(room) });
      if (game) send(ws, game.snapshotFor(member.id, room));
    }
    broadcastRoom(room);
  }

  function requireMember(ws) {
    if (!ws.memberId) throw new RoomError('not_in_room', 'ルームに参加していません');
    return ws.memberId;
  }

  function handle(ws, msg) {
    switch (msg.type) {
      case 'listRooms':
        send(ws, { type: 'roomList', rooms: rooms.listPublic() });
        break;
      case 'createRoom': {
        if (ws.memberId) throw new RoomError('already_in_room', 'すでにルームに参加しています');
        const { room, member } = rooms.createRoom({ name: ws.account?.name ?? msg.name, isPublic: msg.isPublic, map: account.isOwner(ws.account?.id) ? sanitizeMap(msg.map) : null }); // custom maps: owner only
        member.discordId = ws.account?.id ?? null;
        bindMember(ws, room, member);
        break;
      }
      case 'joinRoom': {
        if (ws.memberId) throw new RoomError('already_in_room', 'すでにルームに参加しています');
        if ((ws.failedJoins ?? 0) >= 10) {
          throw new RoomError('too_many_attempts', '参加の試行が多すぎます。少し待ってから試してください');
        }
        let joined;
        try {
          joined = rooms.joinRoom({ code: msg.code, name: ws.account?.name ?? msg.name });
        } catch (err) {
          ws.failedJoins = (ws.failedJoins ?? 0) + 1;
          throw err;
        }
        const { room, member } = joined;
        member.discordId = ws.account?.id ?? null;
        bindMember(ws, room, member);
        notice(room, `${member.name} が参加しました`);
        break;
      }
      case 'reconnect': {
        if (ws.memberId) throw new RoomError('already_in_room', 'すでにルームに参加しています');
        const { room, member } = rooms.reconnect(msg.token);
        bindMember(ws, room, member);
        notice(room, `${member.name} が再接続しました`);
        break;
      }
      case 'leaveRoom': {
        const id = requireMember(ws);
        const result = rooms.leave(id);
        if (result) {
          games.get(result.room.code)?.removePlayer(id);
          if (result.closed) games.delete(result.room.code);
        }
        sockets.delete(id);
        ws.memberId = null;
        send(ws, { type: 'left' });
        if (result && !result.closed) {
          if (result.newHost) notice(result.room, `ホストが ${result.newHost.name} になりました`);
          broadcastRoom(result.room);
        }
        break;
      }
      case 'kick': {
        const id = requireMember(ws);
        const { room, target } = rooms.kick(id, String(msg.targetId ?? ''));
        games.get(room.code)?.removePlayer(target.id);
        const targetWs = sockets.get(target.id);
        sockets.delete(target.id);
        if (targetWs) {
          targetWs.memberId = null;
          send(targetWs, { type: 'kicked', message: 'ホストにより退出させられました' });
        }
        notice(room, `${target.name} が退出させられました`);
        broadcastRoom(room);
        break;
      }
      case 'closeRoom': {
        const id = requireMember(ws);
        const { room: closedRoom, members } = rooms.closeRoom(id);
        games.delete(closedRoom.code);
        for (const m of members) {
          const mws = sockets.get(m.id);
          sockets.delete(m.id);
          if (mws) {
            mws.memberId = null;
            send(mws, { type: 'roomClosed', message: 'ホストがルームを閉じました' });
          }
        }
        break;
      }
      case 'startGame': {
        const id = requireMember(ws);
        const room = rooms.roomOf(id);
        if (!room) throw new RoomError('not_in_room', 'ルームに参加していません');
        if (room.hostId !== id) throw new RoomError('not_host', 'ホストだけがゲームを開始できます');
        if (room.phase === 'playing') throw new RoomError('already_playing', 'すでにゲーム中です');
        room.phase = 'playing';
        const game = new RoomGame({ map: room.map });
        games.set(room.code, game);
        for (const m of room.members.values()) game.addPlayer(m.id);
        for (const m of room.members.values()) {
          const mws = sockets.get(m.id);
          if (mws) {
            send(mws, { type: 'gameStart', room: rooms.roomState(room) });
            send(mws, game.snapshotFor(m.id, room));
          }
        }
        broadcastRoom(room);
        break;
      }
      case 'input': {
        const id = ws.memberId;
        if (!id) break;
        const room = rooms.roomOf(id);
        if (room?.phase === 'playing') games.get(room.code)?.setInput(id, msg);
        break;
      }
      case 'ping':
        send(ws, { type: 'pong', t: msg.t ?? null });
        break;
      default:
        throw new RoomError('bad_message', '不明なメッセージです');
    }
  }

  wss.on('connection', (ws, req) => {
    ws.memberId = null;
    ws.account = account.sessionFromRequest(req);
    ws.isAlive = true;
    ws.msgWindow = [];
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => { /* e.g. max payload; close handler cleans up */ });
    ws.on('message', (data) => {
      // Rate limit: 120 messages / 10s per connection (input will get its
      // own budget in PHASE 4).
      const now = Date.now();
      let peekType = null;
      try { peekType = JSON.parse(data.toString())?.type; } catch { /* handled below */ }
      if (peekType === 'input') {
        ws.inputWindow = (ws.inputWindow ?? []).filter((t) => now - t < 1000);
        if (ws.inputWindow.length >= 120) return; // drop excess inputs silently
        ws.inputWindow.push(now);
      }
      ws.msgWindow = ws.msgWindow.filter((t) => now - t < 10_000);
      if (peekType !== 'input' && ws.msgWindow.length >= 120) {
        send(ws, { type: 'error', code: 'rate_limited', message: '送信が多すぎます' });
        return;
      }
      ws.msgWindow.push(now);
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        send(ws, { type: 'error', code: 'bad_json', message: '不正なデータです' });
        return;
      }
      if (!msg || typeof msg.type !== 'string') {
        send(ws, { type: 'error', code: 'bad_message', message: '不正なメッセージです' });
        return;
      }
      try {
        handle(ws, msg);
      } catch (err) {
        sendError(ws, err);
      }
    });
    ws.on('close', () => {
      const id = ws.memberId;
      if (!id) return;
      // Ignore stale sockets: only the currently registered socket may
      // transition the member to the disconnected state.
      if (sockets.get(id) !== ws) {
        ws.memberId = null;
        return;
      }
      sockets.delete(id);
      ws.memberId = null;
      const result = rooms.disconnect(id);
      if (result) games.get(result.room.code)?.clearInput(id);
      if (result) {
        notice(result.room, `${result.member.name} の接続が切れました（60秒以内なら再接続できます）`);
        broadcastRoom(result.room);
      }
    });
  });

  const expireTimer = setInterval(() => {
    for (const change of rooms.expireDisconnected()) {
      games.get(change.room.code)?.removePlayer(change.member.id);
      if (change.closed) games.delete(change.room.code);
      if (!change.closed) {
        if (change.newHost) notice(change.room, `ホストが ${change.newHost.name} になりました`);
        broadcastRoom(change.room);
      }
    }
  }, expireIntervalMs);

  const gameLoop = setInterval(() => {
    for (const [code, game] of games) {
      const room = rooms.rooms.get(code);
      if (!room || room.phase !== 'playing') continue;
      game.tick();
      let ended = false;
      for (const { event, to } of game.drainEvents()) {
        if (event.type === 'matchEnd') ended = true;
        // Attach display names so clients need no lookup.
        if (event.killerId) event.killerName = room.members.get(event.killerId)?.name ?? '';
        if (event.victimId) event.victimName = room.members.get(event.victimId)?.name ?? '';
        if (event.winnerId) event.winnerName = room.members.get(event.winnerId)?.name ?? '';
        if (event.scoreboard) {
          for (const row of event.scoreboard) row.name = room.members.get(row.id)?.name ?? '';
        }
        for (const m of room.members.values()) {
          if (to && m.id !== to) continue;
          const mws = sockets.get(m.id);
          if (mws) send(mws, { type: 'event', event });
        }
      }
      if (ended) {
        const results = [];
        for (const m of room.members.values()) {
          const gp = game.players.get(m.id);
          if (m.discordId && gp) {
            results.push({
              id: m.discordId, name: m.name,
              kills: gp.kills, deaths: gp.deaths,
              won: game.winnerId === m.id,
            });
          }
        }
        if (results.length) {
          account.store.recordMatch(results).catch(() => { /* stats are best-effort */ });
        }
        room.phase = 'lobby';
        games.delete(code);
        broadcastRoom(room);
        continue;
      }
      if (game.tickCount % SNAPSHOT_EVERY === 0) {
        for (const m of room.members.values()) {
          if (!m.connected) continue;
          const mws = sockets.get(m.id);
          if (mws) send(mws, game.snapshotFor(m.id, room));
        }
      }
    }
  }, 1000 / TICK_RATE);

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);

  return new Promise((resolve) => {
    httpServer.listen(port, () => {
      resolve({
        httpServer,
        wss,
        rooms,
        games,
        port: httpServer.address().port,
        async close() {
          clearInterval(expireTimer);
          clearInterval(gameLoop);
          clearInterval(heartbeat);
          for (const ws of wss.clients) ws.terminate();
          await new Promise((r) => wss.close(r));
          await new Promise((r) => httpServer.close(r));
        },
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8080);
  const { port: actual } = await startServer({ port });
  console.log(`fps-training-online server: http://localhost:${actual}/`);
}
