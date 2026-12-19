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
    sliding: false, slideT: 0, crouchAmt: 0, crouchPrev: false, slideCd: 0, jumpPrev: false, wallBounceUsed: false,
    wallNx: 0, wallNz: 0, wallT: 0,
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
      else {
        if (!p.ground) { p.wallNx = p.vx > 0 ? -1 : 1; p.wallNz = 0; p.wallT = 0.25; }
        p.x = p.vx > 0 ? b.minx - R - 1e-4 : b.maxx + R + 1e-4; p.vx = 0;
      }
    }
  }

  p.z += p.vz * dt;
  for (const b of boxes) {
    if (overlaps(p, b)) {
      if (p.ground && b.maxy - p.y <= PLAYER.stepHeight) p.y = b.maxy;
      else {
        if (!p.ground) { p.wallNz = p.vz > 0 ? -1 : 1; p.wallNx = 0; p.wallT = 0.25; }
        p.z = p.vz > 0 ? b.minz - R - 1e-4 : b.maxz + R + 1e-4; p.vz = 0;
      }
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
  const crouch = !!input.crouch;
  const speed = Math.hypot(p.vx, p.vz);
  p.wallT = Math.max(0, (p.wallT ?? 0) - dt);

  // Slide start: a fresh crouch press at sprint speed on the ground,
  // with a cooldown after each slide. Holding crouch through a slide
  // jump landing does not retrigger it, so slides cannot chain forever.
  p.slideCd = Math.max(0, (p.slideCd ?? 0) - dt);
  const crouchPressed = crouch && !p.crouchPrev;
  p.crouchPrev = crouch;
  if (p.ground && crouchPressed && !p.sliding && p.slideCd <= 0 && speed > 6 && ads < 0.1) {
    p.sliding = true;
    p.slideT = 0;
    const boost = Math.max(speed * 1.25, 10.5);
    p.vx = (p.vx / speed) * boost;
    p.vz = (p.vz / speed) * boost;
  }

  if (p.sliding) {
    p.slideT += dt;
    // Low friction, slight steering toward the wish direction.
    const cur = Math.hypot(p.vx, p.vz);
    if (cur > 0) {
      const decel = Math.max(0, cur - 3.2 * dt);
      let dirx = p.vx / cur;
      let dirz = p.vz / cur;
      if (l > 0) {
        // Steering only bends the slide direction; it must not add
        // speed (that made slides accelerate while holding forward).
        const bend = Math.min(1, dt * 2.2);
        dirx += (wx - dirx) * bend;
        dirz += (wz - dirz) * bend;
        const dl = Math.hypot(dirx, dirz) || 1;
        dirx /= dl;
        dirz /= dl;
      }
      p.vx = dirx * decel;
      p.vz = dirz * decel;
    }
    if (!p.ground || cur < 4.5 || (!crouch && p.slideT > 0.35) || p.slideT > 1.6) {
      p.sliding = false;
      p.slideCd = 0.9;
    }
  } else if (p.ground) {
    const spd = (crouch ? 2.6
      : input.sprint && ads < 0.1 ? PLAYER.dashSpeed : PLAYER.walkSpeed) * (1 - ads * 0.4);
    if (input.jump && speed > spd) {
      // Bunny hop: jumping the moment you land keeps your momentum.
      // Steering only bends direction, never adds speed.
      if (l > 0) {
        let dirx = p.vx / speed;
        let dirz = p.vz / speed;
        const bend = Math.min(1, dt * 3);
        dirx += (wx - dirx) * bend;
        dirz += (wz - dirz) * bend;
        const dl = Math.hypot(dirx, dirz) || 1;
        p.vx = (dirx / dl) * speed;
        p.vz = (dirz / dl) * speed;
      }
    } else {
      const k = Math.min(1, dt * 12);
      p.vx += (wx * spd - p.vx) * k;
      p.vz += (wz * spd - p.vz) * k;
    }
  } else if (l > 0 && !input.lurch && input.r === 0) {
    // Forward-only in the air: accelerate along your current direction
    // (or the wish direction from standstill), never bend the trajectory.
    const spd = PLAYER.dashSpeed;
    const cur = Math.hypot(p.vx, p.vz);
    if (cur < spd) {
      const dirx = cur > 1 ? p.vx / cur : wx;
      const dirz = cur > 1 ? p.vz / cur : wz;
      const add = Math.min(32 * dt, spd - cur);
      p.vx += dirx * add;
      p.vz += dirz * add;
    }
  } else if (l > 0 && (input.lurch || input.r !== 0)) {
    // Air strafe (Apex style): only strafing keys or a tap-strafe lurch
    // bend your trajectory. Holding forward and moving the mouse alone
    // keeps you flying straight by inertia. accelerate along the wish direction
    // up to sprint speed in that direction, so turning in the air works
    // and slide-jump momentum is preserved.
    const spd = PLAYER.dashSpeed;
    const speedBefore = Math.hypot(p.vx, p.vz);
    const proj = p.vx * wx + p.vz * wz;
    const add = Math.min(32 * dt, Math.max(0, spd - proj));
    p.vx += wx * add;
    p.vz += wz * add;
    // Above sprint speed, strafing may turn you but not accelerate you:
    // bunny hopping maintains speed, it does not build it without limit.
    const speedAfter = Math.hypot(p.vx, p.vz);
    const cap = Math.max(spd, speedBefore);
    if (speedAfter > cap) {
      p.vx = (p.vx / speedAfter) * cap;
      p.vz = (p.vz / speedAfter) * cap;
    }
  }

  // Crouch amount for camera / avatar height.
  const crouchTarget = crouch || p.sliding ? 1 : 0;
  p.crouchAmt += (crouchTarget - p.crouchAmt) * Math.min(1, dt * 14);

  if (p.ground) p.wallBounceUsed = false;
  // Stick to the ground instead of gravity-bouncing on box edges,
  // which made the view jitter when standing on a corner.
  if (p.ground && !input.jump) p.vy = Math.min(p.vy, 0);
  else p.vy -= PLAYER.gravity * dt;
  if (input.jump && p.ground) {
    // Slide jump and normal jump both keep horizontal momentum.
    p.vy = PLAYER.jumpVelocity;
    p.ground = false;
    if (p.sliding) p.slideCd = 0.9;
    p.sliding = false;
  } else if (input.jump && !p.jumpPrev && !p.ground && p.wallT > 0 && !p.wallBounceUsed) {
    // Wall bounce: a fresh jump press against a wall bounces off it.
    // (Holding jump for bunny hops must not trigger this.)
    const tangentX = p.vx * Math.abs(p.wallNz);
    const tangentZ = p.vz * Math.abs(p.wallNx);
    p.vy = PLAYER.jumpVelocity * 0.95;
    p.vx = p.wallNx * 7.5 + tangentX * 0.4;
    p.vz = p.wallNz * 7.5 + tangentZ * 0.4;
    p.wallT = 0;
    p.wallBounceUsed = true; // once per airborne period: no wall climbing
  }
  p.jumpPrev = !!input.jump;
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
