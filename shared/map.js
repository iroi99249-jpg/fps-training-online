// Arena definition shared by client (rendering) and server (collision /
// hit tests). Box coordinates match v0.1 exactly: x,z = center, y = base.

export const ARENA_RADIUS = 20;

const A = ARENA_RADIUS;

export const BOX_DEFS = [
  // Outer walls
  { x: 0, y: 0, z: -A - 0.5, w: 2 * A + 2, h: 4, d: 1, color: 0x8a8f98 },
  { x: 0, y: 0, z: A + 0.5, w: 2 * A + 2, h: 4, d: 1, color: 0x8a8f98 },
  { x: -A - 0.5, y: 0, z: 0, w: 1, h: 4, d: 2 * A, color: 0x8a8f98 },
  { x: A + 0.5, y: 0, z: 0, w: 1, h: 4, d: 2 * A, color: 0x8a8f98 },
  // Cover and platforms
  { x: 0, y: 0, z: 8, w: 8, h: 1, d: 0.6, color: 0x9c7b4f },
  { x: -8, y: 0, z: 2, w: 1.6, h: 1.6, d: 1.6, color: 0x7b6a4f },
  { x: 8, y: 0, z: 3, w: 1.6, h: 1.1, d: 1.6, color: 0x7b6a4f },
  { x: -14, y: 0, z: -6, w: 1.5, h: 0.5, d: 1.5, color: 0x6d7f9c },
  { x: -14, y: 0, z: -8, w: 1.5, h: 1, d: 1.5, color: 0x6d7f9c },
  { x: -14, y: 0, z: -10, w: 3, h: 1.5, d: 3, color: 0x6d7f9c },
  { x: 14, y: 0, z: -4, w: 2, h: 2, d: 2, color: 0x7b6a4f },
];

export function boxAabb(def) {
  return {
    minx: def.x - def.w / 2, maxx: def.x + def.w / 2,
    miny: def.y, maxy: def.y + def.h,
    minz: def.z - def.d / 2, maxz: def.z + def.d / 2,
  };
}

export const BOXES = BOX_DEFS.map(boxAabb);

// Offline range targets (14). mv = sideways movement {amp, sp}.
export const TARGET_DEFS = [
  ...[-4, 0, 4].map((x) => ({ x, z: -6 })),
  ...[-6, -2, 2, 6].map((x) => ({ x, z: -12 })),
  ...[-12, -6, 6, 12].map((x) => ({ x, z: -17.5 })),
  { x: 0, z: -9, mv: { amp: 6, sp: 1.2 } },
  { x: 0, z: -14.5, mv: { amp: 9, sp: 1.8 } },
  { x: 0, z: -3, mv: { amp: 3, sp: 2.2 } },
];

// Offline start position (v0.1).
export const OFFLINE_START = { x: 0, y: 0, z: 15, yaw: 0, pitch: 0 };

// Candidate FFA spawn points for PHASE 5 (not used by offline play yet).
// Yaw faces the arena center: forward is (-sin yaw, -cos yaw).
export const SPAWN_POINTS = [
  { x: 0, z: 17 }, { x: 0, z: -17 }, { x: 17, z: 0 }, { x: -17, z: 0 },
  { x: 14, z: 14 }, { x: -14, z: 14 }, { x: 14, z: -14 }, { x: -14, z: -14 },
].map((p) => ({ ...p, y: 0, yaw: Math.atan2(p.x, p.z), pitch: 0 }));
