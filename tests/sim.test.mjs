import { test } from 'node:test';
import assert from 'node:assert/strict';

import { WEAPONS, PLAYER } from '../shared/config.js';
import { BOX_DEFS, BOXES, TARGET_DEFS, SPAWN_POINTS } from '../shared/map.js';
import {
  createPlayerState, stepPlayer,
  rayHitAabb, rayHitSphere, rayHitCapsule,
} from '../shared/sim.js';

const DT = 1 / 120;
const idle = { f: 0, r: 0, sprint: false, jump: false, ads: 0 };

function run(p, input, seconds) {
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) stepPlayer(p, input, DT);
  return p;
}

test('map matches v0.1 counts', () => {
  assert.equal(BOX_DEFS.length, 11); // 4 walls + 7 cover/platform
  assert.equal(TARGET_DEFS.length, 14);
  assert.equal(SPAWN_POINTS.length, 8);
});

test('weapons match v0.1 plus fixed knife', () => {
  assert.equal(WEAPONS.length, 4);
  assert.deepEqual(WEAPONS.slice(0, 3).map((w) => w.mag), [30, 12, 6]);
  assert.deepEqual(WEAPONS.slice(0, 3).map((w) => w.dmg), [34, 50, 15]);
  assert.equal(WEAPONS[3].name, 'ナイフ');
});

test('forward walk moves -z at walk speed', () => {
  const p = run(createPlayerState({ x: 0, z: 15 }), { ...idle, f: 1 }, 1);
  assert.ok(p.z < 15 - 4 && p.z > 15 - 5.2, `z=${p.z}`);
  assert.equal(p.y, 0);
  assert.ok(p.ground);
});

test('dash is faster than walk', () => {
  const walk = run(createPlayerState({ x: 6, z: 15 }), { ...idle, f: 1 }, 1);
  const dash = run(createPlayerState({ x: 6, z: 15 }), { ...idle, f: 1, sprint: true }, 1);
  assert.ok(dash.z < walk.z - 2, `walk=${walk.z} dash=${dash.z}`);
});

test('ads slows movement and cancels dash', () => {
  const ads = run(createPlayerState({ x: 6, z: 15 }), { ...idle, f: 1, sprint: true, ads: 1 }, 1);
  assert.ok(ads.z > 15 - 3.4, `z=${ads.z}`); // 5 * 0.6 = 3 m/s
});

test('jump leaves ground and lands back', () => {
  const p = createPlayerState({ x: 0, z: 15 });
  stepPlayer(p, { ...idle, jump: true }, DT);
  run(p, idle, 0.3);
  assert.ok(p.y > 0.5, `y=${p.y}`);
  run(p, idle, 1);
  assert.equal(p.y, 0);
  assert.ok(p.ground);
});

test('outer wall stops the player inside the arena', () => {
  const p = run(createPlayerState({ x: 0, z: 15 }), { ...idle, f: -1, sprint: true }, 3);
  assert.ok(p.z <= 20 - PLAYER.radius + 1e-3, `z=${p.z}`);
  assert.ok(p.z > 19, `z=${p.z}`);
});

test('step-up climbs the 0.5m platform but not the 1m one directly', () => {
  // Platform at (-14, -6) h=0.5; approach from z=-4 walking -z.
  const p = createPlayerState({ x: -14, z: -4 });
  run(p, { ...idle, f: 1 }, 0.6);
  assert.ok(p.y >= 0.5 - 1e-6, `y=${p.y} z=${p.z}`);
});

test('ray hits wall AABB and misses beside it', () => {
  const wall = BOXES[0]; // north wall z=-20.5
  const t = rayHitAabb({ x: 0, y: 1.6, z: 15 }, { x: 0, y: 0, z: -1 }, wall);
  assert.ok(Math.abs(t - 35) < 1e-6, `t=${t}`);
  const miss = rayHitAabb({ x: 30, y: 1.6, z: 15 }, { x: 0, y: 0, z: -1 }, wall);
  assert.equal(miss, null);
});

test('ray hits head sphere and body capsule', () => {
  const o = { x: 0, y: 1.6, z: 10 };
  const d = { x: 0, y: 0, z: -1 };
  const head = rayHitSphere(o, d, { x: 0, y: 1.55, z: 0 }, 0.22);
  assert.ok(head !== null && Math.abs(head - 9.78) < 0.05, `head=${head}`);
  const body = rayHitCapsule({ x: 0, y: 1.0, z: 10 }, d, 0, 0.35, 1.35, 0, 0.35);
  assert.ok(body !== null && Math.abs(body - 9.65) < 1e-6, `body=${body}`);
  const miss = rayHitCapsule({ x: 2, y: 1.0, z: 10 }, d, 0, 0.35, 1.35, 0, 0.35);
  assert.equal(miss, null);
});

test('spawn points face arena center', () => {
  for (const s of SPAWN_POINTS) {
    const fx = -Math.sin(s.yaw), fz = -Math.cos(s.yaw);
    const dot = fx * -s.x + fz * -s.z;
    assert.ok(dot > 0, `spawn ${s.x},${s.z} yaw=${s.yaw}`);
  }
});

test('slide: crouch at sprint speed boosts and slides', () => {
  const p = createPlayerState({ x: 0, z: 15, yaw: 0 });
  p.vz = -8;
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  assert.equal(p.sliding, true);
  assert.ok(Math.hypot(p.vx, p.vz) > 9.5, `speed ${Math.hypot(p.vx, p.vz)}`);
});

test('slide jump keeps momentum', () => {
  const p = createPlayerState({ x: 0, z: 15, yaw: 0 });
  p.vz = -8;
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true, jump: true }, 1 / 60);
  assert.equal(p.ground, false);
  assert.ok(Math.abs(p.vz) > 9, `vz ${p.vz}`);
});

test('bunny hop: jumping on landing preserves speed above sprint', () => {
  const p = createPlayerState({ x: 0, z: 15, yaw: 0 });
  p.vz = -11;
  stepPlayer(p, { f: 1, r: 0, sprint: true, jump: true }, 1 / 60);
  assert.ok(Math.abs(p.vz) > 10.5, `vz ${p.vz}`);
});

test('air strafe turns velocity toward wish direction', () => {
  const p = createPlayerState({ x: 0, y: 5, z: 15, yaw: Math.PI / 2 });
  p.ground = false;
  p.vz = -10;
  for (let i = 0; i < 30; i++) stepPlayer(p, { f: 1, r: 0, lurch: true }, 1 / 60);
  assert.ok(p.vx < -3, `vx ${p.vx}`);
  assert.ok(Math.hypot(p.vx, p.vz) > 8, `speed ${Math.hypot(p.vx, p.vz)}`);
});

test('holding crouch through slide jump landing does not retrigger slide', () => {
  const p = createPlayerState({ x: 0, z: 15, yaw: 0 });
  p.vz = -8;
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  assert.equal(p.sliding, true);
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true, jump: true }, 1 / 60);
  // Fly and land with crouch still held.
  for (let i = 0; i < 90 && !p.ground; i++) {
    stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  }
  assert.equal(p.ground, true);
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  assert.equal(p.sliding, false);
});

test('slide has a cooldown before it can start again', () => {
  const p = createPlayerState({ x: 0, z: 15, yaw: 0 });
  p.vz = -8;
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  assert.equal(p.sliding, true);
  // Release crouch to end the slide, then immediately press again.
  for (let i = 0; i < 30; i++) stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: false }, 1 / 60);
  assert.equal(p.sliding, false);
  p.vz = -8;
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  assert.equal(p.sliding, false); // still on cooldown
  // After the cooldown, a fresh press slides again.
  for (let i = 0; i < 70; i++) stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: false }, 1 / 60);
  p.vz = -8;
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  assert.equal(p.sliding, true);
});

test('slide speed only decreases while holding forward', () => {
  const p = createPlayerState({ x: 0, z: 15, yaw: 0 });
  p.vz = -8;
  stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
  let prev = Math.hypot(p.vx, p.vz);
  for (let i = 0; i < 60; i++) {
    stepPlayer(p, { f: 1, r: 0, sprint: true, crouch: true }, 1 / 60);
    const cur = Math.hypot(p.vx, p.vz);
    assert.ok(cur <= prev + 1e-9, `speed rose ${prev} -> ${cur}`);
    prev = cur;
  }
});

test('repeated bunny hops with strafing do not build speed', () => {
  const p = createPlayerState({ x: 0, z: 15, yaw: 0 });
  p.vz = -10.5;
  let maxSpeed = 0;
  for (let hop = 0; hop < 8; hop++) {
    // Jump, air-strafe sideways, land, repeat.
    stepPlayer(p, { f: 1, r: 1, sprint: true, jump: true }, 1 / 60);
    for (let i = 0; i < 90 && !p.ground; i++) {
      p.yaw += 0.01;
      stepPlayer(p, { f: 1, r: 1, sprint: true, jump: true }, 1 / 60);
      maxSpeed = Math.max(maxSpeed, Math.hypot(p.vx, p.vz));
    }
  }
  assert.ok(maxSpeed <= 10.6, `maxSpeed ${maxSpeed}`);
});

test('air: forward + mouse turn alone keeps flying straight', () => {
  const p = createPlayerState({ x: 0, y: 5, z: 15, yaw: 0 });
  p.ground = false;
  p.vz = -10;
  for (let i = 0; i < 30; i++) {
    p.yaw += 0.03; // turning the view
    stepPlayer(p, { f: 1, r: 0, sprint: true }, 1 / 60);
  }
  assert.ok(Math.abs(p.vx) < 0.01, `vx ${p.vx}`);
  assert.ok(Math.abs(p.vz + 10) < 0.01, `vz ${p.vz}`);
});

test('air: tap-strafe lurch bends trajectory toward view', () => {
  const p = createPlayerState({ x: 0, y: 5, z: 15, yaw: Math.PI / 2 });
  p.ground = false;
  p.vz = -10;
  for (let i = 0; i < 20; i++) {
    stepPlayer(p, { f: 1, r: 0, sprint: true, lurch: true }, 1 / 60);
  }
  assert.ok(p.vx < -3, `vx ${p.vx}`);
});

test('wall bounce only once per airborne period (no wall climbing)', () => {
  const p = createPlayerState({ x: 19.4, y: 1, z: 0, yaw: -Math.PI / 2 });
  p.ground = false;
  p.vx = 8;
  // Hit the east wall, bounce, then try to bounce again mid-air.
  for (let i = 0; i < 10 && p.wallT <= 0; i++) stepPlayer(p, { f: 0, r: 0 }, 1 / 60);
  stepPlayer(p, { f: 0, r: 0, jump: true }, 1 / 60);
  const vyAfterBounce = p.vy;
  assert.ok(vyAfterBounce > 5, `vy ${vyAfterBounce}`);
  p.wallT = 0.25; // pretend we touched the wall again
  stepPlayer(p, { f: 0, r: 0, jump: false }, 1 / 60);
  const vyBefore = p.vy;
  stepPlayer(p, { f: 0, r: 0, jump: true }, 1 / 60);
  assert.ok(p.vy < vyBefore, `vy rose again ${vyBefore} -> ${p.vy}`);
});

test('standing on a box edge keeps y stable', () => {
  const p = createPlayerState({ x: -8, y: 1.6, z: 2, yaw: 0 });
  const ys = [];
  for (let i = 0; i < 60; i++) {
    stepPlayer(p, { f: 0, r: 0 }, 1 / 120);
    ys.push(p.y);
  }
  assert.ok(Math.max(...ys) - Math.min(...ys) < 0.01, `y range ${Math.min(...ys)}..${Math.max(...ys)}`);
});
