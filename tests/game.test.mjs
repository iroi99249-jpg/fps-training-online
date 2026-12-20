import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { RoomGame, sanitizeInput } from '../server/game.js';
import { startServer } from '../server/server.js';

const roomStub = (ids) => ({
  members: new Map(ids.map((id) => [id, { name: id, connected: true }])),
});

test('sanitizeInput clamps and rejects non-finite values', () => {
  const input = sanitizeInput({
    seq: 5, f: 99, r: -99, sprint: 1, jump: 0, ads: 7,
    yaw: NaN, pitch: 99, weapon: 42, fire: 'yes',
  });
  assert.equal(input.f, 1);
  assert.equal(input.r, -1);
  assert.equal(input.ads, 1);
  assert.equal(input.yaw, 0);
  assert.equal(input.pitch, 1.5);
  assert.equal(input.weapon, 3); // clamped to knife index
  assert.equal(input.sprint, true);
  assert.equal(input.jump, false);
});

test('server simulation moves player from input only', () => {
  const game = new RoomGame();
  const p = game.addPlayer('a');
  const startZ = p.state.z;
  // Face -z regardless of spawn for a predictable direction.
  game.setInput('a', { seq: 1, f: 1, r: 0, yaw: 0, pitch: 0 });
  for (let i = 0; i < 60; i++) game.tick();
  assert.ok(p.state.z < startZ - 3, `z ${startZ} -> ${p.state.z}`);
});

test('stale input packets are ignored', () => {
  const game = new RoomGame();
  game.addPlayer('a');
  assert.equal(game.setInput('a', { seq: 10, f: 1, yaw: 0 }), true);
  assert.equal(game.setInput('a', { seq: 10, f: -1, yaw: 0 }), false);
  assert.equal(game.setInput('a', { seq: 3, f: -1, yaw: 0 }), false);
  assert.equal(game.players.get('a').input.f, 1);
});

test('client cannot teleport: position fields in input are ignored', () => {
  const game = new RoomGame();
  const p = game.addPlayer('a');
  const { x, z } = p.state;
  game.setInput('a', { seq: 1, f: 0, r: 0, yaw: 0, x: 999, y: 999, z: 999, hp: 9999 });
  for (let i = 0; i < 60; i++) game.tick();
  assert.equal(p.state.x, x);
  assert.equal(p.state.z, z);
  assert.equal(p.state.y, 0);
});

test('wall collision applies on the server', () => {
  const game = new RoomGame();
  const p = game.addPlayer('a');
  p.state.x = 0; p.state.z = 15; p.state.yaw = Math.PI; // face +z wall
  game.setInput('a', { seq: 1, f: 1, r: 0, sprint: true, yaw: Math.PI, pitch: 0 });
  for (let i = 0; i < 180; i++) game.tick();
  assert.ok(p.state.z <= 19.6 + 1e-3, `z=${p.state.z}`);
  assert.ok(p.state.z > 19, `z=${p.state.z}`);
});

test('jump and dash work through server input', () => {
  const game = new RoomGame();
  const p = game.addPlayer('a');
  p.state.x = 6; p.state.z = 15;
  game.setInput('a', { seq: 1, f: 1, r: 0, sprint: true, jump: true, yaw: 0, pitch: 0 });
  let maxY = 0;
  for (let i = 0; i < 30; i++) { game.tick(); maxY = Math.max(maxY, p.state.y); }
  assert.ok(maxY > 0.5, `maxY=${maxY}`);
  for (let i = 0; i < 30; i++) game.tick();
  assert.ok(p.state.z < 15 - 3, `dash z=${p.state.z}`);
});

test('snapshot contains all players and ack', () => {
  const game = new RoomGame();
  game.addPlayer('a');
  game.addPlayer('b');
  game.setInput('a', { seq: 7, f: 0, yaw: 1, pitch: 0.2, weapon: 1 });
  game.tick();
  const snap = game.snapshotFor('a', roomStub(['a', 'b']));
  assert.equal(snap.players.length, 2);
  assert.equal(snap.ack, 7);
  const me = snap.players.find((pl) => pl.id === 'a');
  assert.equal(me.weapon, 1);
  assert.equal(me.yaw, 1);
});

test('spawns are spread apart', () => {
  const game = new RoomGame();
  const positions = [];
  for (let i = 0; i < 8; i++) {
    const p = game.addPlayer(`p${i}`);
    positions.push([p.state.x, p.state.z]);
  }
  const unique = new Set(positions.map(([x, z]) => `${x},${z}`));
  assert.equal(unique.size, 8);
});

/* ---- integration ---- */

let srv;
before(async () => { srv = await startServer({ port: 0, graceMs: 2000, expireIntervalMs: 100 }); });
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
    next(type, timeoutMs = 4000) {
      const i = queue.findIndex((m) => m.type === type);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        waiters.push({ type, resolve });
        setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
      });
    },
    close: () => ws.close(),
  };
}

test('ws: host starts game, inputs move players, snapshots sync', async () => {
  const a = client(); await a.ready;
  a.send({ type: 'createRoom', name: 'host', isPublic: false });
  const joinedA = await a.next('joined');
  const b = client(); await b.ready;
  b.send({ type: 'joinRoom', code: joinedA.room.code, name: 'guest' });
  const joinedB = await b.next('joined');

  // Guest cannot start.
  b.send({ type: 'startGame' });
  assert.equal((await b.next('error')).code, 'not_host');

  a.send({ type: 'startGame' });
  await a.next('gameStart');
  await b.next('gameStart');
  const snap0 = await a.next('snapshot');
  assert.equal(snap0.players.length, 2);
  const me0 = snap0.players.find((p) => p.id === joinedA.you.id);

  // Host runs forward (yaw 0 = -z) for ~1 second of inputs.
  let seq = 0;
  const timer = setInterval(() => {
    a.send({ type: 'input', seq: seq++, f: 1, r: 0, sprint: true, jump: false, ads: 0, yaw: 0, pitch: 0, weapon: 0 });
  }, 33);
  await new Promise((r) => setTimeout(r, 1100));
  clearInterval(timer);

  // Drain snapshots until we see clear movement.
  let moved = null;
  for (let i = 0; i < 40 && !moved; i++) {
    const snap = await a.next('snapshot');
    const me = snap.players.find((p) => p.id === joinedA.you.id);
    if (Math.hypot(me.x - me0.x, me.z - me0.z) > 3) moved = me;
  }
  assert.ok(moved, 'host player moved on server');
  assert.ok(moved.z < me0.z, `z ${me0.z} -> ${moved.z}`);

  // Guest sees the host in snapshots too.
  const snapB = await b.next('snapshot');
  assert.ok(snapB.players.some((p) => p.id === joinedA.you.id));
  assert.ok(snapB.players.some((p) => p.id === joinedB.you.id));

  // Late joiner spawns into the running game.
  const c = client(); await c.ready;
  c.send({ type: 'joinRoom', code: joinedA.room.code, name: 'late' });
  await c.next('joined');
  await c.next('gameStart');
  const snapC = await c.next('snapshot');
  assert.equal(snapC.players.length, 3);

  a.close(); b.close(); c.close();
});
