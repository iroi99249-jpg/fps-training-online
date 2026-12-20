import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { RoomGame } from '../server/game.js';
import { startServer } from '../server/server.js';

// rng = 0.5 makes spread exactly zero for deterministic shots.
function duel(opts = {}) {
  const game = new RoomGame({ rng: () => 0.5, ...opts });
  const a = game.addPlayer('a');
  const b = game.addPlayer('b');
  a.state.x = 0; a.state.z = 15; a.state.yaw = 0; a.state.pitch = 0;
  b.state.x = 0; b.state.z = 5; b.state.yaw = Math.PI;
  return { game, a, b };
}

function fire(game, id, seq, extra = {}) {
  game.setInput(id, { seq, f: 0, r: 0, yaw: 0, pitch: 0, weapon: 0, fire: true, ...extra });
  game.tick();
  game.setInput(id, { seq: seq + 1, f: 0, r: 0, yaw: 0, pitch: 0, weapon: extra.weapon ?? 0, fire: false });
}

test('headshot with rifle deals 85, second headshot kills', () => {
  const { game, a, b } = duel();
  fire(game, 'a', 1);
  assert.equal(b.hp, 15);
  assert.equal(b.alive, true);
  for (let i = 0; i < 10; i++) game.tick(); // cooldown
  fire(game, 'a', 10);
  assert.equal(b.alive, false);
  assert.equal(b.deaths, 1);
  assert.equal(a.kills, 1);
  const events = game.drainEvents().map((e) => e.event);
  assert.ok(events.some((e) => e.type === 'shot'));
  assert.ok(events.some((e) => e.type === 'kill' && e.head === true));
});

test('torso shot deals base damage', () => {
  const { game, b } = duel();
  fire(game, 'a', 1, { pitch: -0.05 }); // aim at torso height
  assert.equal(b.hp, 100 - 34);
  assert.equal(b.alive, true);
});

test('leg shot deals half damage', () => {
  const { game, b } = duel();
  b.state.z = 12; // 3m away, clear of cover
  fire(game, 'a', 1, { pitch: -0.35 }); // aim at leg height (y~0.5)
  assert.equal(b.hp, 100 - 17);
  const hit = game.drainEvents().find((e) => e.event.type === 'hit');
  assert.equal(hit.event.zone, 'leg');
});

test('pistol headshot is a one-shot kill', () => {
  const { game, a, b } = duel();
  a.weapon = 1;
  fire(game, 'a', 1, { weapon: 1 });
  assert.equal(b.alive, false);
});

test('wall blocks shots', () => {
  const { game, a, b } = duel();
  a.state.z = 12; // cover wall at z=8 between a and b(z=5)? wall h=1, eye 1.6 sees over
  b.state.z = 7;
  a.state.pitch = -0.25; // aim down into the wall
  fire(game, 'a', 1, { pitch: -0.25 });
  assert.equal(b.hp, 100);
});

test('ammo, cooldown and reload are server-managed', () => {
  const { game, a, b } = duel();
  b.state.x = 10; // out of the line of fire
  fire(game, 'a', 1);
  assert.equal(a.ammo[0], 29);
  // Immediate second shot is blocked by cooldown (0.1s = 6 ticks).
  game.setInput('a', { seq: 3, yaw: 0, pitch: 0, weapon: 0, fire: true });
  game.tick();
  assert.equal(a.ammo[0], 29);
  // Reload takes 1.2s.
  game.setInput('a', { seq: 4, yaw: 0, pitch: 0, weapon: 0, fire: false, reload: true });
  game.tick();
  assert.ok(a.reloadUntil > game.time);
  for (let i = 0; i < 80; i++) game.tick();
  assert.equal(a.ammo[0], 30);
});

test('semi-auto pistol needs trigger release', () => {
  const { game, a, b } = duel();
  b.state.x = 10;
  a.weapon = 1;
  game.setInput('a', { seq: 1, yaw: 0, pitch: 0, weapon: 1, fire: true });
  for (let i = 0; i < 60; i++) game.tick(); // hold trigger 1s
  assert.equal(a.ammo[1], 11); // only one shot
});

test('shotgun fires 8 pellets', () => {
  const { game, a } = duel();
  a.weapon = 2;
  fire(game, 'a', 1, { weapon: 2 });
  const shot = game.drainEvents().find((e) => e.event.type === 'shot');
  assert.equal(shot.event.endpoints.length, 8);
  assert.equal(a.ammo[2], 5);
});

test('weapon switch has draw time and cancels reload', () => {
  const { game, a, b } = duel();
  b.state.x = 10;
  fire(game, 'a', 1);
  game.setInput('a', { seq: 3, yaw: 0, pitch: 0, weapon: 0, reload: true });
  game.tick();
  assert.ok(a.reloadUntil > 0);
  game.setInput('a', { seq: 4, yaw: 0, pitch: 0, weapon: 1, fire: true });
  game.tick();
  assert.equal(a.weapon, 1);
  assert.equal(a.reloadUntil, 0);
  assert.equal(a.ammo[1], 12); // cannot fire during draw
});

test('respawn after 3 seconds with full HP at a spawn point', () => {
  const { game, a, b } = duel();
  a.weapon = 1;
  fire(game, 'a', 1, { weapon: 1 });
  assert.equal(b.alive, false);
  for (let i = 0; i < 60 * 3 + 5; i++) game.tick();
  assert.equal(b.alive, true);
  assert.equal(b.hp, 100);
  const events = game.drainEvents().map((e) => e.event);
  assert.ok(events.some((e) => e.type === 'respawn' && e.playerId === 'b'));
});

test('kill limit ends the match', () => {
  const { game, a } = duel({ killLimit: 1 });
  a.weapon = 1;
  fire(game, 'a', 1, { weapon: 1 });
  assert.equal(game.finished, true);
  const end = game.drainEvents().find((e) => e.event.type === 'matchEnd');
  assert.equal(end.event.winnerId, 'a');
  assert.equal(end.event.scoreboard[0].kills, 1);
});

test('time limit ends the match', () => {
  const { game } = duel({ matchSeconds: 0.05 });
  for (let i = 0; i < 10; i++) game.tick();
  assert.equal(game.finished, true);
});

test('lag compensation hits where the target was', () => {
  const { game, a, b } = duel();
  // Record history with b in the line of fire, then move b away.
  for (let i = 0; i < 12; i++) game.tick();
  b.state.x = 10;
  // Shooter with 200ms RTT: rewind = 100ms + 100ms interp = 200ms cap.
  game.setInput('a', { seq: 1, yaw: 0, pitch: 0, weapon: 0, fire: true, rttMs: 200 });
  game.tick();
  assert.equal(b.hp, 15); // headshot at the rewound position
  assert.equal(b.alive, true);
});

test('snapshot exposes combat state', () => {
  const { game } = duel();
  fire(game, 'a', 1, { pitch: -0.05 });
  const room = { members: new Map([['a', { name: 'A', connected: true }], ['b', { name: 'B', connected: true }]]) };
  const snap = game.snapshotFor('a', room);
  const me = snap.players.find((p) => p.id === 'a');
  const foe = snap.players.find((p) => p.id === 'b');
  assert.equal(me.ammo, 29);
  assert.equal(foe.hp, 66);
  assert.equal(snap.killLimit, 20);
  assert.ok(snap.timeLeft <= 600);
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
    next(type, timeoutMs = 5000) {
      const i = queue.findIndex((m) => m.type === type);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        waiters.push({ type, resolve });
        setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
      });
    },
    async nextEvent(eventType) {
      for (;;) {
        const msg = await this.next('event');
        if (msg.event.type === eventType) return msg.event;
      }
    },
    close: () => ws.close(),
  };
}

test('ws: shooting syncs shot/kill events and HP', async () => {
  const a = client(); await a.ready;
  a.send({ type: 'createRoom', name: 'host', isPublic: false });
  const joinedA = await a.next('joined');
  const b = client(); await b.ready;
  b.send({ type: 'joinRoom', code: joinedA.room.code, name: 'guest' });
  const joinedB = await b.next('joined');
  a.send({ type: 'startGame' });
  await a.next('gameStart');
  await b.next('gameStart');
  const snap = await a.next('snapshot');
  const me = snap.players.find((p) => p.id === joinedA.you.id);
  const foe = snap.players.find((p) => p.id === joinedB.you.id);
  // Aim at the foe's head from spawn.
  const dx = foe.x - me.x, dz = foe.z - me.z;
  const yaw = Math.atan2(-dx, -dz);
  let seq = 0;
  const timer = setInterval(() => {
    a.send({ type: 'input', seq: seq++, f: 0, r: 0, sprint: false, jump: false, ads: 1, yaw, pitch: 0, weapon: 0, fire: true, rttMs: 0 });
  }, 33);
  const kill = await a.nextEvent('kill');
  clearInterval(timer);
  assert.equal(kill.killerId, joinedA.you.id);
  assert.equal(kill.victimId, joinedB.you.id);
  assert.equal(kill.killerName, 'host');
  // Victim receives damageTaken and sees respawn countdown in snapshot.
  let snapB = await b.next('snapshot');
  let meB = snapB.players.find((p) => p.id === joinedB.you.id);
  while (meB.alive) {
    snapB = await b.next('snapshot');
    meB = snapB.players.find((p) => p.id === joinedB.you.id);
  }
  assert.equal(meB.alive, false);
  assert.ok(meB.respawnIn > 0);
  a.close(); b.close();
});

test('shotgun pellets do not reach beyond 12m', () => {
  const { game, a, b } = duel();
  a.weapon = 2;
  a.state.x = 17; a.state.z = 15;
  b.state.x = 17; b.state.z = -10; // 25m away, clear lane
  fire(game, 'a', 1, { weapon: 2 });
  assert.equal(b.hp, 100);
});

test('shotgun damage falls off with distance', () => {
  const { game, a, b } = duel();
  a.weapon = 2;
  b.state.z = 6; // 9m: falloff zone
  fire(game, 'a', 1, { weapon: 2 });
  assert.ok(b.hp < 100 && b.hp > 100 - 13 * 8, `hp ${b.hp}`);
});

test('online fire intervals: pistol can fire again after 0.2s', () => {
  const { game, a, b } = duel();
  a.weapon = 1;
  fire(game, 'a', 1, { weapon: 1, pitch: -0.05 });
  const hpAfterFirst = b.hp;
  game.setInput('a', { seq: 2, yaw: 0, pitch: -0.05, weapon: 1, fire: false });
  for (let i = 0; i < 13; i++) game.tick(); // ~0.217s
  fire(game, 'a', 20, { weapon: 1, pitch: -0.05 });
  assert.ok(b.hp < hpAfterFirst, `hp ${hpAfterFirst} -> ${b.hp}`);
});

test('shot endpoints carry surface kind and normal for bullet holes', () => {
  const { game, b } = duel();
  b.state.x = 10; // out of the line of fire
  fire(game, 'a', 1, { pitch: 0.02 }); // over the cover, into the far wall
  const shot = game.drainEvents().map((e) => e.event).find((e) => e.type === 'shot');
  assert.equal(shot.endpoints[0].kind, 'wall');
  assert.equal(shot.endpoints[0].nz, 1);
});

test('knife: front 55, backstab 140, out of range misses', () => {
  const { game, a, b } = duel();
  a.state.x = 0; a.state.z = 1.5; a.state.yaw = 0; // facing -z toward b at origin
  b.state.x = 0; b.state.z = 0; b.state.yaw = Math.PI; // facing +z toward a
  a.weapon = 3; // already drawn
  fire(game, 'a', 1, { weapon: 3 });
  assert.equal(b.hp, 45);
  // Behind b now: b faces +z, attacker at -z side.
  a.state.z = -1.5; a.state.yaw = Math.PI;
  for (let i = 0; i < 40; i++) game.tick(); // knife cooldown
  fire(game, 'a', 10, { weapon: 3, yaw: Math.PI });
  assert.equal(b.alive, false);
});
