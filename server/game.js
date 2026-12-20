// Authoritative per-room game simulation (PHASE 4: movement sync).
// Clients send inputs only; positions are computed here with the shared
// simulation, so a client cannot teleport or speed-hack.
// PHASE 5 adds shooting / HP / kills on top of this.

import { createPlayerState, stepPlayer, rayHitAabb, rayHitSphere, rayHitCapsule } from '../shared/sim.js';
import { mapBoxes, mapSpawns } from '../shared/map.js';
import { WEAPONS, PLAYER } from '../shared/config.js';

export const TICK_RATE = 60;
export const SNAPSHOT_EVERY = 3; // 20 Hz snapshots
export const MATCH_SECONDS = 600; // 10 minutes
export const KILL_LIMIT = 20;
export const RESPAWN_SECONDS = 3;
// Online damage balance (torso base per weapon; offline values unchanged).
// Rifle 34: head 85 / torso 34x3 / legs 17x6. Pistol 45: head 113 (1 shot)
// / torso 45x3 / legs 23x5. Shotgun 13x8: torso up to 104 at point blank.
export const ONLINE_DAMAGE = [34, 45, 13, 55]; // knife: 55 front / 140 backstab
export const HIT_MULTIPLIERS = { head: 2.5, torso: 1, leg: 0.5 };
// Online fire intervals: rifle 600rpm, pistol 300rpm, shotgun 75rpm.
export const ONLINE_FIRE_INTERVAL = [0.1, 0.2, 0.8, 0.45];
// Pellet/bullet reach and damage falloff (full damage to falloffStart,
// then linear down to minFactor at maxRange; beyond that no hit).
export const ONLINE_RANGE = [
  { maxRange: 60, falloffStart: 35, minFactor: 0.7 },
  { maxRange: 45, falloffStart: 25, minFactor: 0.6 },
  { maxRange: 12, falloffStart: 6, minFactor: 0.25 },
  { maxRange: 2.4, falloffStart: 2.4, minFactor: 1 },
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const finite = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);

export function sanitizeInput(msg) {
  return {
    seq: Number.isInteger(msg.seq) ? msg.seq : -1,
    f: clamp(finite(msg.f), -1, 1),
    r: clamp(finite(msg.r), -1, 1),
    sprint: !!msg.sprint,
    jump: !!msg.jump,
    crouch: !!msg.crouch,
    lurch: !!msg.lurch,
    ads: clamp(finite(msg.ads), 0, 1),
    yaw: finite(msg.yaw),
    pitch: clamp(finite(msg.pitch), -1.5, 1.5),
    weapon: clamp(Number.isInteger(msg.weapon) ? msg.weapon : 0, 0, WEAPONS.length - 1),
    fire: !!msg.fire,
    reload: !!msg.reload,
    rttMs: clamp(finite(msg.rttMs), 0, 400),
  };
}

const IDLE_INPUT = { seq: -1, f: 0, r: 0, sprint: false, jump: false, crouch: false, lurch: false, ads: 0, yaw: 0, pitch: 0, weapon: 0, fire: false, reload: false, rttMs: 0 };

export class RoomGame {
  constructor({ matchSeconds = MATCH_SECONDS, killLimit = KILL_LIMIT, respawnSeconds = RESPAWN_SECONDS, rng = Math.random, map = null } = {}) {
    this.map = map;
    this.boxes = mapBoxes(map);
    this.spawns = mapSpawns(map);
    this.players = new Map(); // id -> player record
    this.tickCount = 0;
    this.time = 0;
    this.matchSeconds = matchSeconds;
    this.killLimit = killLimit;
    this.respawnSeconds = respawnSeconds;
    this.rng = rng;
    this.events = []; // drained by the server after each tick
    this.finished = false;
    this.history = []; // {t, pos: Map id->{x,y,z}} for lag compensation
  }

  pickSpawn() {
    // Farthest spawn point from current players (first player: index 0).
    let best = 0;
    let bestDist = -1;
    this.spawns.forEach((s, i) => {
      let minDist = Infinity;
      for (const p of this.players.values()) {
        minDist = Math.min(minDist, Math.hypot(p.state.x - s.x, p.state.z - s.z));
      }
      if (minDist > bestDist) { bestDist = minDist; best = i; }
    });
    return best;
  }

  addPlayer(id) {
    if (this.players.has(id)) return this.players.get(id);
    const spawnIdx = this.pickSpawn();
    const spawn = this.spawns[spawnIdx];
    const player = {
      state: createPlayerState(spawn),
      input: { ...IDLE_INPUT, yaw: spawn.yaw },
      lastSeq: -1,
      spawnIdx,
      hp: PLAYER.maxHp,
      alive: true,
      kills: 0,
      deaths: 0,
      weapon: 0,
      ammo: WEAPONS.map((w) => w.mag),
      cooldownUntil: 0,
      reloadUntil: 0,
      drawUntil: 0,
      heat: 0,
      prevFire: false,
      respawnAt: 0,
    };
    this.players.set(id, player);
    return player;
  }

  removePlayer(id) {
    this.players.delete(id);
  }

  // Returns false for stale/duplicate input packets.
  setInput(id, rawMsg) {
    const player = this.players.get(id);
    if (!player) return false;
    const input = sanitizeInput(rawMsg);
    if (input.seq <= player.lastSeq) return false;
    player.lastSeq = input.seq;
    player.input = input;
    player.state.yaw = input.yaw;
    player.state.pitch = input.pitch;
    return true;
  }

  clearInput(id) {
    const player = this.players.get(id);
    if (player) player.input = { ...IDLE_INPUT, yaw: player.state.yaw, pitch: player.state.pitch, weapon: player.input.weapon };
  }

  emit(event, to = null) {
    this.events.push({ event, to });
  }

  drainEvents() {
    const events = this.events;
    this.events = [];
    return events;
  }

  posAt(id, t) {
    // Lag compensation: position of a player at time t (history ~250ms).
    let best = this.history[0] ?? null;
    for (const frame of this.history) {
      if (frame.t <= t) best = frame;
      else break;
    }
    return best?.pos.get(id) ?? null;
  }

  tryShoot(id, player) {
    const w = WEAPONS[player.weapon];
    if (this.time < player.cooldownUntil || this.time < player.reloadUntil || this.time < player.drawUntil) return;
    if (player.ammo[player.weapon] <= 0) {
      this.startReload(player);
      return;
    }
    player.ammo[player.weapon]--;
    player.cooldownUntil = this.time + ONLINE_FIRE_INTERVAL[player.weapon];
    player.heat = Math.min(1, player.heat + 0.15);
    const st = player.state;
    const origin = { x: st.x, y: st.y + PLAYER.eye, z: st.z };
    const speed = Math.hypot(st.vx, st.vz);
    const spread = (w.spr + player.heat * 0.03 * (w.pel > 1 ? 0 : 1) + (speed > 1 ? 0.02 : 0) + (st.ground ? 0 : 0.09)) *
      (1 - player.input.ads * 0.6) * 0.7; // NDC spread -> approx radians
    // Rewind targets by half RTT + interpolation delay, capped at 200ms.
    const rewindT = this.time - Math.min(0.2, player.input.rttMs / 2000 + 0.1);
    const range = ONLINE_RANGE[player.weapon];
    const endpoints = [];
    for (let i = 0; i < w.pel; i++) {
      const yaw = st.yaw + (this.rng() - 0.5) * spread;
      const pitch = st.pitch + (this.rng() - 0.5) * spread;
      const dir = {
        x: -Math.sin(yaw) * Math.cos(pitch),
        y: Math.sin(pitch),
        z: -Math.cos(yaw) * Math.cos(pitch),
      };
      let bestT = range.maxRange;
      let bestHit = null;
      for (const b of this.boxes) {
        const t = rayHitAabb(origin, dir, b);
        if (t !== null && t < bestT) { bestT = t; bestHit = { kind: 'wall', box: b }; }
      }
      if (dir.y < -1e-9) {
        const t = -origin.y / dir.y;
        if (t > 0 && t < bestT) { bestT = t; bestHit = { kind: 'floor' }; }
      }
      for (const [targetId, target] of this.players) {
        if (targetId === id || !target.alive) continue;
        const pos = this.posAt(targetId, rewindT) ?? target.state;
        const zones = [
          ['head', rayHitSphere(origin, dir, { x: pos.x, y: pos.y + 1.6, z: pos.z }, 0.24)],
          ['torso', rayHitCapsule(origin, dir, pos.x, pos.y + 0.9, pos.y + 1.25, pos.z, 0.32)],
          ['leg', rayHitCapsule(origin, dir, pos.x, pos.y + 0.1, pos.y + 0.75, pos.z, 0.28)],
        ];
        for (const [zone, t] of zones) {
          if (t !== null && t < bestT) {
            bestT = t;
            bestHit = { kind: 'player', targetId, target, head: zone === 'head', zone };
          }
        }
      }
      const end = {
        x: round(origin.x + dir.x * bestT),
        y: round(origin.y + dir.y * bestT),
        z: round(origin.z + dir.z * bestT),
        kind: bestHit?.kind ?? 'none',
      };
      if (bestHit?.kind === 'floor') {
        end.nx = 0; end.ny = 1; end.nz = 0;
      } else if (bestHit?.kind === 'wall') {
        // Surface normal = closest face plane of the hit box.
        const b = bestHit.box;
        const faces = [
          [Math.abs(end.x - b.minx), -1, 0, 0], [Math.abs(end.x - b.maxx), 1, 0, 0],
          [Math.abs(end.y - b.miny), 0, -1, 0], [Math.abs(end.y - b.maxy), 0, 1, 0],
          [Math.abs(end.z - b.minz), 0, 0, -1], [Math.abs(end.z - b.maxz), 0, 0, 1],
        ].sort((a, c) => a[0] - c[0])[0];
        end.nx = faces[1]; end.ny = faces[2]; end.nz = faces[3];
      }
      endpoints.push(end);
      if (bestHit?.kind === 'player') {
        this.applyDamage(id, player, bestHit.targetId, bestHit.target, player.weapon, bestHit.zone, bestT);
      }
    }
    this.emit({ type: 'shot', shooterId: id, weapon: player.weapon, origin, endpoints });
    if (player.ammo[player.weapon] === 0) this.startReload(player);
  }

  applyDamage(attackerId, attacker, victimId, victim, weaponIdx, zone, distance = 0) {
    if (!victim.alive || this.finished) return;
    const head = zone === 'head';
    const range = ONLINE_RANGE[weaponIdx];
    const falloff = distance <= range.falloffStart
      ? 1
      : Math.max(range.minFactor,
        1 - (1 - range.minFactor) * (distance - range.falloffStart) / (range.maxRange - range.falloffStart));
    let damage = Math.max(1, Math.round(ONLINE_DAMAGE[weaponIdx] * HIT_MULTIPLIERS[zone] * falloff));
    if (weaponIdx === 3) {
      // Knife: flat damage, big backstab bonus when behind the victim.
      const fx = -Math.sin(victim.state.yaw), fz = -Math.cos(victim.state.yaw);
      const dx = attacker.state.x - victim.state.x, dz = attacker.state.z - victim.state.z;
      const len = Math.hypot(dx, dz) || 1;
      damage = (dx / len) * fx + (dz / len) * fz < -0.3 ? 140 : 55;
    }
    victim.hp -= damage;
    this.emit({ type: 'hit', victimId, damage, head, zone, hpLeft: Math.max(0, victim.hp) }, attackerId);
    this.emit({ type: 'damageTaken', fromId: attackerId, damage, head, zone }, victimId);
    if (victim.hp <= 0) {
      victim.hp = 0;
      victim.alive = false;
      victim.deaths++;
      victim.respawnAt = this.time + this.respawnSeconds;
      attacker.kills++;
      this.emit({
        type: 'kill', killerId: attackerId, victimId,
        weapon: attacker.weapon, head, zone,
        killerKills: attacker.kills,
      });
      if (attacker.kills >= this.killLimit) this.finish(attackerId);
    }
  }

  startReload(player) {
    const w = WEAPONS[player.weapon];
    if (this.time < player.reloadUntil || this.time < player.drawUntil) return;
    if (player.ammo[player.weapon] >= w.mag) return;
    player.reloadUntil = this.time + w.rl;
  }

  respawn(id, player) {
    const spawnIdx = this.pickSpawn();
    const spawn = this.spawns[spawnIdx];
    player.state = createPlayerState(spawn);
    player.input = { ...IDLE_INPUT, yaw: spawn.yaw, weapon: player.weapon };
    player.hp = PLAYER.maxHp;
    player.alive = true;
    player.ammo = WEAPONS.map((w) => w.mag);
    player.cooldownUntil = 0;
    player.reloadUntil = 0;
    player.heat = 0;
    this.emit({ type: 'respawn', playerId: id });
  }

  finish(winnerId) {
    this.winnerId = winnerId;
    if (this.finished) return;
    this.finished = true;
    this.emit({ type: 'matchEnd', winnerId, scoreboard: this.scoreboard() });
  }

  scoreboard() {
    return [...this.players.entries()]
      .map(([id, p]) => ({ id, kills: p.kills, deaths: p.deaths }))
      .sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
  }

  tick(dt = 1 / TICK_RATE) {
    this.tickCount++;
    this.time += dt;
    if (!this.finished && this.time >= this.matchSeconds) {
      const top = this.scoreboard()[0];
      this.finish(top?.id ?? null);
    }
    // Record positions for lag compensation (keep ~250ms).
    const pos = new Map();
    for (const [id, p] of this.players) pos.set(id, { x: p.state.x, y: p.state.y, z: p.state.z });
    this.history.push({ t: this.time, pos });
    while (this.history.length && this.history[0].t < this.time - 0.25) this.history.shift();

    for (const [id, player] of this.players) {
      if (!player.alive) {
        if (!this.finished && this.time >= player.respawnAt) this.respawn(id, player);
        continue;
      }
      // Weapon switch / reload / fire, all validated server-side.
      if (player.input.weapon !== player.weapon) {
        player.weapon = player.input.weapon;
        player.reloadUntil = 0;
        player.drawUntil = this.time + WEAPONS[player.weapon].draw;
      }
      if (player.reloadUntil && this.time >= player.reloadUntil) {
        player.ammo[player.weapon] = WEAPONS[player.weapon].mag;
        player.reloadUntil = 0;
      }
      if (player.input.reload) this.startReload(player);
      player.heat = Math.max(0, player.heat - dt * 1.5);
      const w = WEAPONS[player.weapon];
      const wantFire = player.input.fire && (w.auto || !player.prevFire);
      if (wantFire && !this.finished) this.tryShoot(id, player);
      player.prevFire = player.input.fire;
      // Two substeps to match the client's 120 Hz integration exactly.
      stepPlayer(player.state, player.input, dt / 2, this.boxes);
      stepPlayer(player.state, player.input, dt / 2, this.boxes);
    }
  }

  snapshotFor(memberId, room) {
    const me = this.players.get(memberId);
    return {
      type: 'snapshot',
      tick: this.tickCount,
      ack: me ? me.lastSeq : -1,
      timeLeft: Math.max(0, Math.round(this.matchSeconds - this.time)),
      killLimit: this.killLimit,
      finished: this.finished,
      players: [...this.players.entries()].map(([id, p]) => {
        const member = room.members.get(id);
        return {
          id,
          name: member?.name ?? '',
          connected: member?.connected ?? false,
          x: round(p.state.x), y: round(p.state.y), z: round(p.state.z),
          vx: round(p.state.vx), vy: round(p.state.vy), vz: round(p.state.vz),
          yaw: round(p.state.yaw), pitch: round(p.state.pitch),
          ground: p.state.ground,
          weapon: p.weapon,
          ads: round(p.input.ads),
          sprint: p.input.sprint,
          hp: Math.max(0, Math.ceil(p.hp)),
          alive: p.alive,
          kills: p.kills,
          deaths: p.deaths,
          ammo: p.ammo[p.weapon],
          reloading: this.time < p.reloadUntil,
          respawnIn: p.alive ? 0 : Math.max(0, Math.round((p.respawnAt - this.time) * 10) / 10),
        };
      }),
    };
  }
}

function round(v) {
  return Math.round(v * 1000) / 1000;
}
