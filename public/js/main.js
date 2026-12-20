// FPS 射撃訓練場 — client entry point.
// PHASE 2: split from the single-file v0.1 without behavior changes.
//   shared/  : map, weapon table, movement + hit math (server will reuse)
//   world.js : arena / target / enemy meshes
//   viewmodel.js, audio.js : presentation
//   net.js   : online boundary (offline stub until PHASE 3)
// This file keeps input, offline game modes, HUD and the frame loop.

import { PLAYER, WEAPONS as W, HEADSHOT_MULTIPLIER } from '/shared/config.js';
import { OFFLINE_START } from '/shared/map.js';
import { createPlayerState, stepPlayer } from '/shared/sim.js';
import { buildWorld, buildEnemyMesh } from './world.js';
import { buildViewmodel } from './viewmodel.js';
import { KNIFE_GLB_BASE64 } from './knife-data.js';
import { createAudio } from './audio.js';
import { NetClient } from './net.js';
import { initMenu } from './menu.js';
import { initEditor, loadMaps, storeMaps } from './editor.js';
import { RemotePlayers } from './remote.js';

const $ = (id) => document.getElementById(id);
const net = new NetClient();
const audio = createAudio();

/* ---- renderer / scenes ---- */
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
document.body.prepend(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fc4e8);
scene.fog = new THREE.Fog(0x9fc4e8, 25, 75);
const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.05, 150);
camera.rotation.order = 'YXZ';
scene.add(camera);
scene.add(new THREE.HemisphereLight(0xffffff, 0x556677, 0.95));
const sun = new THREE.DirectionalLight(0xffffff, 0.6);
sun.position.set(10, 20, 5);
scene.add(sun);

const world = buildWorld(scene);
const { pickables, targets } = world;
let boxes = world.boxes;
const remotes = new RemotePlayers(scene);
const vm = buildViewmodel();
const { gun, gunScene, gunModels, magMs, pumpM, flash, lh } = vm;
const gunCam = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.01, 10);

// User-supplied knife viewmodel (GLB with Idle/Draw/Slash/Slash_B/Stab).
let knifeMixer = null;
const knifeActions = {};
let knifeRoot = null;
let slashFlip = false;
let pendingStab = false;
let stabFireUntil = 0;
// Knife hit timing: the attack lands when the blade reaches its deepest
// point (Slash hit frame 0.30s, Stab peak 0.34s), not on click.
let knifeAttackAt = 0;
let knifeAnimPlayed = false;
let knifeBusyUntil = 0; // no new knife attack until the motion ends
let inspectT = 0; // weapon inspect animation timer (Y key)
function playKnife(name, loop = false) {
  const action = knifeActions[name];
  if (!action) return;
  for (const [n, a2] of Object.entries(knifeActions)) if (n !== name) a2.fadeOut(0.05);
  action.reset();
  action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
  action.clampWhenFinished = !loop;
  action.fadeIn(0.05).play();
  if (!loop && knifeActions.Idle) {
    const onDone = (e) => {
      if (e.action === action) {
        knifeMixer.removeEventListener('finished', onDone);
        playKnife('Idle', true);
      }
    };
    knifeMixer.addEventListener('finished', onDone);
  }
}
const knifeBytes = Uint8Array.from(atob(KNIFE_GLB_BASE64), (c) => c.charCodeAt(0));
new THREE.GLTFLoader().parse(knifeBytes.buffer, '', (gltf) => {
  knifeRoot = gltf.scene;
  knifeRoot.visible = wi === 3;
  gunScene.add(knifeRoot);
  knifeMixer = new THREE.AnimationMixer(knifeRoot);
  for (const clip of gltf.animations) knifeActions[clip.name] = knifeMixer.clipAction(clip);
  playKnife('Idle', true);
  buildGun();
}, undefined, (err) => console.warn('knife.glb load failed', err));

addEventListener('resize', () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  gunCam.aspect = camera.aspect;
  gunCam.updateProjectionMatrix();
});

/* ---- state ---- */
const P = createPlayerState(OFFLINE_START);
const keys = {};
let mouse = false, locked = false, toastT = 0, fireReq = 0, mouseR = false;
let wi = 0; // set to mainWeapon after loadout load below
// VALORANT-style loadout: main + sub (chosen in settings) + fixed knife.
let mainWeapon = 0;
let subWeapon = 1;
try {
  const mw = parseInt(localStorage.getItem('mainWeapon'), 10);
  const sw2 = parseInt(localStorage.getItem('subWeapon'), 10);
  if (mw >= 0 && mw <= 2) mainWeapon = mw;
  if (sw2 >= 0 && sw2 <= 2) subWeapon = sw2;
} catch (e) { /* storage unavailable */ }
const loadout = () => [mainWeapon, subWeapon, 3];
wi = mainWeapon;
const am = W.map((w) => w.mag);
let ammo = W[0].mag, reload = 0, cd = 0, heat = 0, kick = 0, flashT = 0, hmT = 0;
let shots = 0, hits = 0, score = 0, simT = 0;
let swOut = 0, swTo = -1, swDraw = 0, swDrawMax = 0.3, bobT = 0, sprS = 0, adsT = 0;
const enemies = [];
let mode = 'range', wave = 0, hp = PLAYER.maxHp, over = false, waveWait = 0, hurtT = 0;
let fps = 60;
let inputSeq = 0;
let onlineCount = 0;
let reloadPressed = false;
let rttMs = 0;
let lastSnapshot = null;
let timeLeft = 0;
let onlineAlive = true;
let onlineReloading = false;
const tracers = [];
let tickAcc = 0;
const inputBuffer = []; // unacked inputs {seq, input} for replay reconciliation
let hasSpawned = false;
let wasAlive = true;
const renderPrev = { x: 0, y: 0, z: 15 }; // previous tick position for render interpolation
const smoothOffset = { x: 0, y: 0, z: 0 }; // residual correction, decayed into the camera

let sens = 1;
try {
  const v = parseFloat(localStorage.getItem('sens'));
  if (v >= 0.1 && v <= 5) sens = v;
} catch (e) { /* storage unavailable */ }

function toast(s) {
  const t = $('toast');
  t.textContent = s;
  t.style.opacity = 1;
  toastT = 1.2;
}
function setSens(v) {
  sens = Math.round(Math.max(0.1, Math.min(5, v)) * 10) / 10;
  $('pv').textContent = sens.toFixed(1);
  $('ps').value = sens;
  try { localStorage.setItem('sens', sens); } catch (e) { /* ignore */ }
  toast('感度 ' + sens.toFixed(1));
  queueSaveSettings();
}
$('ps').value = sens;
$('pv').textContent = sens.toFixed(1);
$('ps').addEventListener('input', (e) => setSens(parseFloat(e.target.value)));

// FOV + volume settings (persisted)
let baseFov = 75;
let volumePct = 100;
try {
  const f = parseFloat(localStorage.getItem('fov'));
  if (f >= 60 && f <= 110) baseFov = f;
  const v = parseFloat(localStorage.getItem('volume'));
  if (v >= 0 && v <= 100) volumePct = v;
} catch (e) { /* storage unavailable */ }
function applySettings() {
  $('fs').value = baseFov;
  $('fv').textContent = baseFov;
  $('vs').value = volumePct;
  $('vv').textContent = volumePct;
  audio.setVolume(volumePct / 100);
}
$('fs').addEventListener('input', (e) => {
  baseFov = parseInt(e.target.value, 10);
  try { localStorage.setItem('fov', baseFov); } catch (err) { /* ignore */ }
  applySettings();
  queueSaveSettings();
});
$('vs').addEventListener('input', (e) => {
  volumePct = parseInt(e.target.value, 10);
  try { localStorage.setItem('volume', volumePct); } catch (err) { /* ignore */ }
  applySettings();
  queueSaveSettings();
});
applySettings();

// Keybinds (persisted). Click a bind button, then press a key.
const BIND_ACTIONS = [
  ['forward', '前進'], ['back', '後退'], ['left', '左移動'], ['right', '右移動'],
  ['jump', 'ジャンプ'], ['crouch', 'しゃがみ／スライド'], ['sprint', 'ダッシュ'],
  ['reload', 'リロード'], ['weapon1', '武器1'], ['weapon2', '武器2'], ['weapon3', '武器3'],
  ['inspect', '武器を見る'],
];
const binds = {
  forward: 'KeyW', back: 'KeyS', left: 'KeyA', right: 'KeyD',
  jump: 'Space', crouch: 'ControlLeft', sprint: 'ShiftLeft',
  reload: 'KeyR', weapon1: 'Digit1', weapon2: 'Digit2', weapon3: 'Digit3', inspect: 'KeyY',
};
try {
  const saved = JSON.parse(localStorage.getItem('binds') ?? '{}');
  for (const [action] of BIND_ACTIONS) {
    if (typeof saved[action] === 'string') binds[action] = saved[action];
  }
} catch (e) { /* storage unavailable */ }
let capturingBind = null;
function keyLabel(code) {
  return code.replace(/^Key/, '').replace(/^Digit/, '').replace('ControlLeft', 'Ctrl')
    .replace('ShiftLeft', 'Shift').replace('Space', 'Space');
}
function renderBinds() {
  const list = $('bindList');
  list.replaceChildren();
  for (const [action, label] of BIND_ACTIONS) {
    const row = document.createElement('div');
    const btn = document.createElement('button');
    btn.textContent = capturingBind === action ? 'キーを押して…' : keyLabel(binds[action]);
    btn.style.cssText = 'min-width:90px;margin-left:10px;background:#2a2d33;color:#fff;border:1px solid #888;border-radius:6px;padding:2px 10px;cursor:pointer';
    btn.addEventListener('click', () => { capturingBind = action; renderBinds(); });
    const span = document.createElement('span');
    span.textContent = label;
    row.append(span, btn);
    list.append(row);
  }
}
renderBinds();

// Mouse wheel: tap-strafe (Apex style lurch) or weapon switch.
let wheelMode = 'strafe';
try {
  const saved = localStorage.getItem('wheelMode');
  if (saved === 'strafe' || saved === 'weapon') wheelMode = saved;
} catch (e) { /* storage unavailable */ }
$('wheelMode').value = wheelMode;
$('wheelMode').addEventListener('change', (e) => {
  wheelMode = e.target.value;
  try { localStorage.setItem('wheelMode', wheelMode); } catch (err) { /* ignore */ }
  queueSaveSettings();
});
let lurchT = 0; // tap-strafe forward input window

/* ---- input ---- */
addEventListener('keydown', (e) => {
  if (capturingBind) {
    e.preventDefault();
    if (e.code !== 'Escape') {
      binds[capturingBind] = e.code;
      try { localStorage.setItem('binds', JSON.stringify(binds)); } catch (err) { /* ignore */ }
      queueSaveSettings();
    }
    capturingBind = null;
    renderBinds();
    return;
  }
  keys[e.code] = true;
  if (e.code === 'Escape' && mode === 'online' && !locked) {
    try { renderer.domElement.requestPointerLock(); } catch (err) { /* ignore */ }
  }
  if (e.code === binds.reload) startReload();
  if (e.code === 'Tab') {
    e.preventDefault();
    if (mode === 'online' && lastSnapshot) {
      renderScoreboard($('scoreBody'), lastSnapshot.players);
      $('scoreOv').style.display = 'flex';
    }
  }
  if (e.code === 'KeyT') { shots = hits = score = 0; hud(); }
  if (e.code === binds.weapon1) sw(loadout()[0]);
  if (e.code === binds.weapon2) sw(loadout()[1]);
  if (e.code === binds.weapon3) sw(3);
  if (e.code === binds.inspect && locked && !over && inspectT <= 0 && reload <= 0) {
    if (wi === 3 && knifeActions.Inspect) { inspectT = 2.7; playKnife('Inspect'); }
    else inspectT = 1.8;
  }
  if (e.code === 'Comma') setSens(sens - 0.1);
  if (e.code === 'Period') setSens(sens + 0.1);
  if (e.code === 'KeyG' && locked && mode !== 'online') setMode(over || mode === 'range' ? 'wave' : 'range');
});
addEventListener('keyup', (e) => {
  keys[e.code] = false;
  if (e.code === 'Tab') $('scoreOv').style.display = 'none';
});
addEventListener('wheel', (e) => {
  if (!locked) return;
  if (wheelMode === 'strafe') {
    // Apex tap-strafe: each wheel tick pulses forward input, so
    // flicking the mouse while scrolling lurches you sideways.
    lurchT = 0.14;
  } else {
    { const lo = loadout(); const cur = Math.max(0, lo.indexOf(wi)); sw(lo[(cur + (e.deltaY > 0 ? 1 : 2)) % 3]); }
  }
});
addEventListener('mousedown', (e) => {
  if (locked && e.button === 2) {
    mouseR = true;
    if (wi === 3 && !over && performance.now() >= knifeBusyUntil) { pendingStab = true; knifeAnimPlayed = true; playKnife('Stab'); knifeAttackAt = performance.now() + 340; knifeBusyUntil = performance.now() + 580; }
  }
  if (locked && e.button === 0) {
    mouse = true;
    if (wi === 3 && !over) {
      if (performance.now() >= knifeBusyUntil) {
        pendingStab = false; knifeAnimPlayed = true;
        slashFlip = !slashFlip; playKnife(slashFlip ? 'Slash' : 'Slash_B');
        knifeAttackAt = performance.now() + 300;
        knifeBusyUntil = performance.now() + 600;
      }
    } else fireReq = 0.15;
  }
});
addEventListener('mouseup', (e) => {
  if (e.button === 0) mouse = false;
  if (e.button === 2) mouseR = false;
});
addEventListener('contextmenu', (e) => e.preventDefault());
addEventListener('mousemove', (e) => {
  if (!locked) return;
  if (Math.abs(e.movementX) > 400 || Math.abs(e.movementY) > 400) return;
  P.yaw -= e.movementX * 0.0022 * sens * (camera.fov / 75);
  P.pitch = Math.max(-1.5, Math.min(1.5, P.pitch - e.movementY * 0.0022 * sens * (camera.fov / 75)));
});

// Account settings sync (Discord login): load on login, save on change.
let saveSettingsTimer = null;
function queueSaveSettings() {
  clearTimeout(saveSettingsTimer);
  saveSettingsTimer = setTimeout(() => {
    fetch('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sens, baseFov, volumePct, binds, wheelMode, mainWeapon, subWeapon, maps: loadMaps() }),
    }).catch(() => { /* guest mode */ });
  }, 800);
}
addEventListener('account-settings', (e) => {
  const s = e.detail ?? {};
  if (typeof s.sens === 'number') setSens(s.sens);
  if (typeof s.baseFov === 'number') baseFov = Math.max(60, Math.min(110, s.baseFov));
  if (typeof s.volumePct === 'number') volumePct = Math.max(0, Math.min(100, s.volumePct));
  if (Number.isInteger(s.mainWeapon) && s.mainWeapon >= 0 && s.mainWeapon <= 2) mainWeapon = s.mainWeapon;
  if (Number.isInteger(s.subWeapon) && s.subWeapon >= 0 && s.subWeapon <= 2) subWeapon = s.subWeapon;
  syncLoadoutUI();
  if (s.binds) {
    for (const [action] of BIND_ACTIONS) {
      if (typeof s.binds[action] === 'string') binds[action] = s.binds[action];
    }
    renderBinds();
  }
  if (Array.isArray(s.maps) && s.maps.length) {
    localStorage.setItem('fpsMaps', JSON.stringify(s.maps.slice(0, 20)));
    window.__refreshMaps?.();
  }
  if (s.wheelMode === 'strafe' || s.wheelMode === 'weapon') {
    wheelMode = s.wheelMode;
    $('wheelMode').value = wheelMode;
  }
  applySettings();
});

const ov = $('ov');
initMenu({
  net,
  onStartOffline: () => {
    audio.init();
    try { renderer.domElement.requestPointerLock(); }
    catch (e) { $('err').textContent = 'マウスのロックに失敗しました。'; }
  },
});
$('help2').textContent = $('help').textContent;
const openSettings = () => { $('settingsOv').style.display = 'flex'; };
function syncLoadoutUI() {
  $('mainWeapon').value = String(mainWeapon);
  $('subWeapon').value = String(subWeapon);
  $('weaponSlots').innerHTML = ''; // rebuilt by hud() on the next frame
}
$('mainWeapon').addEventListener('change', (e) => {
  mainWeapon = parseInt(e.target.value, 10);
  if (mainWeapon === subWeapon) subWeapon = [0, 1, 2].find((i) => i !== mainWeapon);
  try { localStorage.setItem('mainWeapon', mainWeapon); localStorage.setItem('subWeapon', subWeapon); } catch (err) { /* ignore */ }
  syncLoadoutUI(); queueSaveSettings();
});
$('subWeapon').addEventListener('change', (e) => {
  subWeapon = parseInt(e.target.value, 10);
  if (subWeapon === mainWeapon) mainWeapon = [0, 1, 2].find((i) => i !== subWeapon);
  try { localStorage.setItem('mainWeapon', mainWeapon); localStorage.setItem('subWeapon', subWeapon); } catch (err) { /* ignore */ }
  syncLoadoutUI(); queueSaveSettings();
});
syncLoadoutUI();
$('btnSettings').addEventListener('click', openSettings);
$('btnSettingsPause').addEventListener('click', openSettings);
$('btnSettingsClose').addEventListener('click', () => { $('settingsOv').style.display = 'none'; });
initEditor();
addEventListener('maps-changed', queueSaveSettings);
document.addEventListener('pointerlockchange', () => {
  locked = document.pointerLockElement === renderer.domElement;
  ov.style.display = locked || mode === 'online' ? 'none' : 'flex';
  $('pauseOv').style.display = mode === 'online' && !locked ? 'flex' : 'none';
  if (!locked) {
    mouse = false; mouseR = false;
    for (const k of Object.keys(keys)) keys[k] = false;
  }
});
$('btnResume').addEventListener('click', () => {
  audio.init();
  try { renderer.domElement.requestPointerLock(); } catch (e) { /* ignore */ }
});
$('btnLeaveGame').addEventListener('click', (e) => {
  e.stopPropagation();
  document.exitPointerLock?.();
  net.leaveRoom();
});
document.addEventListener('pointerlockerror', () => {
  $('err').textContent = 'マウスのロックに失敗しました。別タブで開くか、ブラウザを変えて試してください。';
});

function currentInput() {
  return {
    seq: inputSeq++,
    f: locked ? (lurchT > 0 ? 1 : (keys[binds.forward] ? 1 : 0) - (keys[binds.back] ? 1 : 0)) : 0,
    r: locked ? (keys[binds.right] ? 1 : 0) - (keys[binds.left] ? 1 : 0) : 0,
    sprint: locked && !!keys[binds.sprint],
    jump: locked && !!keys[binds.jump],
    crouch: locked && !!(keys[binds.crouch] || keys.KeyC),
    lurch: locked && lurchT > 0,
    ads: adsT,
    yaw: P.yaw,
    pitch: P.pitch,
    fire: locked && ((wi !== 3 && mouse) || performance.now() < stabFireUntil),
    reload: reloadPressed,
    rttMs,
    weapon: wi,
  };
}

/* ---- shooting (offline; server takes over in PHASE 5) ---- */
const ray = new THREE.Raycaster();
ray.far = 120;
const decals = [];
const holeTexture = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, 'rgba(8,8,8,0.95)');
  grad.addColorStop(0.35, 'rgba(20,18,16,0.85)');
  grad.addColorStop(0.7, 'rgba(40,36,30,0.35)');
  grad.addColorStop(1, 'rgba(40,36,30,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  g.strokeStyle = 'rgba(15,13,11,0.55)';
  g.lineWidth = 1.4;
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2 + Math.random() * 0.5;
    const len = 14 + Math.random() * 14;
    g.beginPath();
    g.moveTo(32, 32);
    g.lineTo(32 + Math.cos(a) * len, 32 + Math.sin(a) * len);
    g.stroke();
  }
  return new THREE.CanvasTexture(c);
})();
const holeGeometry = new THREE.CircleGeometry(0.06, 14);
const holeMaterial = new THREE.MeshBasicMaterial({
  map: holeTexture, transparent: true, depthWrite: false,
  polygonOffset: true, polygonOffsetFactor: -2,
});
function addBulletHole(point, normal) {
  const m = new THREE.Mesh(holeGeometry, holeMaterial);
  const n = new THREE.Vector3(normal.x, normal.y, normal.z).normalize();
  m.position.set(point.x, point.y, point.z).addScaledVector(n, 0.012);
  m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
  m.rotateZ(Math.random() * Math.PI * 2);
  const scale = 0.8 + Math.random() * 0.7;
  m.scale.set(scale, scale, 1);
  m.renderOrder = 2;
  scene.add(m);
  decals.push(m);
  if (decals.length > 300) {
    const o = decals.shift();
    scene.remove(o);
  }
}

// Knife slash scar: elongated streak decal oriented along the swing.
const slashTexture = (() => {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 256, 0);
  grad.addColorStop(0, 'rgba(10,10,10,0)');
  grad.addColorStop(0.18, 'rgba(12,11,10,0.85)');
  grad.addColorStop(0.5, 'rgba(5,5,5,0.98)');
  grad.addColorStop(0.82, 'rgba(12,11,10,0.85)');
  grad.addColorStop(1, 'rgba(10,10,10,0)');
  g.fillStyle = grad;
  g.beginPath();
  g.moveTo(2, 32);
  g.quadraticCurveTo(128, 6, 254, 32);
  g.quadraticCurveTo(128, 58, 2, 32);
  g.fill();
  g.strokeStyle = 'rgba(230,235,240,0.35)';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(14, 27);
  g.quadraticCurveTo(128, 10, 242, 27);
  g.stroke();
  return new THREE.CanvasTexture(c);
})();
const slashGeometry = new THREE.PlaneGeometry(0.62, 0.15);
const slashMaterial = new THREE.MeshBasicMaterial({
  map: slashTexture, transparent: true, depthWrite: false,
  polygonOffset: true, polygonOffsetFactor: -2,
});
let slashMarkFlip = false;
function addSlashMark(point, normal, stab = false) {
  slashMarkFlip = !slashMarkFlip;
  const m = new THREE.Mesh(slashGeometry, slashMaterial);
  const n = new THREE.Vector3(normal.x, normal.y, normal.z).normalize();
  m.position.set(point.x, point.y, point.z).addScaledVector(n, 0.012);
  m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
  // Align the streak with the swing trajectory: diagonal, alternating
  // direction with Slash / Slash_B. A stab leaves a short vertical nick.
  m.rotateZ(stab ? Math.PI / 2 : (slashMarkFlip ? -0.65 : 0.65) + (Math.random() - 0.5) * 0.12);
  if (stab) m.scale.set(0.35, 0.7, 1);
  m.renderOrder = 2;
  scene.add(m);
  decals.push(m);
  if (decals.length > 300) {
    const o = decals.shift();
    scene.remove(o);
  }
}

function startReload() {
  if (mode === 'online') {
    reloadPressed = true;
    // Drive the reload animation locally; the server owns the timing.
    if (ammo < W[wi].mag && reload <= 0) reload = W[wi].rl;
    return;
  }
  const w = W[wi];
  if (reload > 0 || swOut > 0 || swDraw > 0 || ammo >= w.mag) return;
  reload = w.rl;
  hud();
}

// Fixed recoil patterns: mostly upward, with a deterministic sideways
// drift (positive = right) that repeats every cycle, so it can be learned
// and pulled against. Burst index resets after a short pause.
const RECOIL_YAW_PATTERN = [
  [0, 0.35, 0.55, 0.3, -0.15, -0.5, -0.55, -0.25, 0.1, 0.45, -0.35, -0.1], // rifle
  [0.4, -0.3, 0.25, -0.45, 0.35, -0.2], // pistol
  [0.3, -0.25, 0.35, -0.3], // shotgun
  [0], // knife
];
let recoilIndex = 0;
let recoilWeapon = -1;
let lastShotAt = 0;
function applyRecoil(weaponIdx) {
  const now = performance.now();
  if (weaponIdx !== recoilWeapon || now - lastShotAt > 450) recoilIndex = 0;
  recoilWeapon = weaponIdx;
  lastShotAt = now;
  const rec = W[weaponIdx].rec;
  const pattern = RECOIL_YAW_PATTERN[weaponIdx];
  P.pitch = Math.min(1.5, P.pitch + rec);
  P.yaw -= pattern[recoilIndex % pattern.length] * rec * 0.7;
  recoilIndex++;
}

function shoot() {
  if (reload > 0 || cd > 0 || swOut > 0 || swDraw > 0) return;
  if (ammo <= 0) { startReload(); return; }
  const pendingStabWas = pendingStab;
  if (wi === 3) {
    if (!knifeAnimPlayed && !pendingStab) { slashFlip = !slashFlip; playKnife(slashFlip ? 'Slash' : 'Slash_B'); }
    pendingStab = false; knifeAnimPlayed = false;
  }
  if (wi !== 3) ammo--; fireReq = 0; cd = W[wi].cd; shots += W[wi].pel; kick = W[wi].kick; flashT = wi === 3 ? 0 : 0.04;
  heat = Math.min(1, heat + 0.15);
  applyRecoil(wi);
  if (wi !== 3) audio.shot();
  const w = W[wi];
  const sp = w.spr + heat * 0.03 * (w.pel > 1 ? 0 : 1) + (Math.hypot(P.vx, P.vz) > 1 ? 0.02 : 0) + (P.ground ? 0 : 0.09);
  for (let pi = 0; pi < w.pel; pi++) {
    camera.updateMatrixWorld(true);
    ray.setFromCamera(
      { x: (Math.random() - 0.5) * sp * (1 - adsT * 0.6), y: (Math.random() - 0.5) * sp * (1 - adsT * 0.6) },
      camera,
    );
    const hit = ray.intersectObjects(pickables, false)
      .find((h) => !(h.object.userData.target && !h.object.userData.target.alive) && (wi !== 3 || h.distance <= 2.4));
    if (hit) {
      const t = hit.object.userData.target;
      const en = hit.object.userData.enemy;
      if (t) {
        const head = hit.object.userData.head;
        t.alive = false; t.down = 0; t.respawn = 2; hits++;
        score += head ? 100 : 50;
        $('hm').style.borderColor = head ? '#ff4040' : '#fff';
        hmT = 0.15;
      } else if (en) {
        hitEnemy(en, hit.object.userData.head, w.dmg);
      } else {
        const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
        if (wi === 3) addSlashMark(hit.point, n, pendingStabWas);
        else addBulletHole(hit.point, n);
      }
    }
  }
  if (ammo === 0) startReload();
  hud();
}

const knownAmmo = W.map((w) => w.mag);
const WEAPON_ICONS = [
  // Rifle silhouette
  '<svg viewBox="0 0 120 36"><path d="M4 14h14l4-3h34l3-4h10l2 4h34l9 2v4l-9 1H76l-2 8h-7l2-8H52l-3 10h-8l3-10H30l-4 6H18l3-6H4z"/></svg>',
  // Pistol silhouette
  '<svg viewBox="0 0 120 36"><path d="M38 10h44l10 3v5H58l-2 14H42l2-14H38z"/></svg>',
  // Shotgun silhouette
  '<svg viewBox="0 0 120 36"><path d="M4 13h16l5-2h26l4 3h42l17 2v5l-17 1H62l-3 6H46l3-6H30l-5 5H14l4-5H4z"/></svg>',
  // Knife silhouette
  '<svg viewBox="0 0 120 36"><path d="M18 26l34-8 44-10 6-2-4 7-40 14-34 6zM14 22l8 6-5 4-7-6z"/></svg>',
];
function hud() {
  const showHp = mode === 'online' || mode === 'wave';
  $('hpWrap').style.display = showHp ? 'flex' : 'none';
  if (showHp) {
    const v = Math.max(0, Math.min(100, Math.ceil(hp)));
    $('hpText').textContent = v;
    $('hpBar').style.width = v + '%';
    $('hpWrap').classList.toggle('low', v < 30);
  }
  const reloading = reload > 0 || (mode === 'online' && onlineReloading);
  $('ammo').className = (reloading ? 'rl ' : '') + (ammo <= Math.ceil(W[wi].mag * 0.25) ? 'low' : '');
  $('ammo').innerHTML = wi === 3 ? '<small>ナイフ</small><b>∞</b>' : '<small>' + W[wi].name + '</small><b>' + ammo + '</b><i>/ ' + W[wi].mag + '</i>';
  // Weapon slots (bottom right): selected weapon highlighted.
  // VALORANT-style weapon cards (bottom right): silhouette, name, ammo.
  const slots = $('weaponSlots');
  knownAmmo[wi] = ammo;
  const lo = loadout();
  if (!slots.children.length) {
    lo.forEach((weaponIdx, slot) => {
      const d = document.createElement('div');
      d.className = 'wslot';
      d.innerHTML =
        '<span class="wkey">' + (slot + 1) + '</span>' +
        '<span class="wicon">' + WEAPON_ICONS[weaponIdx] + '</span>' +
        '<span class="wmeta"><span class="wname">' + (slot === 0 ? 'メイン ' : slot === 1 ? 'サブ ' : '') + W[weaponIdx].name + '</span>' +
        '<span class="wammo"></span></span>';
      slots.append(d);
    });
  }
  lo.forEach((weaponIdx, slot) => {
    const d = slots.children[slot];
    if (!d) return;
    d.classList.toggle('selected', weaponIdx === wi);
    d.querySelector('.wammo').textContent = weaponIdx === 3 ? '∞' : knownAmmo[weaponIdx] + ' / ' + W[weaponIdx].mag;
  });
  const acc = shots ? Math.round((hits / shots) * 100) : 0;
  $('stats').innerHTML =
    (mode === 'online' ? 'オンライン ' + onlineCount + '人 / 残り ' + Math.floor(timeLeft / 60) + ':' + String(timeLeft % 60).padStart(2, '0') + '<br>' : '') +
    (mode === 'wave' ? 'ウェーブ ' + wave + ' / 残り ' + enemies.length + '<br>' : '') +
    'スコア ' + score + '<br>命中率 ' + acc + '% (' + hits + '/' + shots + ')<br>FPS ' + Math.round(fps);
}

function buildGun() {
  gunModels.forEach((m, i) => { m.visible = i === wi && i !== 3; });
  gun.visible = wi !== 3;
  lh.visible = wi !== 3;
  if (knifeRoot) knifeRoot.visible = wi === 3;
  flash.position.set(0, [0.03, 0.05, 0.04, 0][wi], [-0.66, -0.42, -0.78, -0.4][wi]);
  flash.scale.setScalar([1, 0.8, 1.7, 0][wi]);
}
function sw(i) {
  if (i === wi || i >= W.length || swOut > 0) return;
  swTo = i; swOut = 0.15; swDraw = 0; reload = 0;
  knifeAttackAt = 0; // switching cancels a pending knife hit
  inspectT = 0;
  toast(W[i].name);
  hud();
}
function swStep(dt) {
  if (swOut > 0) {
    swOut -= dt;
    if (swOut <= 0) {
      swOut = 0; am[wi] = ammo; wi = swTo; ammo = am[wi]; reload = 0;
      if (wi === 3) playKnife('Draw');
      buildGun(); swDraw = swDrawMax = W[wi].draw; hud();
    }
  } else if (swDraw > 0) {
    swDraw = Math.max(0, swDraw - dt);
    if (swDraw === 0 && ammo === 0) startReload();
  }
}

/* ---- wave defense (offline) ---- */
function blocked(x, z) {
  return boxes.some((b) => x > b.minx - 0.4 && x < b.maxx + 0.4 && z > b.minz - 0.4 && z < b.maxz + 0.4);
}
function spawnEnemy() {
  const { g, body: b, head: h } = buildEnemyMesh();
  let x, z, n = 0;
  do {
    x = (Math.random() * 2 - 1) * 18;
    z = (Math.random() * 2 - 1) * 18;
    n++;
  } while (n < 30 && (Math.hypot(x - P.x, z - P.z) < 14 || blocked(x, z)));
  g.position.set(x, 0, z);
  scene.add(g);
  const e = { g, hp: 100, spd: 2 + wave * 0.25, cd: 0, side: Math.random() < 0.5 ? 1 : -1 };
  b.userData = { enemy: e, head: false };
  h.userData = { enemy: e, head: true };
  pickables.push(b, h);
  enemies.push(e);
}
function rmEnemy(e) {
  scene.remove(e.g);
  e.g.children.forEach((c) => {
    const i = pickables.indexOf(c);
    if (i >= 0) pickables.splice(i, 1);
  });
  const k = enemies.indexOf(e);
  if (k >= 0) enemies.splice(k, 1);
}
function hitEnemy(e, head, dmg) {
  e.hp -= head ? dmg * HEADSHOT_MULTIPLIER : dmg;
  hits++;
  $('hm').style.borderColor = head ? '#ff4040' : '#fff';
  hmT = 0.15;
  if (e.hp <= 0) {
    score += head ? 150 : 100;
    rmEnemy(e);
  }
}
function setMode(m) {
  mode = m; over = false; hp = PLAYER.maxHp;
  W.forEach((w, i) => { am[i] = w.mag; });
  ammo = W[wi].mag; reload = 0; wave = 0; waveWait = 2; hurtT = 0;
  P.x = OFFLINE_START.x; P.y = OFFLINE_START.y; P.z = OFFLINE_START.z;
  P.vx = P.vy = P.vz = 0; P.yaw = 0; P.pitch = 0;
  enemies.slice().forEach(rmEnemy);
  targets.forEach((t) => {
    t.g.visible = m === 'range';
    t.alive = m === 'range';
    t.g.rotation.x = 0;
  });
  shots = hits = score = 0;
  hud();
}
function waveStep(dt) {
  if (over) return;
  for (const e of enemies) {
    const p = e.g.position;
    const dx = P.x - p.x, dz = P.z - p.z, d = Math.hypot(dx, dz), s = e.spd * dt;
    e.g.rotation.y = Math.atan2(dx, dz);
    e.cd = Math.max(0, e.cd - dt);
    if (d > 1.2) {
      let moved = false;
      if (!blocked(p.x + (dx / d) * s, p.z)) { p.x += (dx / d) * s; moved = true; }
      if (!blocked(p.x, p.z + (dz / d) * s)) { p.z += (dz / d) * s; moved = true; }
      if (!moved) {
        const sx = (-dz / d) * s * e.side, sz = (dx / d) * s * e.side;
        if (!blocked(p.x + sx, p.z + sz)) { p.x += sx; p.z += sz; }
        else e.side = -e.side;
      }
    } else if (e.cd === 0) {
      hp -= 10; e.cd = 0.8; hurtT = 0.3; hud();
    }
  }
  if (hp <= 0) {
    over = true; mouse = false;
    $('go').innerHTML = 'ゲームオーバー<br><small>到達ウェーブ ' + wave + ' / スコア ' + score + '<br>Gキーで再挑戦</small>';
    hud();
  }
  if (!enemies.length) {
    waveWait -= dt;
    if (waveWait <= 0) {
      wave++;
      toast('WAVE ' + wave);
      for (let i = 0; i < Math.min(25, 3 + wave * 2); i++) spawnEnemy();
      waveWait = 3;
      hud();
    }
  }
}

/* ---- simulation step ---- */
function step(dt) {
  simT += dt;
  const input = currentInput();
  if (!(mode === 'online' && !onlineAlive)) stepPlayer(P, input, dt, boxes);
  cd = Math.max(0, cd - dt);
  heat = Math.max(0, heat - dt * 1.5);
  if (reload > 0) {
    reload -= dt;
    if (reload <= 0) { reload = 0; ammo = W[wi].mag; hud(); }
  }
  swStep(dt);
  fireReq = Math.max(0, fireReq - dt);
  if (knifeAttackAt && performance.now() >= knifeAttackAt) {
    knifeAttackAt = 0;
    if (wi === 3) { fireReq = 0.15; stabFireUntil = performance.now() + 120; }
  }
  if (mode !== 'online' && (W[wi].auto ? mouse : fireReq > 0) && !over) shoot();
  if (mode === 'wave') waveStep(dt);
  for (const t of (mode === 'range' ? targets : [])) {
    if (t.alive) {
      if (t.mv) t.g.position.x = t.x0 + Math.sin(simT * t.mv.sp + t.ph) * t.mv.amp;
      t.g.rotation.x = 0;
    } else {
      t.down = Math.min(1, t.down + dt / 0.25);
      t.g.rotation.x = (-t.down * Math.PI) / 2;
      t.respawn -= dt;
      if (t.respawn <= 0) { t.alive = true; t.g.rotation.x = 0; }
    }
  }
}

/* ---- viewmodel animation helpers ---- */
function adsBlend() {
  if (adsT < 0.001) {
    gun.visible = wi !== 3;
    $('cross').style.opacity = 1;
    return;
  }
  const A = [[0, -0.1, -0.48], [0, -0.115, -0.5], [0, -0.085, -0.5], [0.05, -0.12, -0.55]][wi];
  const p = gun.position, r = gun.rotation;
  p.x += (A[0] - p.x) * adsT;
  p.y += (A[1] - p.y) * adsT;
  p.z += (A[2] - p.z) * adsT;
  r.x *= 1 - adsT * 0.6;
  r.y *= 1 - adsT;
  r.z *= 1 - adsT;
  // No scope overlay: ADS is peeking down the sights, gun stays visible.
  gun.visible = wi !== 3;
  $('cross').style.opacity = 1 - adsT * 0.5;
}
function lp(a, b, k) {
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}
function updHands(p) {
  const sup = [[0, -0.07, -0.37], [-0.035, -0.1, -0.03], [0, -0.085, pumpM.position.z], [0.15, -0.3, 0.1]][wi];
  let t = sup;
  if (reload > 0) {
    if (wi < 2) {
      const m = magMs[wi];
      const o = [0, 0.02][wi], z = [-0.06, -0.035][wi];
      const y0 = m.userData.y0 + o, hy = y0 - 0.075;
      const lo = [0, y0 - 0.375, z], far = [0.05, lo[1] - 0.12, z + 0.1];
      if (p < 0.15) t = lp(sup, [0, hy, z], p / 0.15);
      else if (p < 0.3) t = [0, m.position.y + o - 0.075, z];
      else if (p < 0.4) t = lp(lo, far, (p - 0.3) / 0.1);
      else if (p < 0.5) t = lp(far, lo, (p - 0.4) / 0.1);
      else if (p < 0.55) t = lo;
      else if (p < 0.8) t = [0, m.position.y + o - 0.075, z];
      else if (p < 0.9) t = lp([0, hy, z], sup, (p - 0.8) / 0.1);
    } else if (p < 0.8) {
      t = lp([0.03, -0.28, 0.02], [0, -0.07, -0.02], Math.abs(Math.sin((p / 0.8) * Math.PI * 6)));
    }
  }
  lh.position.set(t[0], t[1], t[2]);
  const rb = $('rb');
  rb.style.display = reload > 0 ? 'block' : 'none';
  if (reload > 0) $('rbi').style.width = p * 100 + '%';
}

/* ---- online (PHASE 4: movement sync) ---- */
function enterOnline(msg) {
  mode = 'online';
  boxes = world.applyMap(msg?.room?.map ?? null);
  inputBuffer.length = 0;
  tickAcc = 0;
  hasSpawned = false;
  wasAlive = true;
  over = false;
  hp = PLAYER.maxHp;
  enemies.slice().forEach(rmEnemy);
  targets.forEach((t) => { t.g.visible = false; t.alive = false; });
  ov.style.display = 'none';
  $('pauseOv').style.display = locked ? 'none' : 'flex';
  toast('オンライン対戦開始');
  hud();
}
function exitOnline() {
  if (mode !== 'online') return;
  mode = 'range';
  boxes = world.applyMap(null);
  remotes.clear();
  targets.forEach((t) => { t.g.visible = true; t.alive = true; t.g.rotation.x = 0; });
  $('pauseOv').style.display = 'none';
  $('deathOv').style.display = 'none';
  $('scoreOv').style.display = 'none';
  ov.style.display = locked ? 'none' : 'flex';
  hud();
}
setInterval(() => {
  if (mode === 'online') net.send({ type: 'ping', t: performance.now() });
}, 2000);
net.on('pong', (msg) => {
  if (typeof msg.t === 'number') rttMs = Math.round(performance.now() - msg.t);
});
net.on('gameStart', enterOnline);
net.on('left', exitOnline);
net.on('kicked', exitOnline);
net.on('roomClosed', exitOnline);
net.on('snapshot', (snap) => {
  // Ignore snapshots already in flight after leaving the room;
  // otherwise they would pull the UI straight back into the match.
  if (!net.inRoom) return;
  if (mode !== 'online') enterOnline();
  onlineCount = snap.players.length;
  lastSnapshot = snap;
  timeLeft = snap.timeLeft ?? 0;
  remotes.pushSnapshot(snap, net.you?.id);
  // Reconcile local prediction against the authoritative position at ack.
  const me = snap.players.find((pl) => pl.id === net.you?.id);
  if (!me) return;
  hp = me.hp;
  ammo = me.ammo;
  onlineAlive = me.alive;
  if (me.reloading && !onlineReloading && reload <= 0) reload = W[wi].rl;
  onlineReloading = me.reloading;
  // Do not force the local weapon from snapshots: the client initiates
  // switches and the server follows; forcing here reverted switches
  // before the server had processed them.
  $('deathOv').style.display = me.alive ? 'none' : 'flex';
  if (!me.alive) $('deathInfo').textContent = 'リスポーンまで ' + me.respawnIn.toFixed(1) + ' 秒';
  hud();
  // Reconciliation by replay: rewind to the authoritative state, then
  // re-apply every input the server has not acked yet. This keeps the
  // predicted position continuous instead of snapping on each snapshot.
  const justRespawned = me.alive && !wasAlive;
  wasAlive = me.alive;
  if (!hasSpawned || justRespawned) {
    P.x = me.x; P.y = me.y; P.z = me.z;
    P.vx = me.vx; P.vy = me.vy; P.vz = me.vz;
    if (!hasSpawned) { P.yaw = me.yaw; P.pitch = me.pitch; wi = me.weapon; buildGun(); }
    renderPrev.x = P.x; renderPrev.y = P.y; renderPrev.z = P.z;
    inputBuffer.length = 0;
    hasSpawned = true;
  } else if (me.alive && snap.ack >= 0) {
    const localYaw = P.yaw, localPitch = P.pitch;
    const beforeX = P.x, beforeY = P.y, beforeZ = P.z;
    P.x = me.x; P.y = me.y; P.z = me.z;
    P.vx = me.vx; P.vy = me.vy; P.vz = me.vz;
    P.ground = me.ground;
    P.sliding = !!me.sliding;
    P.crouchAmt = me.crouchAmt ?? 0;
    P.slideCd = me.slideCd ?? 0;
    P.crouchPrev = !!me.crouchPrev;
    P.jumpPrev = !!me.jumpPrev;
    for (const entry of inputBuffer) {
      if (entry.seq <= snap.ack) continue;
      P.yaw = entry.input.yaw;
      stepPlayer(P, entry.input, 1 / 120, boxes);
      stepPlayer(P, entry.input, 1 / 120, boxes);
    }
    P.yaw = localYaw;
    P.pitch = localPitch;
    // Hide the residual correction by decaying it into the camera
    // instead of snapping the view on every snapshot.
    const ox = beforeX - P.x, oy = beforeY - P.y, oz = beforeZ - P.z;
    if (Math.hypot(ox, oy, oz) < 1.5) {
      smoothOffset.x = ox; smoothOffset.y = oy; smoothOffset.z = oz;
    } else {
      smoothOffset.x = smoothOffset.y = smoothOffset.z = 0;
    }
    while (inputBuffer.length && inputBuffer[0].seq <= snap.ack) inputBuffer.shift();
  }
});

function renderScoreboard(el, players) {
  const rows = [...players].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
  el.replaceChildren();
  const title = document.createElement('div');
  title.textContent = 'スコアボード（20キル先取）';
  title.style.cssText = 'font-weight:700;margin-bottom:8px;text-align:center';
  el.append(title);
  rows.forEach((pl, i) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:space-between;gap:18px;padding:3px 0' +
      (pl.id === net.you?.id ? ';color:#55d6f5;font-weight:700' : '');
    const left = document.createElement('span');
    left.textContent = `${i + 1}. ${pl.name}${pl.alive ? '' : '（復活待ち）'}`;
    const right = document.createElement('span');
    right.textContent = `${pl.kills}キル / ${pl.deaths}デス`;
    row.append(left, right);
    el.append(row);
  });
}

function addTracer(from, to) {
  const geo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(from.x, from.y, from.z),
    new THREE.Vector3(to.x, to.y, to.z),
  ]);
  const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0xffe9a8, transparent: true, opacity: 0.85 }));
  scene.add(line);
  tracers.push({ line, life: 0.06 });
}

function killLogLine(text, color = '#fff') {
  const log = $('killLog');
  const div = document.createElement('div');
  div.textContent = text;
  div.style.color = color;
  log.prepend(div);
  while (log.children.length > 5) log.lastChild.remove();
  setTimeout(() => div.remove(), 5000);
}

net.on('event', ({ event }) => {
  if (mode !== 'online' && event.type !== 'matchEnd') return;
  switch (event.type) {
    case 'shot': {
      const mine = event.shooterId === net.you?.id;
      if (!mine) remotes.flash(event.shooterId);
      for (const end of event.endpoints) {
        if (event.weapon !== 3) addTracer(event.origin, end);
        if (end.kind === 'wall' || end.kind === 'floor') {
          const n = { x: end.nx ?? 0, y: end.ny ?? 1, z: end.nz ?? 0 };
          if (event.weapon === 3) addSlashMark(end, n, mine && pendingStab);
          else addBulletHole(end, n);
        }
      }
      const dist = Math.hypot(event.origin.x - P.x, event.origin.z - P.z);
      if (event.weapon !== 3) audio.shot(mine ? 0.3 : Math.max(0.02, 0.3 - dist * 0.008));
      if (mine) {
        kick = W[event.weapon].kick;
        if (event.weapon === 3 && !knifeAnimPlayed && !pendingStab) { slashFlip = !slashFlip; playKnife(slashFlip ? 'Slash' : 'Slash_B'); }
        if (event.weapon === 3) { pendingStab = false; knifeAnimPlayed = false; }
        flashT = 0.04;
        applyRecoil(event.weapon);
      }
      break;
    }
    case 'hit':
      $('hm').style.borderColor = event.head ? '#ff4040' : '#fff';
      hmT = 0.15;
      break;
    case 'damageTaken':
      hurtT = 0.35;
      break;
    case 'kill': {
      remotes.hideDead(event.victimId);
      const wname = W[event.weapon]?.name ?? '';
      killLogLine(
        `${event.killerName} ▸ ${event.victimName}（${wname}・${{ head: '頭', torso: '胴体', leg: '足' }[event.zone] ?? '胴体'}）`,
        event.killerId === net.you?.id ? '#55d6f5' : event.victimId === net.you?.id ? '#ff8080' : '#fff',
      );
      break;
    }
    case 'matchEnd': {
      $('endTitle').textContent = event.winnerId === net.you?.id
        ? '🏆 勝利！'
        : `試合終了（勝者: ${event.winnerName || 'なし'}）`;
      renderScoreboard($('endBody'), event.scoreboard.map((r) => ({ ...r, alive: true })));
      $('endOv').style.display = 'flex';
      $('deathOv').style.display = 'none';
      if (document.pointerLockElement) document.exitPointerLock();
      exitOnline();
      $('endOv').style.display = 'flex';
      ov.style.display = 'none';
      break;
    }
  }
});
$('btnEndLobby').addEventListener('click', () => {
  $('endOv').style.display = 'none';
  ov.style.display = 'flex';
});

/* ---- frame loop ---- */
let last = performance.now(), hudT = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (dt > 0) fps += (1 / dt - fps) * 0.05;
  if (locked && mode !== 'online') {
    let rem = dt;
    while (rem > 1e-6) {
      const s = Math.min(rem, 1 / 120);
      step(s);
      rem -= s;
    }
  }
  if (mode === 'online') {
    // Fixed 60Hz ticks, identical to the server: one input packet per
    // tick, predicted locally, replayed on snapshot reconciliation.
    tickAcc = Math.min(tickAcc + dt, 0.25);
    while (tickAcc >= 1 / 60) {
      tickAcc -= 1 / 60;
      renderPrev.x = P.x; renderPrev.y = P.y; renderPrev.z = P.z;
      const input = currentInput();
      inputBuffer.push({ seq: input.seq, input });
      if (inputBuffer.length > 240) inputBuffer.shift();
      net.sendInput(input);
      reloadPressed = false;
      simT += 1 / 60;
      cd = Math.max(0, cd - 1 / 60);
      heat = Math.max(0, heat - 1.5 / 60);
      swStep(1 / 60);
      if (onlineAlive) {
        stepPlayer(P, input, 1 / 120, boxes);
        stepPlayer(P, input, 1 / 120, boxes);
      }
    }
    remotes.update(dt);
  }
  for (let i = tracers.length - 1; i >= 0; i--) {
    tracers[i].life -= dt;
    tracers[i].line.material.opacity = Math.max(0, tracers[i].life / 0.06) * 0.85;
    if (tracers[i].life <= 0) {
      scene.remove(tracers[i].line);
      tracers[i].line.geometry.dispose();
      tracers[i].line.material.dispose();
      tracers.splice(i, 1);
    }
  }
  if (mode === 'online' && reload > 0) reload = Math.max(0, reload - dt);
  lurchT = Math.max(0, lurchT - dt);
  toastT = Math.max(0, toastT - dt);
  if (toastT === 0) $('toast').style.opacity = 0;
  kick = Math.max(0, kick - dt * [0.5, 0.8, 0.6, 0.35][wi]);
  if (knifeMixer) knifeMixer.update(dt);

  const spdm = Math.hypot(P.vx, P.vz);
  $('cross').style.setProperty('--g', (5 + heat * 26 + Math.min(1, spdm / 5) * 8) * (1 - adsT * 0.6) + 'px');
  bobT += dt * spdm * 1.6;
  const bp = Math.min(1, spdm / 5) * (P.ground ? 1 : 0);
  const rpP = reload > 0 ? 1 - reload / W[wi].rl : 0;
  const rp = reload > 0 ? Math.min(1, rpP / 0.15, (1 - rpP) / 0.15) : 0;
  const dr = swOut > 0 ? (1 - swOut / 0.15) ** 2 : swDraw > 0 ? 1 - (1 - swDraw / swDrawMax) ** 2 : 0;
  let ry = 0, rz = 0;
  magMs.forEach((m) => { m.visible = true; m.position.y = m.userData.y0; });
  if (reload > 0) {
    if (wi < 2) {
      const m = magMs[wi], y0 = m.userData.y0;
      if (rpP < 0.3) m.position.y = y0 - (rpP / 0.3) * 0.3;
      else if (rpP < 0.55) m.visible = false;
      else if (rpP < 0.8) m.position.y = y0 - (1 - (rpP - 0.55) / 0.25) * 0.3;
      if (rpP > 0.8) rz = Math.sin(((rpP - 0.8) / 0.2) * Math.PI) * 0.05;
    } else if (rpP < 0.8) {
      ry = -Math.abs(Math.sin((rpP / 0.8) * Math.PI * 6)) * 0.025;
    }
  }
  const sprT = keys.ShiftLeft && spdm > 5 && P.ground && !mouse && cd <= 0 && reload <= 0 ? 1 : 0;
  sprS += (sprT - sprS) * Math.min(1, dt * (sprT ? 8 : 16));
  const idl = Math.sin((performance.now() / 1000) * [1.4, 1.8, 1.1, 1.6][wi]) * [0.003, 0.004, 0.005, 0.004][wi];
  updHands(rpP);
  const adsOn = mouseR && locked && reload <= 0 && swOut <= 0 && swDraw <= 0 && !over;
  adsT += ((adsOn ? 1 : 0) - adsT) * Math.min(1, dt * (adsOn ? 12 : 16));
  const tf = baseFov + ([55, 60, 65, 75][wi] - 75) * adsT;
  if (Math.abs(camera.fov - tf) > 0.01) {
    camera.fov = tf;
    camera.updateProjectionMatrix();
  }
  gun.position.set(
    0.2 + [0.08, 0.04, 0.1, 0.05][wi] * dr + Math.sin(bobT) * 0.006 * bp - rp * 0.03 - sprS * [0.04, 0, 0.05, 0.02][wi],
    -0.15 + rp * 0.03 - dr * [0.22, 0.18, 0.32, 0.15][wi] + ry + idl - sprS * 0.05 + Math.abs(Math.cos(bobT)) * 0.005 * bp,
    -0.65 + kick + rz,
  );
  gun.rotation.set(
    rp * [0.2, 0.3, 0.25, 0][wi] - dr * [0.6, 0.95, 0.45, 0.5][wi] + kick * [1.5, 4, 3, 6][wi] + sprS * [0.15, 0.3, -0.1, 0.1][wi],
    -sprS * [0.35, 0.2, 0.5, 0.3][wi] - kick * (wi === 3 ? 8 : 0),
    rp * [0.15, 0.25, 0.4, 0][wi] + dr * [0.25, 0.1, 0.35, 0.2][wi] + kick * (wi === 3 ? 5 : 0),
  );
  // Weapon inspect (Y): raise and turn the weapon to look it over.
  if (inspectT > 0) {
    if (mouse || reload > 0) inspectT = 0;
    else {
      inspectT = Math.max(0, inspectT - dt);
      const p = 1 - inspectT / 1.8;
      const env = Math.sin(Math.min(1, p) * Math.PI);
      const turn = Math.sin(p * Math.PI * 2) * 0.55;
      if (wi === 3 && knifeRoot) {
        // Knife inspect is the GLB's own Inspect clip; no procedural offset.
      } else {
        gun.position.x -= 0.1 * env;
        gun.position.y += 0.07 * env;
        gun.position.z += 0.08 * env;
        gun.rotation.x -= 0.35 * env;
        gun.rotation.y += turn * env;
        gun.rotation.z += 0.5 * env;
      }
      if (inspectT === 0 && knifeRoot) { knifeRoot.position.set(0, 0, 0); knifeRoot.rotation.set(0, 0, 0); }
    }
  }
  adsBlend();
  if (wi === 2) {
    pumpM.position.z = -0.3 + 0.09 * Math.sin(
      (reload > 0
        ? Math.min(1, Math.max(0, (rpP - 0.8) / 0.2))
        : Math.min(1, Math.max(0, 1 - cd / 0.8))) * Math.PI,
    );
  }
  flashT = Math.max(0, flashT - dt);
  flash.visible = flashT > 0;
  hmT = Math.max(0, hmT - dt);
  $('hm').style.opacity = hmT > 0 ? 1 : 0;
  hurtT = Math.max(0, hurtT - dt);
  $('hurt').style.opacity = hurtT * 3;
  $('go').style.display = over ? 'flex' : 'none';
  hudT -= dt;
  if (hudT <= 0) { hud(); hudT = 0.25; }
  if (mode === 'online') {
    const alpha = Math.max(0, Math.min(1, tickAcc / (1 / 60)));
    const decay = Math.exp(-dt * 14);
    smoothOffset.x *= decay; smoothOffset.y *= decay; smoothOffset.z *= decay;
    camera.position.set(
      renderPrev.x + (P.x - renderPrev.x) * alpha + smoothOffset.x,
      renderPrev.y + (P.y - renderPrev.y) * alpha + PLAYER.eye - (P.crouchAmt ?? 0) * 0.55 + smoothOffset.y,
      renderPrev.z + (P.z - renderPrev.z) * alpha + smoothOffset.z,
    );
  } else {
    camera.position.set(P.x, P.y + PLAYER.eye - (P.crouchAmt ?? 0) * 0.55, P.z);
  }
  camera.rotation.set(P.pitch, P.yaw, (P.sliding ? 0.06 : 0) * (P.crouchAmt ?? 0));
  renderer.autoClear = false;
  renderer.clear();
  renderer.render(scene, camera);
  renderer.clearDepth();
  renderer.render(gunScene, gunCam);
}

hud();
requestAnimationFrame(frame);
