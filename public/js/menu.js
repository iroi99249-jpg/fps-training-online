// Title menu + online lobby UI (PHASE 3).
// All user-provided strings are rendered with textContent.

const $ = (id) => document.getElementById(id);

export function initMenu({ net, onStartOffline }) {
  // Discord account: show login button or account stats.
  fetch('/api/me').then((r) => r.json()).then((data) => {
    if (!data.configured) return;
    if (!data.account) {
      const btn = $('btnDiscordLogin');
      btn.style.display = '';
      btn.addEventListener('click', () => { location.href = '/auth/login'; });
      return;
    }
    const a = data.account;
    if (data.owner) $('mapRow').style.display = '';
    const info = $('accountInfo');
    info.replaceChildren();
    const span = document.createElement('span');
    span.textContent = a.matches !== undefined
      ? `${a.name}（${a.matches}試合 / ${a.wins}勝 / ${a.kills}キル / ${a.deaths}デス）`
      : a.name;
    const logout = document.createElement('button');
    logout.textContent = 'ログアウト';
    logout.addEventListener('click', () => { location.href = '/auth/logout'; });
    info.append(span, logout);
    const nameInput = $('nameInput');
    nameInput.value = a.name;
    nameInput.disabled = true;
    if (a.settings) {
      addEventListener('account-settings-ready', () => {}, { once: true });
      window.dispatchEvent(new CustomEvent('account-settings', { detail: a.settings }));
    }
  }).catch(() => { /* guest mode */ });
  const status = $('onlineStatus');
  const notice = $('lobbyNotice');

  function setStatus(text) { status.textContent = text; }
  function setNotice(text) { notice.textContent = text; }

  function showLobby(show) {
    $('menuMain').style.display = show ? 'none' : ''; // '' keeps the CSS grid layout
    $('lobby').style.display = show ? 'block' : 'none';
  }

  function renderRoomList(rooms) {
    const list = $('roomList');
    list.replaceChildren();
    if (!rooms.length) {
      const p = document.createElement('p');
      p.textContent = '公開ルームはまだありません';
      p.style.opacity = '.7';
      list.append(p);
      return;
    }
    for (const r of rooms) {
      const row = document.createElement('div');
      row.className = 'roomRow';
      const label = document.createElement('span');
      label.textContent = `${r.code}（ホスト: ${r.hostName}） ${r.count}/${r.max}人 / ${r.mapName ?? '射撃訓練場'}`;
      const btn = document.createElement('button');
      btn.textContent = r.joinable ? '参加' : '満員';
      btn.disabled = !r.joinable;
      btn.addEventListener('click', () => join(r.code));
      row.append(label, btn);
      list.append(row);
    }
  }

  function renderLobby(room) {
    if (!room) return;
    $('lobbyCode').textContent = room.code;
    $('lobbyKind').textContent = (room.isPublic ? '公開ルーム' : '非公開ルーム（コードを知っている人だけ参加できます）') + ' / マップ: ' + (room.mapName ?? '射撃訓練場');
    const list = $('lobbyMembers');
    list.replaceChildren();
    const iAmHost = net.you && room.hostId === net.you.id;
    for (const m of room.members) {
      const row = document.createElement('div');
      row.className = 'roomRow';
      const label = document.createElement('span');
      label.textContent =
        `${m.isHost ? '👑 ' : ''}${m.name}` +
        `${net.you && m.id === net.you.id ? '（あなた）' : ''}` +
        `${m.connected ? '' : '（接続切れ・再接続待ち）'}`;
      row.append(label);
      if (iAmHost && net.you && m.id !== net.you.id) {
        const btn = document.createElement('button');
        btn.textContent = 'キック';
        btn.addEventListener('click', () => net.kick(m.id));
        row.append(btn);
      }
      list.append(row);
    }
    $('btnCloseRoom').style.display = iAmHost ? '' : 'none';
    const playing = room.phase === 'playing';
    $('btnStart').style.display = iAmHost && !playing ? '' : 'none';
    $('lobbyWait').style.display = playing ? 'none' : '';
    showLobby(true);
  }

  const name = () => $('nameInput').value.trim() || 'プレイヤー';

  async function guard(fn) {
    try {
      setStatus('接続中…');
      await fn();
      setStatus('');
    } catch (e) {
      setStatus('サーバーに接続できませんでした。オフライン訓練は遊べます。');
    }
  }

  function join(code) {
    guard(() => net.joinRoom(code, name()));
  }

  $('btnOffline').addEventListener('click', onStartOffline);
  $('btnRefreshRooms').addEventListener('click', () => guard(() => net.listRooms()));
  $('btnCreatePublic').addEventListener('click', () => guard(() => net.createRoom(name(), true, window.__selectedMap?.() ?? null)));
  $('btnCreatePrivate').addEventListener('click', () => guard(() => net.createRoom(name(), false, window.__selectedMap?.() ?? null)));
  $('btnJoinCode').addEventListener('click', () => {
    const code = $('codeInput').value.trim().toUpperCase();
    if (code) join(code);
  });
  $('btnStart').addEventListener('click', () => net.startGame());
  $('btnLeave').addEventListener('click', () => net.leaveRoom());
  $('btnCloseRoom').addEventListener('click', () => net.closeRoom());
  $('btnCopyCode').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('lobbyCode').textContent);
      setNotice('コードをコピーしました');
    } catch {
      setNotice('コピーできませんでした。コードを手で伝えてください');
    }
  });

  net.on('roomList', (msg) => renderRoomList(msg.rooms));
  net.on('joined', (msg) => {
    setStatus('');
    setNotice('');
    renderLobby(msg.room);
  });
  net.on('roomState', (msg) => renderLobby(msg.room));
  net.on('notice', (msg) => setNotice(msg.text));
  net.on('error', (msg) => {
    setStatus(msg.message);
    setNotice(msg.message);
  });
  net.on('kicked', (msg) => {
    showLobby(false);
    setStatus(msg.message);
    guard(() => net.listRooms());
  });
  net.on('roomClosed', (msg) => {
    showLobby(false);
    setStatus(msg.message);
    guard(() => net.listRooms());
  });
  net.on('left', () => {
    showLobby(false);
    guard(() => net.listRooms());
  });
  net.on('reconnecting', () => setNotice('接続が切れました。再接続しています…'));
  net.on('close', () => {
    if (!net.inRoom) setStatus('サーバーとの接続が切れました');
  });

  // Initial: reconnect to a previous room if possible, else list rooms.
  guard(async () => {
    const tried = await net.tryReconnect();
    if (!tried) await net.listRooms();
  });
}
