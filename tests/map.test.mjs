import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeMap, mapBoxes, mapSpawns } from '../shared/map.js';
import { RoomGame } from '../server/game.js';
import { RoomManager } from '../server/rooms.js';

const CUSTOM = {
  name: 'テストマップ',
  boxes: [{ x: 0, y: 0, z: 0, w: 4, h: 3, d: 1, color: 0x55d6f5 }],
  spawns: [{ x: 0, z: 10 }, { x: 0, z: -10 }],
};

test('sanitizeMap accepts a valid map and rejects junk', () => {
  const m = sanitizeMap(CUSTOM);
  assert.equal(m.name, 'テストマップ');
  assert.equal(m.boxes.length, 1);
  assert.equal(sanitizeMap(null), null);
  assert.equal(sanitizeMap({ boxes: [], spawns: [{ x: 0, z: 0 }] }), null); // <2 spawns
  assert.equal(sanitizeMap({ boxes: 'x', spawns: CUSTOM.spawns }), null);
  assert.equal(sanitizeMap({ boxes: [{ x: 'a' }], spawns: CUSTOM.spawns }), null);
  const big = sanitizeMap({ boxes: Array(201).fill(CUSTOM.boxes[0]), spawns: CUSTOM.spawns });
  assert.equal(big, null);
});

test('spawn height sits on top of boxes below', () => {
  const m = sanitizeMap({
    name: 't',
    boxes: [{ x: 5, y: 0, z: 5, w: 4, h: 2, d: 4, color: 0 }],
    spawns: [{ x: 5, z: 5 }, { x: -5, z: -5 }],
  });
  assert.equal(m.spawns[0].y, 2);
  assert.equal(m.spawns[1].y, 0);
});

test('custom map: walls auto-added, spawns used, wall blocks movement and shots', () => {
  const map = sanitizeMap(CUSTOM);
  assert.equal(mapBoxes(map).length, 5); // 4 outer walls + 1 custom
  assert.equal(mapSpawns(map).length, 2);
  const game = new RoomGame({ map, rng: () => 0.5 });
  game.addPlayer('a');
  game.addPlayer('b');
  const a = game.players.get('a'), b = game.players.get('b');
  assert.equal(a.state.z, 10);
  assert.equal(b.state.z, -10);
  // A shoots toward B: the custom wall at z=0 must block.
  a.state.yaw = 0; a.state.pitch = 0;
  game.setInput('a', { seq: 1, yaw: 0, pitch: 0, weapon: 0, fire: true });
  for (let i = 0; i < 30; i++) game.tick(1 / 60);
  assert.equal(b.hp, 100);
  // A runs forward: wall stops them before z=0.
  game.setInput('a', { seq: 2, f: 1, sprint: true, yaw: 0, pitch: 0, weapon: 0, fire: false });
  for (let i = 0; i < 240; i++) game.tick(1 / 60);
  assert.ok(a.state.z > 0.5, `z=${a.state.z}`);
});

test('room carries the map and exposes it in state/list', () => {
  const rooms = new RoomManager();
  const map = sanitizeMap(CUSTOM);
  const { room } = rooms.createRoom({ name: 'host', isPublic: true, map });
  assert.equal(rooms.roomState(room).mapName, 'テストマップ');
  assert.equal(rooms.roomState(room).map.boxes.length, 1);
  assert.equal(rooms.listPublic()[0].mapName, 'テストマップ');
  const { room: plain } = rooms.createRoom({ name: 'h2', isPublic: true });
  assert.equal(rooms.roomState(plain).map, null);
  assert.equal(rooms.roomState(plain).mapName, '射撃訓練場');
});

test('variable map size: wide map walls and bounds', async () => {
  const { wallDefs, mapSize } = await import('../shared/map.js');
  const m = sanitizeMap({
    name: '横長', size: { w: 72, d: 24 }, boxes: [],
    spawns: [{ x: 30, z: 0 }, { x: -30, z: 0 }],
  });
  assert.deepEqual(mapSize(m), { w: 72, d: 24 });
  const walls = wallDefs(m);
  assert.equal(walls[2].x, -36.5);
  assert.equal(walls[0].z, -12.5);
  // Oversize clamps to 80, undersize to 20.
  const c = sanitizeMap({ name: 'c', size: { w: 999, d: 1 }, boxes: [], spawns: [{ x: 0, z: 0 }, { x: 1, z: 1 }] });
  assert.deepEqual(c.size, { w: 80, d: 20 });
});
