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

// ---- Custom maps (in-game editor) ----
// A custom map is { name, boxes: [boxDef...], spawns: [{x,z,yaw}...] }.
// Outer walls are always added automatically; custom boxes live inside.
export const WALL_DEFS = BOX_DEFS.slice(0, 4);
export const DEFAULT_MAP = {
  name: '射撃訓練場',
  size: { w: 40, d: 40 },
  boxes: BOX_DEFS.slice(4),
  spawns: SPAWN_POINTS.map((s) => ({ x: s.x, z: s.z, yaw: s.yaw })),
};

const clampN = (v, lo, hi, fb) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fb);

// Validate untrusted map data (from a client). Returns a clean map or null.
export function sanitizeMap(input) {
  if (!input || typeof input !== 'object') return null;
  if (!Array.isArray(input.boxes) || !Array.isArray(input.spawns)) return null;
  if (input.boxes.length > 200 || input.spawns.length < 2 || input.spawns.length > 8) return null;
  const name = String(input.name ?? '自作マップ').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 24) || '自作マップ';
  const sizeW = Math.round(clampN(input.size?.w, 20, 80, 40) / 2) * 2;
  const sizeD = Math.round(clampN(input.size?.d, 20, 80, 40) / 2) * 2;
  const boxes = [];
  for (const b of input.boxes) {
    if (!b || typeof b !== 'object') return null;
    const w = clampN(b.w, 0.5, sizeW, NaN), d = clampN(b.d, 0.5, sizeD, NaN), h = clampN(b.h, 0.25, 8, NaN);
    const x = clampN(b.x, -sizeW / 2 + 0.5, sizeW / 2 - 0.5, NaN), z = clampN(b.z, -sizeD / 2 + 0.5, sizeD / 2 - 0.5, NaN), y = clampN(b.y ?? 0, 0, 8, NaN);
    if ([w, d, h, x, z, y].some(Number.isNaN)) return null;
    const color = Number.isInteger(b.color) ? b.color & 0xffffff : 0x9c7b4f;
    boxes.push({ x, y, z, w, h, d, color });
  }
  const spawns = [];
  for (const sp of input.spawns) {
    if (!sp || typeof sp !== 'object') return null;
    const x = clampN(sp.x, -sizeW / 2 + 1, sizeW / 2 - 1, NaN), z = clampN(sp.z, -sizeD / 2 + 1, sizeD / 2 - 1, NaN);
    if (Number.isNaN(x) || Number.isNaN(z)) return null;
    // Spawn height = top of the highest box under the point (0 = floor).
    let y = 0;
    for (const b of boxes) {
      if (Math.abs(x - b.x) <= b.w / 2 && Math.abs(z - b.z) <= b.d / 2) y = Math.max(y, b.y + b.h);
    }
    spawns.push({ x, y, z, yaw: Number.isFinite(sp.yaw) ? sp.yaw : Math.atan2(x, z), pitch: 0 });
  }
  return { name, size: { w: sizeW, d: sizeD }, boxes, spawns };
}

export function mapSize(map) {
  return { w: map?.size?.w ?? 40, d: map?.size?.d ?? 40 };
}
export function wallDefs(map) {
  const { w, d } = mapSize(map);
  return [
    { x: 0, y: 0, z: -d / 2 - 0.5, w: w + 2, h: 4, d: 1, color: 0x8a8f98 },
    { x: 0, y: 0, z: d / 2 + 0.5, w: w + 2, h: 4, d: 1, color: 0x8a8f98 },
    { x: -w / 2 - 0.5, y: 0, z: 0, w: 1, h: 4, d, color: 0x8a8f98 },
    { x: w / 2 + 0.5, y: 0, z: 0, w: 1, h: 4, d, color: 0x8a8f98 },
  ];
}
export function mapBoxDefs(map) {
  return [...wallDefs(map), ...(map?.boxes ?? DEFAULT_MAP.boxes)];
}
export function mapBoxes(map) {
  return mapBoxDefs(map).map(boxAabb);
}
export function mapSpawns(map) {
  const spawns = map?.spawns?.length ? map.spawns : SPAWN_POINTS;
  return spawns.map((s) => ({ x: s.x, y: s.y ?? 0, z: s.z, yaw: s.yaw ?? Math.atan2(s.x, s.z), pitch: 0 }));
}
