import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { RoomManager, RoomError, sanitizeName } from '../server/rooms.js';
import { startServer } from '../server/server.js';

/* ---- unit: RoomManager ---- */

test('sanitizeName trims, strips controls, caps length', () => {
  assert.equal(sanitizeName('  tomo  '), 'tomo');
  assert.equal(sanitizeName('a\u0000b\u001fc'), 'abc');
  assert.equal(sanitizeName(''), 'プレイヤー');
  assert.equal(sanitizeName('x'.repeat(30)).length, 16);
});

test('create + join by code, duplicate names get suffix', () => {
  const rm = new RoomManager();
  const { room, member: host } = rm.createRoom({ name: 'tomo', isPublic: false });
  assert.match(room.code, /^[A-Z2-9]{6}$/);
  assert.equal(room.hostId, host.id);
  const { member: guest } = rm.joinRoom({ code: room.code.toLowerCase(), name: 'tomo' });
  assert.equal(guest.name, 'tomo#2');
  assert.equal(rm.listPublic().length, 0); // private room is not listed
});

test('public rooms are listed, full room rejects joins', () => {
  const rm = new RoomManager({ maxPlayers: 2 });
  const { room } = rm.createRoom({ name: 'a', isPublic: true });
  rm.joinRoom({ code: room.code, name: 'b' });
  const list = rm.listPublic();
  assert.equal(list.length, 1);
  assert.equal(list[0].count, 2);
  assert.equal(list[0].joinable, false);
  assert.throws(
    () => rm.joinRoom({ code: room.code, name: 'c' }),
    (e) => e instanceof RoomError && e.code === 'room_full',
  );
  assert.throws(
    () => rm.joinRoom({ code: 'ZZZZZZ', name: 'c' }),
    (e) => e.code === 'room_not_found',
  );
});

test('host leave transfers host to earliest member', () => {
  const rm = new RoomManager();
  const { room, member: host } = rm.createRoom({ name: 'a', isPublic: true });
  const { member: b } = rm.joinRoom({ code: room.code, name: 'b' });
  rm.joinRoom({ code: room.code, name: 'c' });
  const result = rm.leave(host.id);
  assert.equal(result.newHost.id, b.id);
  assert.equal(room.hostId, b.id);
});

test('kick requires host and bans reconnect', () => {
  const rm = new RoomManager();
  const { room, member: host } = rm.createRoom({ name: 'a', isPublic: true });
  const { member: b } = rm.joinRoom({ code: room.code, name: 'b' });
  assert.throws(() => rm.kick(b.id, host.id), (e) => e.code === 'not_host');
  rm.kick(host.id, b.id);
  assert.equal(room.members.size, 1);
  assert.throws(() => rm.reconnect(b.token), (e) => e.code === 'bad_token');
});

test('disconnect grace: reconnect restores, expiry removes', () => {
  let t = 1000;
  const rm = new RoomManager({ graceMs: 60_000, now: () => t });
  const { room, member: host } = rm.createRoom({ name: 'a', isPublic: true });
  const { member: b } = rm.joinRoom({ code: room.code, name: 'b' });
  rm.disconnect(b.id);
  t += 30_000;
  const back = rm.reconnect(b.token);
  assert.equal(back.member.id, b.id);
  assert.equal(back.member.connected, true);
  rm.disconnect(host.id);
  t += 61_000;
  const changes = rm.expireDisconnected();
  assert.equal(changes.length, 1);
  assert.equal(room.hostId, b.id); // host transferred after expiry
});

/* ---- integration: real WebSocket clients ---- */

let srv;
before(async () => {
  srv = await startServer({ port: 0, graceMs: 800, expireIntervalMs: 100 });
});
after(async () => { await srv.close(); });

function client() {
  const ws = new WebSocket(`ws://localhost:${srv.port}`);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const i = waiters.findIndex((w) => w.type === msg.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else queue.push(msg);
  });
  return {
    ws,
    ready: new Promise((r) => ws.on('open', r)),
    send: (obj) => ws.send(JSON.stringify(obj)),
    next(type, timeoutMs = 3000) {
      const i = queue.findIndex((m) => m.type === type);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { type, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
      });
    },
    close: () => ws.close(),
  };
}

test('ws: create public room, list, join, state broadcast', async () => {
  const a = client(); await a.ready;
  a.send({ type: 'createRoom', name: 'alice', isPublic: true });
  const joinedA = await a.next('joined');
  assert.equal(joinedA.room.members.length, 1);
  assert.equal(joinedA.room.hostId, joinedA.you.id);
  const code = joinedA.room.code;

  const b = client(); await b.ready;
  b.send({ type: 'listRooms' });
  const list = await b.next('roomList');
  assert.ok(list.rooms.some((r) => r.code === code && r.count === 1));

  b.send({ type: 'joinRoom', code, name: 'bob' });
  const joinedB = await b.next('joined');
  assert.equal(joinedB.room.members.length, 2);
  let stateA = await a.next('roomState');
  while (stateA.room.members.length !== 2) stateA = await a.next('roomState');
  a.close(); b.close();
});

test('ws: 8 players max, 9th is rejected', async () => {
  const host = client(); await host.ready;
  host.send({ type: 'createRoom', name: 'h', isPublic: false });
  const { room } = await host.next('joined');
  const guests = [];
  for (let i = 0; i < 7; i++) {
    const c = client(); await c.ready;
    c.send({ type: 'joinRoom', code: room.code, name: `g${i}` });
    await c.next('joined');
    guests.push(c);
  }
  const ninth = client(); await ninth.ready;
  ninth.send({ type: 'joinRoom', code: room.code, name: 'ninth' });
  const err = await ninth.next('error');
  assert.equal(err.code, 'room_full');
  host.close(); guests.forEach((c) => c.close()); ninth.close();
});

test('ws: host kick and close room', async () => {
  const a = client(); await a.ready;
  a.send({ type: 'createRoom', name: 'host', isPublic: false });
  const joinedA = await a.next('joined');
  const b = client(); await b.ready;
  b.send({ type: 'joinRoom', code: joinedA.room.code, name: 'guest' });
  const joinedB = await b.next('joined');

  // guest cannot kick
  b.send({ type: 'kick', targetId: joinedA.you.id });
  assert.equal((await b.next('error')).code, 'not_host');

  a.send({ type: 'kick', targetId: joinedB.you.id });
  const kicked = await b.next('kicked');
  assert.ok(kicked.message);

  a.send({ type: 'closeRoom' });
  await a.next('roomClosed');
  a.close(); b.close();
});

test('ws: disconnect then reconnect with token restores seat', async () => {
  const a = client(); await a.ready;
  a.send({ type: 'createRoom', name: 'host', isPublic: false });
  const joinedA = await a.next('joined');
  const b = client(); await b.ready;
  b.send({ type: 'joinRoom', code: joinedA.room.code, name: 'guest' });
  const joinedB = await b.next('joined');
  const token = joinedB.you.token;
  b.close();
  await new Promise((r) => setTimeout(r, 150));

  const b2 = client(); await b2.ready;
  b2.send({ type: 'reconnect', token });
  const rejoined = await b2.next('joined');
  assert.equal(rejoined.you.id, joinedB.you.id);
  assert.equal(rejoined.room.members.length, 2);
  a.close(); b2.close();
});

test('ws: invalid messages get errors, server stays up', async () => {
  const c = client(); await c.ready;
  c.ws.send('not json');
  assert.equal((await c.next('error')).code, 'bad_json');
  c.send({ type: 'nonsense' });
  assert.equal((await c.next('error')).code, 'bad_message');
  c.send({ type: 'joinRoom', code: 'ZZZZZZ', name: 'x' });
  assert.equal((await c.next('error')).code, 'room_not_found');
  c.send({ type: 'ping', t: 123 });
  assert.equal((await c.next('pong')).t, 123);
  c.close();
});

test('http: static client and shared modules are served', async () => {
  for (const path of ['/', '/js/main.js', '/js/menu.js', '/js/net.js', '/shared/sim.js', '/vendor/three.min.js', '/healthz']) {
    const res = await fetch(`http://localhost:${srv.port}${path}`);
    assert.equal(res.status, 200, path);
    await res.text();
  }
  const traversal = await fetch(`http://localhost:${srv.port}/../package.json`);
  assert.notEqual(traversal.status, 200);
});

test('public list hides rooms where everyone disconnected and counts only connected', () => {
  const rm = new RoomManager();
  const { room, member: host } = rm.createRoom({ name: 'host', isPublic: true });
  const { member: guest } = rm.joinRoom({ code: room.code, name: 'guest' });
  assert.equal(rm.listPublic()[0].count, 2);
  rm.disconnect(guest.id);
  assert.equal(rm.listPublic()[0].count, 1);
  rm.disconnect(host.id);
  assert.equal(rm.listPublic().length, 0);
});
