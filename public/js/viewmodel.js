// First-person weapon viewmodels (3 weapons, hands, muzzle flash),
// built exactly as in v0.1. Animation state lives in main.js.

const DK = 0x2a2d33, MD = 0x4a4f58, LT = 0x9aa3ad, WD = 0x5a3a22, AC = 0xc8a24a;

function bx(g, w, h, d, x, y, z, c, rx) {
  const m = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshLambertMaterial({ color: c }),
  );
  m.position.set(x, y, z);
  if (rx) m.rotation.x = rx;
  g.add(m);
  return m;
}

function mkHand(s) {
  const g = new THREE.Group();
  bx(g, 0.07, 0.075, 0.085, 0, 0, 0, 0xdba98a);
  bx(g, 0.02, 0.03, 0.055, -s * 0.045, 0.015, -0.01, 0xdba98a);
  bx(g, 0.078, 0.078, 0.035, 0, 0, 0.06, 0x2a3328);
  const sl = bx(g, 0.055, 0.055, 0.3, s * 0.04, -0.05, 0.2, 0x3b4a3a);
  sl.rotation.set(0.25, s * 0.15, 0);
  return g;
}

export function buildViewmodel() {
  const gun = new THREE.Group();
  const gunModels = [];
  const magMs = [];
  let pumpM = null;

  let g = new THREE.Group(); // ライフル
  bx(g, 0.07, 0.1, 0.38, 0, 0, -0.05, DK); bx(g, 0.06, 0.07, 0.26, 0, 0, -0.37, MD); bx(g, 0.025, 0.025, 0.16, 0, 0.012, -0.58, LT);
  { const m = bx(g, 0.05, 0.17, 0.07, 0, -0.12, -0.06, MD, 0.15); m.userData.y0 = -0.12; magMs[0] = m; }
  bx(g, 0.05, 0.12, 0.06, 0, -0.1, 0.12, DK, -0.3); bx(g, 0.055, 0.09, 0.12, 0, -0.02, 0.18, WD);
  bx(g, 0.03, 0.025, 0.2, 0, 0.07, -0.08, DK); bx(g, 0.012, 0.04, 0.012, 0, 0.07, -0.62, DK); bx(g, 0.075, 0.02, 0.04, 0, 0.02, -0.2, AC);
  gunModels.push(g);

  g = new THREE.Group(); // ピストル
  bx(g, 0.055, 0.06, 0.26, 0, 0.04, -0.1, MD); bx(g, 0.05, 0.04, 0.22, 0, 0, -0.08, DK); bx(g, 0.05, 0.14, 0.07, 0, -0.09, 0.04, DK, -0.25);
  bx(g, 0.012, 0.03, 0.07, 0, -0.035, -0.04, DK);
  { const m = bx(g, 0.044, 0.1, 0.06, 0, -0.125, 0.045, MD, -0.25); m.userData.y0 = -0.125; magMs[1] = m; }
  bx(g, 0.03, 0.03, 0.05, 0, 0.04, -0.25, LT);
  bx(g, 0.01, 0.02, 0.01, 0, 0.075, -0.2, DK); bx(g, 0.03, 0.015, 0.01, 0, 0.075, 0.02, DK); bx(g, 0.058, 0.012, 0.1, 0, 0.045, -0.1, AC);
  g.position.set(0, 0.02, -0.08);
  gunModels.push(g);

  g = new THREE.Group(); // ショットガン
  bx(g, 0.07, 0.1, 0.3, 0, 0, 0, DK); bx(g, 0.035, 0.035, 0.55, 0, 0.03, -0.4, LT); bx(g, 0.03, 0.03, 0.45, 0, -0.025, -0.33, MD);
  pumpM = bx(g, 0.065, 0.055, 0.17, 0, -0.035, -0.3, WD); bx(g, 0.06, 0.09, 0.14, 0, -0.03, 0.2, WD); bx(g, 0.05, 0.12, 0.06, 0, -0.09, 0.1, WD, -0.2);
  bx(g, 0.01, 0.02, 0.01, 0, 0.058, -0.66, DK); bx(g, 0.07, 0.012, 0.06, 0, 0.055, 0.02, AC);
  gunModels.push(g);

  g = new THREE.Group(); // ナイフ
  { const blade = bx(g, 0.008, 0.045, 0.3, 0, 0.01, -0.22, 0xd7e3ee); blade.rotation.x = 0.06; }
  bx(g, 0.006, 0.02, 0.08, 0, 0.035, -0.4, 0xeaf2f9);
  bx(g, 0.03, 0.012, 0.03, 0, 0, -0.06, AC);
  bx(g, 0.028, 0.04, 0.13, 0, -0.01, 0.02, DK);
  g.rotation.z = -0.25;
  gunModels.push(g);

  [[0, -0.1, 0.115], [0, -0.075, 0.045], [0, -0.085, 0.1], [0, -0.03, 0.03]].forEach((p, i) => {
    const h = mkHand(1);
    h.position.set(p[0], p[1], p[2]);
    gunModels[i].add(h);
  });

  const lh = mkHand(-1);
  gun.add(lh);
  gunModels.forEach((m, i) => { m.visible = i === 0; gun.add(m); });

  const flash = new THREE.Mesh(
    new THREE.SphereGeometry(0.07, 6, 6),
    new THREE.MeshBasicMaterial({ color: 0xffdd88 }),
  );
  flash.position.set(0, 0.03, -0.66);
  flash.visible = false;
  gun.add(flash);
  gun.position.set(0.22, -0.2, -0.5);
  gun.scale.setScalar(1.1);

  const gunScene = new THREE.Scene();
  gunScene.add(new THREE.HemisphereLight(0xffffff, 0x667788, 1.0));
  const gLight = new THREE.DirectionalLight(0xffffff, 0.8);
  gLight.position.set(-1, 2, 1);
  gunScene.add(gLight);
  gunScene.add(gun);

  return { gun, gunScene, gunModels, magMs, pumpM, flash, lh };
}
