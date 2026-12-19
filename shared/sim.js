// Pure simulation shared by client prediction / offline play and the
// authoritative server. No DOM, no Three.js, no globals: state goes in,
// state is mutated in place. Movement math is identical to v0.1.

import { PLAYER } from './config.js';
import { BOXES } from './map.js';

export function createPlayerState(start = {}) {
  return {
    x: start.x ?? 0, y: start.y ?? 0, z: start.z ?? 0,
    vx: 0, vy: 0, vz: 0,
    ground: true,
    yaw: start.yaw ?? 0, pitch: start.pitch ?? 0,
  };
}

function overlaps(p, b) {
  const R = PLAYER.radius, H = PLAYER.height;
  return p.x + R > b.minx && p.x - R < b.maxx &&
    p.z + R > b.minz && p.z - R < b.maxz &&
    p.y + H > b.miny && p.y < b.maxy;
}

// Axis-separated AABB movement, same order and step-up rule as v0.1.
export function movePlayer(p, dt, boxes = BOXES) {
  const R = PLAYER.radius, H = PLAYER.height;
  p.y += p.vy * dt;
  p.ground = false;
  for (const b of boxes) {
    if (overlaps(p, b)) {
      if (p.vy <= 0) { p.y = b.maxy; p.ground = true; }
      else p.y = b.miny - H;
      p.vy = 0;
    }
  }
  if (p.y <= 0) { p.y = 0; p.vy = 0; p.ground = true; }

  p.x += p.vx * dt;
  for (const b of boxes) {
    if (overlaps(p, b)) {
      if (p.ground && b.maxy - p.y <= PLAYER.stepHeight) p.y = b.maxy;
      else { p.x = p.vx > 0 ? b.minx - R - 1e-4 : b.maxx + R + 1e-4; p.vx = 0; }
    }
  }

  p.z += p.vz * dt;
  for (const b of boxes) {
    if (overlaps(p, b)) {
      if (p.ground && b.maxy - p.y <= PLAYER.stepHeight) p.y = b.maxy;
      else { p.z = p.vz > 0 ? b.minz - R - 1e-4 : b.maxz + R + 1e-4; p.vz = 0; }
    }
  }
}

// input: { f: -1..1, r: -1..1, sprint: bool, jump: bool, ads: 0..1 }
// yaw/pitch are read from the state (set by mouse locally, or by the
// validated input packet on the server).
export function stepPlayer(p, input, dt, boxes = BOXES) {
  const sy = Math.sin(p.yaw), cy = Math.cos(p.yaw);
  let wx = -sy * input.f + cy * input.r;
  let wz = -cy * input.f - sy * input.r;
  const l = Math.hypot(wx, wz);
  if (l > 0) { wx /= l; wz /= l; }
  const ads = input.ads ?? 0;
  const spd = (input.sprint && ads < 0.1 ? PLAYER.dashSpeed : PLAYER.walkSpeed) * (1 - ads * 0.4);
  const k = Math.min(1, dt * (p.ground ? 12 : 2.5));
  p.vx += (wx * spd - p.vx) * k;
  p.vz += (wz * spd - p.vz) * k;
  p.vy -= PLAYER.gravity * dt;
  if (input.jump && p.ground) { p.vy = PLAYER.jumpVelocity; p.ground = false; }
  movePlayer(p, dt, boxes);
}

// ---- Analytic ray tests for server-side hit detection (PHASE 5) ----
// origin/dir are {x,y,z}; dir must be normalized. Returns distance or null.

export function rayHitAabb(o, d, b) {
  let tmin = 0, tmax = Infinity;
  const axes = [
    [o.x, d.x, b.minx, b.maxx],
    [o.y, d.y, b.miny, b.maxy],
    [o.z, d.z, b.minz, b.maxz],
  ];
  for (const [oo, dd, mn, mx] of axes) {
    if (Math.abs(dd) < 1e-9) {
      if (oo < mn || oo > mx) return null;
    } else {
      let t1 = (mn - oo) / dd, t2 = (mx - oo) / dd;
      if (t1 > t2) [t1, t2] = [t2, t1];
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return null;
    }
  }
  return tmin;
}

export function rayHitSphere(o, d, c, r) {
  const ox = o.x - c.x, oy = o.y - c.y, oz = o.z - c.z;
  const b = ox * d.x + oy * d.y + oz * d.z;
  const cc = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - cc;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  return t >= 0 ? t : null;
}

// Vertical capsule: segment from (x, y0, z) to (x, y1, z), radius r.
export function rayHitCapsule(o, d, x, y0, y1, z, r) {
  // Closest approach between ray and segment, solved in the XZ-projected
  // sense plus end caps; sufficient for upright player hitboxes.
  let best = null;
  const consider = (t) => { if (t !== null && (best === null || t < best)) best = t; };
  consider(rayHitSphere(o, d, { x, y: y0, z }, r));
  consider(rayHitSphere(o, d, { x, y: y1, z }, r));
  // Infinite cylinder around the vertical axis through (x, z).
  const ox = o.x - x, oz = o.z - z;
  const a = d.x * d.x + d.z * d.z;
  if (a > 1e-9) {
    const b = 2 * (ox * d.x + oz * d.z);
    const c = ox * ox + oz * oz - r * r;
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const t = (-b - Math.sqrt(disc)) / (2 * a);
      if (t >= 0) {
        const y = o.y + d.y * t;
        if (y >= y0 && y <= y1) consider(t);
      }
    }
  }
  return best;
}
