// Discord account login + persistent stats/settings.
// Configured by env: DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET,
// TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, SESSION_SECRET (optional).
// Without env the game still works as guest; accounts are disabled.
// Secrets are never logged or sent to clients.

import crypto from 'node:crypto';

const SESSION_COOKIE = 'fps_session';
const STATE_COOKIE = 'fps_oauth_state';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function accountConfig(env = process.env) {
  const clientId = (env.DISCORD_CLIENT_ID || '').trim();
  const clientSecret = (env.DISCORD_CLIENT_SECRET || '').trim();
  const tursoUrl = (env.TURSO_DATABASE_URL || '').trim()
    .replace(/^libsql:\/\//, 'https://').replace(/\/+$/, '');
  const tursoToken = (env.TURSO_AUTH_TOKEN || '').trim();
  const sessionSecret = env.SESSION_SECRET
    || (clientSecret ? crypto.createHash('sha256').update('fps-session:' + clientSecret).digest('hex') : '');
  return {
    clientId, clientSecret, tursoUrl, tursoToken, sessionSecret,
    // Only this Discord user may create custom maps (env can override).
    ownerId: (env.OWNER_DISCORD_ID || '1113729501692698644').trim(),
    configured: !!(clientId && clientSecret && tursoUrl && tursoToken),
  };
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function signSession(payload, secret) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifySession(token, secret) {
  if (!token || !secret) return null;
  const [body, sig] = String(token).split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.id || !payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); } catch { /* ignore */ }
  }
  return out;
}

function cookieHeader(name, value, maxAgeSec, secure) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function requestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
    || (req.socket?.encrypted ? 'https' : 'http');
  return { origin: `${proto}://${req.headers.host || 'localhost'}`, secure: proto === 'https' };
}

// ---- storage: Turso (libSQL HTTP) or in-memory fallback ----
export class AccountStore {
  constructor(config, fetchFn = fetch) {
    this.config = config;
    this.fetch = fetchFn;
    this.memory = new Map();
    this.ready = null;
  }

  async sql(statements) {
    const res = await this.fetch(`${this.config.tursoUrl}/v2/pipeline`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.tursoToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        requests: [
          ...statements.map((stmt) => ({ type: 'execute', stmt })),
          { type: 'close' },
        ],
      }),
    });
    if (!res.ok) throw new Error(`turso ${res.status}`);
    const data = await res.json();
    return data.results.map((r) => {
      if (r.type === 'error') throw new Error(r.error?.message || 'turso error');
      return r.response?.result;
    });
  }

  ensureTable() {
    if (!this.config.configured) return Promise.resolve();
    this.ready ??= this.sql([{
      sql: `CREATE TABLE IF NOT EXISTS fps_accounts (
        discord_id TEXT PRIMARY KEY, name TEXT NOT NULL,
        kills INTEGER NOT NULL DEFAULT 0, deaths INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0, matches INTEGER NOT NULL DEFAULT 0,
        settings TEXT, updated_at INTEGER NOT NULL DEFAULT 0)`,
    }]).then(() => undefined);
    return this.ready;
  }

  async getAccount(id, name) {
    if (!this.config.configured) {
      const existing = this.memory.get(id);
      if (existing) return existing;
      const created = { id, name, kills: 0, deaths: 0, wins: 0, matches: 0, settings: null };
      this.memory.set(id, created);
      return created;
    }
    await this.ensureTable();
    await this.sql([{
      sql: `INSERT INTO fps_accounts (discord_id, name, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
      args: [{ type: 'text', value: id }, { type: 'text', value: name }, { type: 'integer', value: String(Date.now()) }],
    }]);
    const [result] = await this.sql([{
      sql: 'SELECT discord_id, name, kills, deaths, wins, matches, settings FROM fps_accounts WHERE discord_id = ?',
      args: [{ type: 'text', value: id }],
    }]);
    const row = result.rows[0];
    const val = (i) => row[i]?.value;
    return {
      id: val(0), name: val(1),
      kills: Number(val(2)), deaths: Number(val(3)),
      wins: Number(val(4)), matches: Number(val(5)),
      settings: val(6) ? JSON.parse(val(6)) : null,
    };
  }

  async recordMatch(results) {
    // results: [{ id, name, kills, deaths, won }]
    for (const r of results) {
      if (!this.config.configured) {
        const acc = await this.getAccount(r.id, r.name);
        acc.kills += r.kills;
        acc.deaths += r.deaths;
        acc.matches += 1;
        if (r.won) acc.wins += 1;
        continue;
      }
      await this.ensureTable();
      await this.sql([{
        sql: `INSERT INTO fps_accounts (discord_id, name, kills, deaths, wins, matches, updated_at)
              VALUES (?, ?, ?, ?, ?, 1, ?)
              ON CONFLICT(discord_id) DO UPDATE SET
                name = excluded.name,
                kills = kills + excluded.kills,
                deaths = deaths + excluded.deaths,
                wins = wins + excluded.wins,
                matches = matches + 1,
                updated_at = excluded.updated_at`,
        args: [
          { type: 'text', value: r.id }, { type: 'text', value: r.name },
          { type: 'integer', value: String(r.kills) },
          { type: 'integer', value: String(r.deaths) },
          { type: 'integer', value: r.won ? '1' : '0' },
          { type: 'integer', value: String(Date.now()) },
        ],
      }]);
    }
  }

  async saveSettings(id, settings) {
    const json = JSON.stringify(settings).slice(0, 120000);
    if (!this.config.configured) {
      const acc = this.memory.get(id);
      if (acc) acc.settings = JSON.parse(json);
      return;
    }
    await this.ensureTable();
    await this.sql([{
      sql: 'UPDATE fps_accounts SET settings = ?, updated_at = ? WHERE discord_id = ?',
      args: [
        { type: 'text', value: json },
        { type: 'integer', value: String(Date.now()) },
        { type: 'text', value: id },
      ],
    }]);
  }
}

// ---- HTTP handlers ----
export function createAccountService(config = accountConfig(), fetchFn = fetch) {
  const store = new AccountStore(config, fetchFn);

  function sessionFromRequest(req) {
    if (!config.sessionSecret) return null;
    return verifySession(parseCookies(req)[SESSION_COOKIE], config.sessionSecret);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (!path.startsWith('/auth/') && !path.startsWith('/api/')) return false;
    const { origin, secure } = requestOrigin(req);
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    if (path === '/api/me') {
      const session = sessionFromRequest(req);
      if (!config.configured) { json(200, { configured: false, account: null }); return true; }
      if (!session) { json(200, { configured: true, account: null }); return true; }
      try {
        const account = await store.getAccount(session.id, session.name);
        json(200, { configured: true, account, owner: session.id === config.ownerId });
      } catch {
        json(200, { configured: true, account: { id: session.id, name: session.name }, owner: session.id === config.ownerId });
      }
      return true;
    }

    if (path === '/api/settings' && req.method === 'PUT') {
      const session = sessionFromRequest(req);
      if (!session) { json(401, { error: 'not_logged_in' }); return true; }
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 131072) { json(413, { error: 'too_large' }); return true; }
      }
      try {
        await store.saveSettings(session.id, JSON.parse(body));
        json(200, { ok: true });
      } catch {
        json(400, { error: 'bad_request' });
      }
      return true;
    }

    if (path === '/auth/login') {
      if (!config.configured) { res.writeHead(503).end('account login is not configured'); return true; }
      const state = crypto.randomBytes(16).toString('hex');
      const params = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: `${origin}/auth/callback`,
        response_type: 'code',
        scope: 'identify',
        state,
      });
      res.writeHead(302, {
        location: `https://discord.com/oauth2/authorize?${params}`,
        'set-cookie': cookieHeader(STATE_COOKIE, state, 600, secure),
      });
      res.end();
      return true;
    }

    if (path === '/auth/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const expectedState = parseCookies(req)[STATE_COOKIE];
      if (!code || !state || state !== expectedState) {
        res.writeHead(302, { location: '/?login=failed' }).end();
        return true;
      }
      try {
        const tokenRes = await fetchFn('https://discord.com/api/v10/oauth2/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: config.clientId,
            client_secret: config.clientSecret,
            grant_type: 'authorization_code',
            code,
            redirect_uri: `${origin}/auth/callback`,
          }),
        });
        if (!tokenRes.ok) throw new Error('token exchange failed');
        const token = await tokenRes.json();
        const userRes = await fetchFn('https://discord.com/api/v10/users/@me', {
          headers: { authorization: `Bearer ${token.access_token}` },
        });
        if (!userRes.ok) throw new Error('user fetch failed');
        const user = await userRes.json();
        const name = String(user.global_name || user.username || 'プレイヤー').slice(0, 16);
        await store.getAccount(user.id, name);
        const session = signSession(
          { id: user.id, name, exp: Date.now() + SESSION_TTL_MS },
          config.sessionSecret,
        );
        res.writeHead(302, {
          location: '/?login=ok',
          'set-cookie': [
            cookieHeader(SESSION_COOKIE, session, SESSION_TTL_MS / 1000, secure),
            cookieHeader(STATE_COOKIE, '', 0, secure),
          ],
        });
        res.end();
      } catch {
        res.writeHead(302, { location: '/?login=failed' }).end();
      }
      return true;
    }

    if (path === '/auth/logout') {
      res.writeHead(302, {
        location: '/',
        'set-cookie': cookieHeader(SESSION_COOKIE, '', 0, secure),
      });
      res.end();
      return true;
    }

    json(404, { error: 'not_found' });
    return true;
  }

  return { config, store, handle, sessionFromRequest, isOwner: (id) => !!id && id === config.ownerId };
}
