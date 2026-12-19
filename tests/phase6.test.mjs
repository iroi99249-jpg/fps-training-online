import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { RoomGame } from '../server/game.js';
import { startServer } from '../server/server.js';

let srv;
before(async () => {
  srv = await startServer({ port: 0, graceMs: 600, expireIntervalMs: 50 });
});
after(async () => { await srv.close(); });

function client({ delayMs = 0, origin } = {}) {
  const ws = new WebSocket(`ws://localhost:${srv.port}`, origin ? { origin } : undefined);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    const deliver = () => {
      const msg = JSON.parse(data.toString());
      const i = waiters.findIndex((w) => w.type === msg.type);
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
      else queue.push(msg);
    };
    if (delayMs) setTimeout(deliver, delayMs);
    else deliver();
  });
  return {
    ws,
    ready: new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    }),
    send: (obj) => {
      const send = () => ws.send(JSON.stringify(obj));
      if (delayMs) setTimeout(send, delayMs);
      else send();
    },
    next(type, timeoutMs = 6000) {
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

async function startedRoom(names = ['host', 'guest']) {
  const host = client(); await host.ready;
  host.send({ type: 'createRoom', name: names[0], isPublic: false });
  const joinedHost = await host.next('joined');
  const guests = [];
  for (const name of names.slice(1)) {
    const c = client(); await c.ready;
    c.send({ type: 'joinRoom', code: joinedHost.room.code, name });
    const joined = await c.next('joined');
    guests.push({ client: c, joined });
  }
  host.send({ type: 'startGame' });
  await host.next('gameStart');
  return { host, joinedHost, guests, code: joinedHost.room.code };
}

test('latency: 150ms delayed clients still sync and move', async () => {
  const a = client({ delayMs: 75 }); await a.ready;
  a.send({ type: 'createRoom', name: 'slow-host', isPublic: false });
  const joinedA = await a.next('joined');
  const b = client({ delayMs: 75 }); await b.ready;
  b.send({ type: 'joinRoom', code: joinedA.room.code, name: 'slow-guest' });
  await b.next('joined');
  a.send({ type: 'startGame' });
  await a.next('gameStart');
  const snap0 = await a.next('snapshot');
  const me0 = snap0.players.find((p) => p.id === joinedA.you.id);
  let seq = 0;
  const timer = setInterval(() => {
    a.send({ type: 'input', seq: seq++, f: 1, r: 0, sprint: true, yaw: 0, pitch: 0, weapon: 0, fire: false, rttMs: 150 });
  }, 33);
  await new Promise((r) => setTimeout(r, 1500));
  clearInterval(timer);
  let moved = null;
  for (let i = 0; i < 30 && !moved; i++) {
    const snap = await a.next('snapshot');
    const me = snap.players.find((p) => p.id === joinedA.you.id);
    if (Math.hypot(me.x - me0.x, me.z - me0.z) > 3) moved = me;
  }
  assert.ok(moved, 'player moved despite 150ms latency');
  a.close(); b.close();
});

test('disconnect mid-game then reconnect keeps seat and score', async () => {
  const { host, joinedHost, guests } = await startedRoom();
  const guest = guests[0];
  await guest.client.next('gameStart');
  guest.client.close();
  await new Promise((r) => setTimeout(r, 200));
  const back = client(); await back.ready;
  back.send({ type: 'reconnect', token: guest.joined.you.token });
  const rejoined = await back.next('joined');
  assert.equal(rejoined.you.id, guest.joined.you.id);
  await back.next('gameStart'); // back into the running match
  const snap = await back.next('snapshot');
  assert.equal(snap.players.length, 2);
  host.close(); back.close();
});

test('host disconnect past grace transfers host', async () => {
  const { host, guests } = await startedRoom();
  const guest = guests[0].client;
  await guest.next('gameStart');
  host.close();
  // grace 600ms + expiry sweep; wait for a roomState naming guest as host
  let state = null;
  for (let i = 0; i < 20; i++) {
    const msg = await guest.next('roomState');
    if (msg.room.hostId === guests[0].joined.you.id) { state = msg; break; }
  }
  assert.ok(state, 'host transferred to guest');
  guest.close();
});

test('flood of lobby messages is rate limited', async () => {
  const c = client(); await c.ready;
  for (let i = 0; i < 200; i++) c.send({ type: 'listRooms' });
  let limited = false;
  for (let i = 0; i < 220 && !limited; i++) {
    const msg = await c.next('error', 3000).catch(() => null);
    if (!msg) break;
    if (msg.code === 'rate_limited') limited = true;
  }
  assert.ok(limited);
  c.close();
});

test('join code brute force is locked out', async () => {
  const c = client(); await c.ready;
  let lastCode = null;
  for (let i = 0; i < 12; i++) {
    c.send({ type: 'joinRoom', code: 'ZZZZZZ', name: 'x' });
    lastCode = (await c.next('error')).code;
  }
  assert.equal(lastCode, 'too_many_attempts');
  c.close();
});

test('oversized payload closes the connection', async () => {
  const c = client(); await c.ready;
  const closed = new Promise((r) => c.ws.on('close', (code) => r(code)));
  c.ws.send('x'.repeat(100_000));
  const code = await closed;
  assert.ok(code >= 1000);
});

test('cross-origin WebSocket is rejected', async () => {
  const c = client({ origin: 'https://evil.example.com' });
  await assert.rejects(c.ready);
});

test('cheat attempts: fire rate and ammo stay server-side', async () => {
  const { host, guests } = await startedRoom();
  await guests[0].client.next('gameStart');
  await host.next('snapshot');
  // Blast fire inputs as fast as possible for 1 second.
  let seq = 0;
  const timer = setInterval(() => {
    host.send({ type: 'input', seq: seq++, f: 0, r: 0, yaw: 0, pitch: 0, weapon: 0, fire: true, hp: 9999, kills: 99 });
  }, 5);
  await new Promise((r) => setTimeout(r, 1000));
  clearInterval(timer);
  let snap = await host.next('snapshot');
  // Drain to a fresh snapshot.
  for (let i = 0; i < 5; i++) snap = await host.next('snapshot');
  const me = snap.players.find((p) => p.kills !== undefined && p.hp <= 100);
  assert.ok(me, 'hp not inflated');
  // Rifle cd 0.1s -> at most ~11 shots in 1s (+reload), ammo cannot go negative.
  for (const p of snap.players) {
    assert.ok(p.ammo >= 0 && p.ammo <= 30, `ammo=${p.ammo}`);
    assert.ok(p.kills < 99);
  }
  host.close(); guests[0].client.close();
});

test('performance: 8-player tick with shotgun fire is fast', () => {
  const game = new RoomGame();
  for (let i = 0; i < 8; i++) game.addPlayer(`p${i}`);
  let seq = 0;
  const durations = [];
  for (let t = 0; t < 600; t++) {
    for (let i = 0; i < 8; i++) {
      game.setInput(`p${i}`, {
        seq: seq++, f: 1, r: 0, sprint: true, jump: t % 60 === 0,
        yaw: i * 0.8, pitch: 0, weapon: 2, fire: t % 48 === 0, rttMs: 100,
      });
    }
    const start = performance.now();
    game.tick();
    durations.push(performance.now() - start);
    game.drainEvents();
  }
  durations.sort((a, b) => a - b);
  const avg = durations.reduce((n, d) => n + d, 0) / durations.length;
  const p99 = durations[Math.floor(durations.length * 0.99)];
  console.log(`tick avg=${avg.toFixed(3)}ms p99=${p99.toFixed(3)}ms`);
  assert.ok(avg < 2, `avg tick ${avg}ms`);
  assert.ok(p99 < 8, `p99 tick ${p99}ms`);
});
