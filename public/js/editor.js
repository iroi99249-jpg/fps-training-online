// In-game map editor: top-down grid, place boxes / spawns, save maps.
// Maps live in localStorage; when logged in they also sync via account
// settings (main.js listens for 'maps-changed').

import { DEFAULT_MAP, sanitizeMap } from '/shared/map.js';

const $ = (id) => document.getElementById(id);
const KEY = 'fpsMaps';
const COLORS = [0x9c7b4f, 0x7b6a4f, 0x6d7f9c, 0x8a8f98, 0x5f8f6a, 0xb05a4a, 0x55d6f5, 0xd9a83d];

export function loadMaps() {
  try {
    const arr = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(arr) ? arr.map(sanitizeMap).filter(Boolean) : [];
  } catch { return []; }
}
export function storeMaps(maps) {
  localStorage.setItem(KEY, JSON.stringify(maps.slice(0, 20)));
  window.dispatchEvent(new CustomEvent('maps-changed'));
}

export function initEditor() {
  const canvas = $('editorCanvas');
  const ctx = canvas.getContext('2d');
  const S = canvas.width / 40; // px per meter, world -20..20
  const toPx = (v) => (v + 20) * S;
  const toWorld = (px) => px / S - 20;

  let current = { name: '', boxes: [], spawns: [{ x: 0, z: 15 }, { x: 0, z: -15 }] };
  let tool = 'block';
  let color = COLORS[0];
  let drag = null; // {x0,z0,x1,z1}

  function refreshSelects() {
    const maps = loadMaps();
    const sel = $('mapSelect');
    const prev = sel.value;
    sel.replaceChildren();
    const def = document.createElement('option');
    def.value = '-1'; def.textContent = '射撃訓練場（デフォルト）';
    sel.append(def);
    maps.forEach((m, i) => {
      const o = document.createElement('option');
      o.value = String(i); o.textContent = m.name;
      sel.append(o);
    });
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
    const saved = $('edSaved');
    saved.replaceChildren();
    maps.forEach((m, i) => {
      const o = document.createElement('option');
      o.value = String(i); o.textContent = m.name;
      saved.append(o);
    });
  }
  window.__selectedMap = () => {
    const i = Number($('mapSelect').value);
    return i >= 0 ? loadMaps()[i] ?? null : null;
  };
  window.__refreshMaps = refreshSelects;

  function draw() {
    ctx.fillStyle = '#22301f';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = 'rgba(255,255,255,.12)';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 40; i += 2) {
      ctx.beginPath(); ctx.moveTo(i * S, 0); ctx.lineTo(i * S, canvas.height); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i * S); ctx.lineTo(canvas.width, i * S); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(255,255,255,.35)';
    ctx.strokeRect(S, S, canvas.width - 2 * S, canvas.height - 2 * S);
    for (const b of current.boxes) {
      ctx.fillStyle = '#' + b.color.toString(16).padStart(6, '0');
      ctx.fillRect(toPx(b.x - b.w / 2), toPx(b.z - b.d / 2), b.w * S, b.d * S);
      ctx.strokeStyle = 'rgba(0,0,0,.5)';
      ctx.strokeRect(toPx(b.x - b.w / 2), toPx(b.z - b.d / 2), b.w * S, b.d * S);
      ctx.fillStyle = '#fff';
      ctx.font = '11px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText(String(b.h), toPx(b.x), toPx(b.z) + 4);
    }
    current.spawns.forEach((sp, i) => {
      ctx.fillStyle = '#55d6f5';
      ctx.beginPath(); ctx.arc(toPx(sp.x), toPx(sp.z), 9, 0, 6.29); ctx.fill();
      ctx.fillStyle = '#06222e';
      ctx.font = 'bold 11px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText(String(i + 1), toPx(sp.x), toPx(sp.z) + 4);
    });
    if (drag && tool === 'block') {
      const x = Math.min(drag.x0, drag.x1), z = Math.min(drag.z0, drag.z1);
      const w = Math.abs(drag.x1 - drag.x0), d = Math.abs(drag.z1 - drag.z0);
      ctx.fillStyle = 'rgba(85,214,245,.35)';
      ctx.fillRect(toPx(x), toPx(z), w * S, d * S);
    }
    $('edStatus').textContent =
      `ブロック ${current.boxes.length}個 / スポーン ${current.spawns.length}個` +
      (current.spawns.length < 2 ? '（スポーンは2個以上必要）' : '');
  }

  function pos(e) {
    const r = canvas.getBoundingClientRect();
    const px = (e.clientX - r.left) * (canvas.width / r.width);
    const py = (e.clientY - r.top) * (canvas.height / r.height);
    return { x: Math.max(-19, Math.min(19, Math.round(toWorld(px)))), z: Math.max(-19, Math.min(19, Math.round(toWorld(py)))) };
  }
  const boxAt = (x, z) => [...current.boxes].reverse().find((b) =>
    Math.abs(x - b.x) <= b.w / 2 && Math.abs(z - b.z) <= b.d / 2);

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    const p = pos(e);
    if (tool === 'block') { drag = { x0: p.x, z0: p.z, x1: p.x, z1: p.z }; }
    else if (tool === 'spawn') {
      const i = current.spawns.findIndex((sp) => Math.hypot(sp.x - p.x, sp.z - p.z) < 1.5);
      if (i >= 0) current.spawns.splice(i, 1);
      else if (current.spawns.length < 8) current.spawns.push({ x: p.x, z: p.z });
      draw();
    } else if (tool === 'height') {
      const b = boxAt(p.x, p.z);
      if (b) b.h = Math.max(0.5, Math.min(6, b.h + (e.shiftKey ? -0.5 : 0.5)));
      draw();
    } else if (tool === 'erase') {
      drag = { x0: p.x, z0: p.z, x1: p.x, z1: p.z };
      const b = boxAt(p.x, p.z);
      if (b) current.boxes.splice(current.boxes.indexOf(b), 1);
      draw();
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const p = pos(e);
    drag.x1 = p.x; drag.z1 = p.z;
    if (tool === 'erase') {
      const b = boxAt(p.x, p.z);
      if (b) current.boxes.splice(current.boxes.indexOf(b), 1);
    }
    draw();
  });
  canvas.addEventListener('pointerup', () => {
    if (drag && tool === 'block') {
      const x0 = Math.min(drag.x0, drag.x1), x1 = Math.max(drag.x0, drag.x1);
      const z0 = Math.min(drag.z0, drag.z1), z1 = Math.max(drag.z0, drag.z1);
      current.boxes.push({
        x: (x0 + x1) / 2, y: 0, z: (z0 + z1) / 2,
        w: Math.max(1, x1 - x0), d: Math.max(1, z1 - z0),
        h: Number($('edHeight').value), color,
      });
    }
    drag = null;
    draw();
  });

  for (const btn of document.querySelectorAll('.edTool')) {
    btn.addEventListener('click', () => {
      tool = btn.dataset.tool;
      for (const b of document.querySelectorAll('.edTool')) {
        b.style.borderColor = b === btn ? '#55d6f5' : '';
        b.style.fontWeight = b === btn ? '700' : '';
      }
    });
  }
  document.querySelector('[data-tool="block"]').click();

  const colorsEl = $('edColors');
  for (const c of COLORS) {
    const b = document.createElement('button');
    b.style.cssText = `width:26px;height:26px;margin:2px;border-radius:6px;background:#${c.toString(16).padStart(6, '0')};border:2px solid ${c === color ? '#fff' : 'transparent'}`;
    b.addEventListener('click', () => {
      color = c;
      for (const el of colorsEl.children) el.style.borderColor = 'transparent';
      b.style.borderColor = '#fff';
    });
    colorsEl.append(b);
  }
  $('edHeight').addEventListener('input', () => { $('edHeightV').textContent = $('edHeight').value + 'm'; });

  $('edNew').addEventListener('click', () => {
    current = { name: '', boxes: [], spawns: [{ x: 0, z: 15 }, { x: 0, z: -15 }] };
    $('edName').value = '';
    draw();
  });
  $('edLoadDefault').addEventListener('click', () => {
    current = JSON.parse(JSON.stringify(DEFAULT_MAP));
    $('edName').value = current.name + 'のコピー';
    draw();
  });
  $('edSave').addEventListener('click', () => {
    const map = sanitizeMap({ ...current, name: $('edName').value.trim() || '自作マップ' });
    if (!map) { $('edStatus').textContent = '保存できません。スポーンを2〜8個置いてください。'; return; }
    const maps = loadMaps();
    const i = maps.findIndex((m) => m.name === map.name);
    if (i >= 0) maps[i] = map; else maps.push(map);
    storeMaps(maps);
    refreshSelects();
    $('mapSelect').value = String(maps.findIndex((m) => m.name === map.name));
    $('edStatus').textContent = `「${map.name}」を保存しました。ルーム作成でこのマップが使われます。`;
  });
  $('edLoad').addEventListener('click', () => {
    const m = loadMaps()[Number($('edSaved').value)];
    if (!m) return;
    current = JSON.parse(JSON.stringify(m));
    $('edName').value = m.name;
    draw();
  });
  $('edDelete').addEventListener('click', () => {
    const maps = loadMaps();
    const i = Number($('edSaved').value);
    if (!maps[i]) return;
    maps.splice(i, 1);
    storeMaps(maps);
    refreshSelects();
    draw();
  });

  $('btnEditor').addEventListener('click', () => { $('editorOv').style.display = 'flex'; draw(); });
  $('edClose').addEventListener('click', () => { $('editorOv').style.display = 'none'; });
  refreshSelects();
  draw();
}
