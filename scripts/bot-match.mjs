// Load / soak test: 8 bots play a real match over WebSocket.
// Usage: node scripts/bot-match.mjs [seconds] [ws://host:port]
// Without a URL it starts an in-process server on an ephemeral port.

import WebSocket from 'ws';
import { startServer } from '../server/server.js';

const seconds = Number(process.argv[2] || 20);
const externalUrl = process.argv[3];

let srv = null;
let url = externalUrl;
if (!url) {
  srv = await startServer({ port: 0 });
  url = `ws://localhost:${srv.port}`;
}

function bot(name) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  const state = { id: null, snapshot: null, snapshots: 0, kills: 0, deaths: 0, errors: 0, seq: 0 };
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'snapshot') { state.snapshot = msg; state.snapshots++; }
    if (msg.type === 'event' && msg.event.type === 'kill') {
      if (msg.event.killerId === state.id) state.kills++;
      if (msg.event.victimId === state.id) state.deaths++;
    }
    if (msg.type === 'error') state.errors++;
    const i = waiters.findIndex((w) => w.type === msg.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else queue.push(msg);
  });
  return {
    ws, state,
    ready: new Promise((r) => ws.on('open', r)),
    send: (obj) => ws.send(JSON.stringify(obj)),
    next(type) {
      const i = queue.findIndex((m) => m.type === type);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve) => waiters.push({ type, resolve }));
    },
  };
}

const bots = [];
const host = bot('bot0');
await host.ready;
host.send({ type: 'createRoom', name: 'bot0', isPublic: true });
const joined = await host.next('joined');
host.state.id = joined.you.id;
bots.push(host);
for (let i = 1; i < 8; i++) {
  const b = bot(`bot${i}`);
  await b.ready;
  b.send({ type: 'joinRoom', code: joined.room.code, name: `bot${i}` });
  b.state.id = (await b.next('joined')).you.id;
  bots.push(b);
}
host.send({ type: 'startGame' });
await host.next('gameStart');
console.log(`8 bots in room ${joined.room.code}, playing ${seconds}s...`);

const started = Date.now();
const timer = setInterval(() => {
  for (const b of bots) {
    const snap = b.state.snapshot;
    if (!snap) continue;
    const me = snap.players.find((p) => p.id === b.state.id);
    if (!me || !me.alive) continue;
    const foes = snap.players.filter((p) => p.id !== b.state.id && p.alive);
    if (!foes.length) continue;
    const foe = foes.reduce((best, p) =>
      Math.hypot(p.x - me.x, p.z - me.z) < Math.hypot(best.x - me.x, best.z - me.z) ? p : best);
    const dx = foe.x - me.x, dz = foe.z - me.z;
    const dist = Math.hypot(dx, dz);
    b.send({
      type: 'input',
      seq: b.state.seq++,
      f: dist > 7 ? 1 : 0,
      r: dist <= 7 ? (Math.sin(Date.now() / 700 + b.state.seq) > 0 ? 1 : -1) : 0,
      sprint: dist > 12,
      jump: Math.random() < 0.02,
      ads: dist > 10 ? 1 : 0,
      yaw: Math.atan2(-dx, -dz),
      pitch: Math.atan2(0, dist),
      weapon: 0,
      fire: dist < 30,
      rttMs: 20,
    });
  }
}, 33);

await new Promise((r) => setTimeout(r, seconds * 1000));
clearInterval(timer);
const elapsed = (Date.now() - started) / 1000;
const totalKills = bots.reduce((n, b) => n + b.state.kills, 0);
const totalDeaths = bots.reduce((n, b) => n + b.state.deaths, 0);
console.log(`elapsed ${elapsed.toFixed(1)}s`);
for (const [i, b] of bots.entries()) {
  console.log(
    `bot${i}: snapshots=${b.state.snapshots} (${(b.state.snapshots / elapsed).toFixed(1)}/s) ` +
    `kills=${b.state.kills} deaths=${b.state.deaths} errors=${b.state.errors}`,
  );
}
console.log(`total kills=${totalKills} deaths=${totalDeaths}`);
if (srv) {
  const game = [...srv.games.values()][0];
  if (game) console.log(`server tick=${game.tickCount} (${(game.tickCount / elapsed).toFixed(1)}/s)`);
}
bots.forEach((b) => b.ws.close());
await srv?.close();
if (totalKills === 0) {
  console.error('FAIL: no kills happened');
  process.exit(1);
}
console.log('OK');
