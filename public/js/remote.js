// Remote player avatars + snapshot interpolation (PHASE 4).
// Snapshots arrive at 20 Hz; rendering samples 100 ms in the past and
// lerps between the two surrounding snapshots for smooth movement.

const COLORS = [0x3d7bd9, 0xd94f3d, 0x3dd97b, 0xd9a83d, 0x8f3dd9, 0x3dd9d0, 0xd93da8, 0x9ad93d];
const INTERP_DELAY_MS = 100;

function box(w, h, d, color, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshLambertMaterial({ color }),
  );
  m.position.set(x, y, z);
  return m;
}

function nameSprite(name) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.font = 'bold 34px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0,0,0,.9)';
  ctx.shadowBlur = 6;
  ctx.fillStyle = '#fff';
  ctx.fillText(name.slice(0, 16), 128, 32);
  const tex = new THREE.CanvasTexture(canvas);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: true, transparent: true }));
  sprite.scale.set(1.4, 0.35, 1);
  sprite.position.y = 2.05;
  return sprite;
}

function buildAvatar(color, name) {
  const g = new THREE.Group();
  const body = box(0.55, 0.75, 0.32, color, 0, 1.05, 0);
  const head = box(0.36, 0.36, 0.36, 0xf2d16b, 0, 1.62, 0);
  const legL = box(0.2, 0.7, 0.24, 0x2a2d33, -0.15, 0.35, 0);
  const legR = box(0.2, 0.7, 0.24, 0x2a2d33, 0.15, 0.35, 0);
  // Pivot groups at hip/shoulder so limbs can swing.
  const hipL = new THREE.Group(); hipL.position.set(-0.15, 0.7, 0);
  legL.position.set(0, -0.35, 0); hipL.add(legL);
  const hipR = new THREE.Group(); hipR.position.set(0.15, 0.7, 0);
  legR.position.set(0, -0.35, 0); hipR.add(legR);
  const armL = box(0.16, 0.6, 0.2, color, -0.38, 1.1, 0);
  // Right arm + gun pitch with view direction.
  const aim = new THREE.Group();
  aim.position.set(0.2, 1.35, 0);
  const armR = box(0.16, 0.16, 0.55, color, 0, -0.05, -0.25);
  const gun = box(0.07, 0.1, 0.55, 0x2a2d33, 0, 0.02, -0.45);
  aim.add(armR, gun);
  const tag = nameSprite(name);
  g.add(body, head, hipL, hipR, armL, aim, tag);
  return { g, hipL, hipR, armL, aim, tag, walkPhase: 0 };
}

const lerp = (a, b, k) => a + (b - a) * k;
function lerpAngle(a, b, k) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * k;
}

export class RemotePlayers {
  constructor(scene) {
    this.scene = scene;
    this.avatars = new Map(); // id -> avatar
    this.buffer = []; // { t, players: Map id -> snapshot player }
    this.colorIdx = new Map();
    this.deadIds = new Set(); // hidden instantly on kill event, before snapshot
  }

  clear() {
    for (const av of this.avatars.values()) this.scene.remove(av.g);
    this.avatars.clear();
    this.buffer = [];
    this.deadIds.clear();
  }

  hideDead(id) {
    this.deadIds.add(id);
    const av = this.avatars.get(id);
    if (av) av.g.visible = false;
  }

  pushSnapshot(snapshot, selfId) {
    const players = new Map();
    for (const p of snapshot.players) {
      if (p.id !== selfId) players.set(p.id, p);
    }
    this.buffer.push({ t: performance.now(), players });
    while (this.buffer.length > 2 && this.buffer[1].t < performance.now() - INTERP_DELAY_MS - 200) {
      this.buffer.shift();
    }
    // Create/remove avatars to match.
    for (const [id, p] of players) {
      if (!this.avatars.has(id)) {
        if (!this.colorIdx.has(id)) this.colorIdx.set(id, this.colorIdx.size % COLORS.length);
        const av = buildAvatar(COLORS[this.colorIdx.get(id)], p.name);
        av.g.position.set(p.x, p.y, p.z);
        this.scene.add(av.g);
        this.avatars.set(id, av);
      }
    }
    for (const [id, p] of players) {
      if (p.alive) this.deadIds.delete(id);
    }
    for (const [id, av] of this.avatars) {
      if (!players.has(id)) {
        this.scene.remove(av.g);
        this.avatars.delete(id);
      }
    }
  }

  update(dt) {
    if (!this.buffer.length) return;
    const renderT = performance.now() - INTERP_DELAY_MS;
    let a = this.buffer[0];
    let b = this.buffer[this.buffer.length - 1];
    for (let i = 0; i < this.buffer.length - 1; i++) {
      if (this.buffer[i].t <= renderT && renderT <= this.buffer[i + 1].t) {
        a = this.buffer[i];
        b = this.buffer[i + 1];
        break;
      }
    }
    const span = b.t - a.t;
    const k = span > 0 ? Math.max(0, Math.min(1, (renderT - a.t) / span)) : 1;

    for (const [id, av] of this.avatars) {
      const pa = a.players.get(id);
      const pb = b.players.get(id) ?? pa;
      if (!pa || !pb) continue;
      const dist = Math.hypot(pb.x - pa.x, pb.z - pa.z);
      if (dist > 5) {
        av.g.position.set(pb.x, pb.y, pb.z); // teleport (spawn)
      } else {
        av.g.position.set(lerp(pa.x, pb.x, k), lerp(pa.y, pb.y, k), lerp(pa.z, pb.z, k));
      }
      av.g.rotation.y = lerpAngle(pa.yaw, pb.yaw, k);
      const squash = 1 - (pb.crouchAmt ?? 0) * 0.38;
      av.g.scale.set(1, squash, 1);
      av.aim.rotation.x = lerp(pa.pitch, pb.pitch, k);
      av.g.visible = pb.connected && pb.alive && !this.deadIds.has(id);
      // Walk swing from horizontal speed.
      const speed = Math.hypot(pb.vx, pb.vz);
      av.walkPhase += dt * speed * 1.8;
      const swing = Math.min(1, speed / 5) * 0.7 * (pb.ground ? 1 : 0.2);
      av.hipL.rotation.x = Math.sin(av.walkPhase) * swing;
      av.hipR.rotation.x = -Math.sin(av.walkPhase) * swing;
      av.armL.rotation.x = -Math.sin(av.walkPhase) * swing * 0.8;
    }
  }
}
