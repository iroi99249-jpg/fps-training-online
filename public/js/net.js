// Online communication boundary.
// PHASE 3: WebSocket transport + room protocol + auto-reconnect by token.
// The game code talks to this class and never touches the socket directly.
//
// Protocol (JSON over WebSocket):
//   client -> server: listRooms, createRoom{name,isPublic},
//                     joinRoom{code,name}, reconnect{token}, leaveRoom,
//                     kick{targetId}, closeRoom, input{...}, ping
//   server -> client: roomList, joined{you,room}, roomState, notice,
//                     kicked, roomClosed, left, error{code,message}, pong

const TOKEN_KEY = 'fps-training-token';

export class NetClient {
  constructor() {
    this.state = 'offline'; // offline | connecting | online
    this.handlers = new Map();
    this.ws = null;
    this.you = null;
    this.room = null;
    this.manualClose = false;
    this.reconnectTimer = null;
    this.reconnectDelay = 1000;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
  }

  emit(type, data) {
    for (const fn of this.handlers.get(type) ?? []) fn(data);
  }

  get isOnline() {
    return this.state === 'online';
  }

  get inRoom() {
    return !!this.room;
  }

  storedToken() {
    try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
  }

  storeToken(token) {
    try {
      if (token) sessionStorage.setItem(TOKEN_KEY, token);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch { /* storage unavailable */ }
  }

  connect() {
    if (this.ws && (this.state === 'online' || this.state === 'connecting')) {
      return Promise.resolve();
    }
    this.manualClose = false;
    this.state = 'connecting';
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}`);
    this.ws = ws;
    return new Promise((resolve, reject) => {
      ws.addEventListener('open', () => {
        this.state = 'online';
        this.reconnectDelay = 1000;
        this.emit('open');
        resolve();
      });
      ws.addEventListener('message', (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch { return; }
        this.handle(msg);
      });
      ws.addEventListener('close', () => {
        const wasInRoom = this.inRoom;
        this.state = 'offline';
        this.ws = null;
        this.emit('close');
        if (!this.manualClose && wasInRoom && this.storedToken()) {
          this.scheduleReconnect();
        }
      });
      ws.addEventListener('error', () => {
        if (this.state === 'connecting') reject(new Error('接続できませんでした'));
      });
    });
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    this.emit('reconnecting', { delay: this.reconnectDelay });
    this.reconnectTimer = setTimeout(async () => {
      try {
        await this.connect();
        this.send({ type: 'reconnect', token: this.storedToken() });
      } catch {
        this.reconnectDelay = Math.min(10_000, this.reconnectDelay * 2);
        this.scheduleReconnect();
      }
    }, this.reconnectDelay);
  }

  handle(msg) {
    switch (msg.type) {
      case 'joined':
        this.you = msg.you;
        this.room = msg.room;
        this.storeToken(msg.you.token);
        break;
      case 'roomState':
        this.room = msg.room;
        break;
      case 'kicked':
      case 'roomClosed':
      case 'left':
        this.you = null;
        this.room = null;
        this.storeToken(null);
        break;
      case 'error':
        if (msg.code === 'bad_token' || msg.code === 'kicked') this.storeToken(null);
        break;
    }
    this.emit(msg.type, msg);
  }

  send(obj) {
    if (this.ws && this.state === 'online') this.ws.send(JSON.stringify(obj));
  }

  async ensureConnected() {
    if (!this.isOnline) await this.connect();
  }

  async listRooms() {
    await this.ensureConnected();
    this.send({ type: 'listRooms' });
  }

  async createRoom(name, isPublic, map = null) {
    await this.ensureConnected();
    this.send({ type: 'createRoom', name, isPublic, map });
  }

  async joinRoom(code, name) {
    await this.ensureConnected();
    this.send({ type: 'joinRoom', code, name });
  }

  async tryReconnect() {
    const token = this.storedToken();
    if (!token) return false;
    await this.ensureConnected();
    this.send({ type: 'reconnect', token });
    return true;
  }

  startGame() { this.send({ type: 'startGame' }); }
  leaveRoom() {
    if (this.isOnline && this.inRoom) {
      this.send({ type: 'leaveRoom' });
      // Guarantee the UI exits even if the server reply never arrives.
      const roomAtLeave = this.room;
      setTimeout(() => {
        if (this.room === roomAtLeave && this.inRoom) {
          this.you = null;
          this.room = null;
          this.storeToken(null);
          this.emit('left', { type: 'left' });
        }
      }, 1200);
    } else {
      // Socket down: leave locally so the UI never gets stuck in a room.
      this.you = null;
      this.room = null;
      this.storeToken(null);
      this.emit('left', { type: 'left' });
    }
  }
  kick(targetId) { this.send({ type: 'kick', targetId }); }
  closeRoom() { this.send({ type: 'closeRoom' }); }

  sendInput(input) {
    // PHASE 4 sends at a fixed rate; for now only forward while in a room.
    if (this.isOnline && this.inRoom) this.send({ type: 'input', ...input });
  }

  disconnect() {
    this.manualClose = true;
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.state = 'offline';
  }
}
