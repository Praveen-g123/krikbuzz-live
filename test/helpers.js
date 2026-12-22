import { createApp } from '../src/app.js';

/** Boot an isolated in-memory instance on a random port. */
export async function boot(extra = {}) {
  const app = await createApp({
    env: { NODE_ENV: 'test' },
    cfg: {
      port: 0,
      host: '127.0.0.1',
      dbPath: ':memory:',
      jwtSecret: 'test-secret-test-secret',
      adminEmail: 'admin@test.local',
      adminPassword: 'Admin-Password-1',
      auth: { ipMax: 10_000, accountMax: 10_000, windowMs: 60_000 },
      ask: { userMax: 10_000, ipMax: 10_000, windowMs: 60_000 },
      simulator: false, // tests drive balls explicitly via /simulate for determinism
      oversPerInnings: 5,
      rngSeed: 42,
      ws: { maxPerIp: 5000, maxPerMatch: 20000, maxBufferedBytes: 1 << 20, heartbeatMs: 0, viewersMs: 0 },
      ...extra.cfg,
    },
    ...(extra.fetchImpl ? { fetchImpl: extra.fetchImpl } : {}),
  });
  const port = await app.start();
  const base = `http://127.0.0.1:${port}`;

  async function call(method, path, { token, body, headers } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* no body */
    }
    return { status: res.status, body: json, headers: res.headers };
  }

  let n = 0;
  async function signup(name = 'Fan') {
    n += 1;
    const r = await call('POST', '/api/auth/signup', { body: { email: `fan${n}-${Date.now()}@test.local`, password: 'password123', name: `${name} ${n}` } });
    if (r.status !== 201) throw new Error(`signup failed: ${r.status} ${JSON.stringify(r.body)}`);
    return { token: r.body.token, user: r.body.user };
  }
  async function admin() {
    const r = await call('POST', '/api/auth/login', { body: { email: 'admin@test.local', password: 'Admin-Password-1' } });
    if (r.status !== 200) throw new Error(`admin login failed: ${r.status}`);
    return r.body.token;
  }

  return { app, base, port, call, signup, admin, close: () => app.close() };
}

/** Open a WebSocket (Node 22 has a global client) and collect JSON messages. */
export function openWs(base, query = 'matchId=demo') {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${query}`);
  const messages = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    m._at = Date.now();
    messages.push(m);
    for (const w of waiters.slice()) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('ws error')), { once: true });
  });
  const waitFor = (pred, ms = 3000) =>
    new Promise((resolve, reject) => {
      const found = messages.find(pred);
      if (found) return resolve(found);
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) { waiters.splice(i, 1); reject(new Error('timeout waiting for ws message')); }
      }, ms);
      return undefined;
    });
  return { ws, messages, opened, waitFor, close: () => ws.close() };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
