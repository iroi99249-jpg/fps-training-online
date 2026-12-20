// Builds the arena meshes from the shared map definition. Rendering only;
// collision boxes come from shared/map.js so client and server agree.

import { ARENA_RADIUS, TARGET_DEFS, mapBoxDefs, mapBoxes } from '/shared/map.js';

export function buildWorld(scene) {
  const pickables = [];

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(44, 44),
    new THREE.MeshLambertMaterial({ color: 0x6b7a6b }),
  );
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  pickables.push(floor);

  const grid = new THREE.GridHelper(40, 40, 0x333333, 0x58665a);
  grid.position.y = 0.01;
  scene.add(grid);

  const mapGroup = new THREE.Group();
  scene.add(mapGroup);
  const mapMeshes = [];
  function applyMap(map) {
    for (const m of mapMeshes) {
      mapGroup.remove(m);
      const i = pickables.indexOf(m);
      if (i >= 0) pickables.splice(i, 1);
      m.geometry.dispose(); m.material.dispose();
    }
    mapMeshes.length = 0;
    for (const def of mapBoxDefs(map)) {
      const m = new THREE.Mesh(
        new THREE.BoxGeometry(def.w, def.h, def.d),
        new THREE.MeshLambertMaterial({ color: def.color }),
      );
      m.position.set(def.x, def.y + def.h / 2, def.z);
      mapGroup.add(m);
      pickables.push(m);
      mapMeshes.push(m);
    }
    return mapBoxes(map);
  }
  const boxes = applyMap(null);

  const targets = TARGET_DEFS.map((def) => {
    const g = new THREE.Group();
    const b = new THREE.Mesh(
      new THREE.CylinderGeometry(0.35, 0.4, 1.2, 10),
      new THREE.MeshLambertMaterial({ color: 0xd94f3d }),
    );
    b.position.y = 0.6;
    const h = new THREE.Mesh(
      new THREE.SphereGeometry(0.22, 10, 8),
      new THREE.MeshLambertMaterial({ color: 0xf2d16b }),
    );
    h.position.y = 1.45;
    g.add(b, h);
    g.position.set(def.x, 0, def.z);
    scene.add(g);
    const t = {
      g, alive: true, down: 0, respawn: 0,
      mv: def.mv ?? null, x0: def.x, ph: Math.random() * 6.28,
    };
    b.userData = { target: t, head: false };
    h.userData = { target: t, head: true };
    pickables.push(b, h);
    return t;
  });

  return { pickables, boxes, targets, arenaRadius: ARENA_RADIUS, applyMap };
}

// Wave-mode enemy mesh (also the starting point for remote player avatars).
export function buildEnemyMesh() {
  const g = new THREE.Group();
  const b = new THREE.Mesh(
    new THREE.BoxGeometry(0.7, 1.2, 0.5),
    new THREE.MeshLambertMaterial({ color: 0x6a2f8f }),
  );
  b.position.y = 0.6;
  const h = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.4, 0.4),
    new THREE.MeshLambertMaterial({ color: 0xf2d16b }),
  );
  h.position.y = 1.45;
  g.add(b, h);
  return { g, body: b, head: h };
}
