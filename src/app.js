// Wires everything together: HTTP routes, WebSocket upgrade, background loops.
// createApp(overrides) returns { start, close, ... } so tests can boot isolated instances.

import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { HttpError, uid, stableId, createLogger, cleanText } from './util.js';
import { hashPassword, verifyPassword, burnPasswordCheck, signJwt, verifyJwt, validEmail } from './auth.js';
import { Router, readJson, sendJson, errorBody, createStaticHandler, securityHeaders } from './http.js';
import { acceptUpgrade, rejectUpgrade } from './ws.js';
import { Hub } from './hub.js';
import { LocalBus } from './bus.js';
import { createEngine } from './engine.js';
import { createPredictions } from './predictions.js';
import { createChat } from './chat.js';
import { createLlm } from './ai/llm.js';
import { createModerator } from './ai/moderation.js';
import { createCommentator } from './ai/commentary.js';
import { createSummarizer } from './ai/summary.js';
import { createAsk } from './ai/ask.js';
import { buildFacts } from './ai/facts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function createApp(overrides = {}) {
  const cfg = loadConfig(overrides);
  const log = createLogger(cfg.logLevel);
  const startedAt = Date.now();
  const instanceId = cfg.instanceId || randomBytes(3).toString('hex');

  if (cfg.jwtSecretGenerated) {
    cfg.jwtSecret = randomBytes(32).toString('hex');
    log.warn('JWT_SECRET is not set: using a random one. Logins reset on restart and will not work across instances.');
  }
  if (cfg.adminPasswordGenerated) {
    cfg.adminPassword = randomBytes(9).toString('base64url');
    log.warn(`ADMIN_PASSWORD is not set: generated one for ${cfg.adminEmail}: ${cfg.adminPassword}`);
  }

  const db = openDb(cfg.dbPath);
  const hub = new Hub({ heartbeatMs: cfg.ws.heartbeatMs, viewersMs: cfg.ws.viewersMs, log });
  const bus = overrides.bus || (cfg.redisUrl ? await (await import('./redis-bus.js')).createRedisBus({ cfg, log, instanceId }) : new LocalBus());

  const llm = createLlm(cfg.llm, { log, fetchImpl: overrides.fetchImpl });
  const moderator = createModerator({ llm, log });
  const commentator = createCommentator({ llm, log });
  const summarizer = createSummarizer({ llm, log });
  const asker = createAsk({ llm, log });

  const engine = createEngine({ db, cfg, hub, bus, commentator, summarizer, log });
  const predictions = createPredictions({ db, engine, hub });
  engine.hooks.leaderboard = (matchId) => predictions.broadcastLeaderboard(matchId);
  const chat = createChat({ db, hub, bus, moderator, cfg });

  const authIpLimiter = bus.limiter('auth-ip', { max: cfg.auth.ipMax, windowMs: cfg.auth.windowMs });
  const authAccountLimiter = bus.limiter('auth-acct', { max: cfg.auth.accountMax, windowMs: cfg.auth.windowMs });
  const askLimiterUser = bus.limiter('ask-user', { max: cfg.ask.userMax, windowMs: cfg.ask.windowMs });
  const askLimiterIp = bus.limiter('ask-ip', { max: cfg.ask.ipMax, windowMs: cfg.ask.windowMs });

  // ---- users -------------------------------------------------------------------
  const uq = {
    byEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    byId: db.prepare('SELECT * FROM users WHERE id = ?'),
    insert: db.prepare('INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?,?,?,?,?,?)'),
    upsertAdmin: db.prepare(`INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?,?,?,?, 'admin', ?)
      ON CONFLICT(email) DO UPDATE SET role = 'admin', password_hash = excluded.password_hash, name = excluded.name`),
  };
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

  async function seedAdmin() {
    const hash = await hashPassword(cfg.adminPassword);
    uq.upsertAdmin.run(stableId('admin', cfg.adminEmail), cfg.adminEmail, cfg.adminName, hash, Date.now());
  }

  const issueToken = (u) => signJwt({ sub: u.id, role: u.role }, cfg.jwtSecret, cfg.jwtTtlSec);

  /** Role and existence are re-read from the database on every request: tokens never carry authority by themselves. */
  function authenticate(req, { required = true } = {}) {
    const header = req.headers.authorization || '';
    const m = /^Bearer\s+(\S+)$/i.exec(header);
    if (!m) {
      if (required) throw new HttpError(401, 'unauthorized', 'Missing bearer token');
      return null;
    }
    const payload = verifyJwt(m[1], cfg.jwtSecret);
    const user = payload && uq.byId.get(payload.sub);
    if (!user) {
      if (required) throw new HttpError(401, 'unauthorized', 'Invalid or expired token');
      return null;
    }
    return user;
  }
  const requireAdmin = (req) => {
    const u = authenticate(req);
    if (u.role !== 'admin') throw new HttpError(403, 'forbidden', 'Admin role required');
    return u;
  };

  function clientIp(req) {
    if (cfg.trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (xff.length) return xff[xff.length - 1]; // the entry appended by OUR proxy; earlier entries are client-controlled
    }
    return req.socket.remoteAddress || 'unknown';
  }

  /** Flood guard per IP (generous: shared mobile IPs) + brute-force guard per account (strict). */
  async function limitAuth(req, email) {
    const checks = [[authIpLimiter, clientIp(req)]];
    if (email) checks.push([authAccountLimiter, email]);
    for (const [limiter, key] of checks) {
      const r = await limiter.hit(key);
      if (!r.ok) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again shortly', { retryAfterSec: Math.ceil(r.retryAfterMs / 1000) });
    }
  }

  // ---- routes ----------------------------------------------------------------------
  const router = new Router();
  const body = (req) => readJson(req);
  const matchId = (p) => engine.requireMatch(p.id).id;

  router.get('/api/health', () => ({ status: 200, body: { status: 'ok' } }));

  router.post('/api/auth/signup', async (req) => {
    const b = await body(req);
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    await limitAuth(req, email);
    const name = cleanText(b.name, 50);
    const password = b.password;
    if (!validEmail(email)) throw new HttpError(400, 'invalid_email', 'A valid email is required');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new HttpError(400, 'invalid_password', 'Password must be 8 to 128 characters');
    }
    if (!name) throw new HttpError(400, 'invalid_name', 'Name is required');
    if (uq.byEmail.get(email)) throw new HttpError(409, 'email_taken', 'An account with this email already exists');
    const user = { id: uid(), email, name, role: 'fan' }; // role is NEVER taken from the request
    const hash = await hashPassword(password);
    try {
      uq.insert.run(user.id, email, name, hash, 'fan', Date.now());
    } catch {
      throw new HttpError(409, 'email_taken', 'An account with this email already exists');
    }
    return { status: 201, body: { token: issueToken(user), user: publicUser(user) } };
  });

  router.post('/api/auth/login', async (req) => {
    const b = await body(req);
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    await limitAuth(req, email);
    const password = typeof b.password === 'string' ? b.password.slice(0, 128) : '';
    const user = email ? uq.byEmail.get(email) : null;
    if (!user) {
      await burnPasswordCheck(password); // same cost as a real check: no user enumeration by timing
      throw new HttpError(401, 'invalid_credentials', 'Incorrect email or password');
    }
    if (!(await verifyPassword(password, user.password_hash))) throw new HttpError(401, 'invalid_credentials', 'Incorrect email or password');
    return { body: { token: issueToken(user), user: publicUser(user) } };
  });

  router.get('/api/auth/me', (req) => ({ body: { user: publicUser(authenticate(req)) } }));

  router.get('/api/matches', () => ({ body: { matches: engine.listMatches().map((m) => engine.matchSummary(m.id)) } }));

  router.get('/api/matches/:id', (req, url, p) => {
    const id = matchId(p);
    return { body: { ...engine.matchSummary(id), ...engine.matchState(id), openOver: predictions.openOver(id) } };
  });

  router.get('/api/matches/:id/balls', (req, url, p) => {
    const id = matchId(p);
    const raw = url.searchParams.get('since');
    const since = raw === null || raw === '' ? 0 : Number(raw);
    if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'invalid_since', 'since must be a non-negative integer');
    const limit = Math.min(10_000, Math.max(1, Number(url.searchParams.get('limit')) || 5000));
    const balls = engine.ballsSince(id, since, limit + 1);
    const hasMore = balls.length > limit;
    return { body: { matchId: id, since, latestSeq: engine.latestSeq(id), hasMore, balls: hasMore ? balls.slice(0, limit) : balls } };
  });

  router.get('/api/matches/:id/scorecard', (req, url, p) => {
    const id = matchId(p);
    return { body: { ...engine.getScorecard(id), latestSeq: engine.latestSeq(id), summaries: engine.getSummaries(id) } };
  });

  router.get('/api/matches/:id/summaries', (req, url, p) => ({ body: { summaries: engine.getSummaries(matchId(p)) } }));

  router.get('/api/matches/:id/predictions/open', (req, url, p) => ({ body: predictions.openOver(matchId(p)) }));

  router.get('/api/matches/:id/predictions/mine', (req, url, p) => ({ body: predictions.mine(matchId(p), authenticate(req)) }));

  router.post('/api/matches/:id/predictions', async (req, url, p) => {
    const user = authenticate(req);
    const id = matchId(p);
    const b = await body(req);
    return { status: 201, body: predictions.create(id, user, b) };
  });

  router.get('/api/matches/:id/leaderboard', (req, url, p) => {
    const id = matchId(p);
    const user = authenticate(req, { required: false });
    return { body: predictions.leaderboard(id, { limit: Number(url.searchParams.get('limit')) || 50, userId: user?.id }) };
  });

  router.get('/api/matches/:id/chat', (req, url, p) => ({ body: { messages: chat.history(matchId(p), url.searchParams.get('limit')) } }));

  router.post('/api/matches/:id/chat', async (req, url, p) => {
    const user = authenticate(req);
    const id = matchId(p);
    const b = await body(req);
    return { status: 201, body: { message: await chat.post(id, user, b.text) } };
  });

  const factsCache = new Map();
  function factsFor(id) {
    const key = `${id}:${engine.latestSeq(id)}`;
    let f = factsCache.get(key);
    if (!f) {
      f = buildFacts(engine.state(id), engine.requireMatch(id));
      if (factsCache.size > 20) factsCache.clear();
      factsCache.set(key, f);
    }
    return f;
  }

  router.post('/api/matches/:id/ask', async (req, url, p) => {
    const user = authenticate(req, { required: false });
    const id = matchId(p);
    const lim = user ? await askLimiterUser.hit(user.id) : await askLimiterIp.hit(clientIp(req));
    if (!lim.ok) throw new HttpError(429, 'rate_limited', 'Too many questions, try again shortly', { retryAfterSec: Math.ceil(lim.retryAfterMs / 1000) });
    const b = await body(req);
    const question = cleanText(b.question, 400);
    if (typeof b.question !== 'string' || question.length < 3) throw new HttpError(400, 'invalid_question', 'question must be a string of at least 3 characters');
    const r = await asker.ask(question, factsFor(id));
    return { body: { answer: r.answer, source: r.source, grounded: r.grounded, matchId: id, asOfSeq: engine.latestSeq(id) } };
  });

  router.post('/api/matches/:id/simulate', async (req, url, p) => {
    requireAdmin(req);
    const id = matchId(p);
    const b = await body(req);
    const outcome = b.outcome ?? (b.runs !== undefined || b.wicket !== undefined || b.extra !== undefined ? { runs: b.runs, wicket: b.wicket, extra: b.extra } : null);
    const run = () => engine.simulate(id, { balls: b.balls, outcome, reset: !!b.reset });
    const emitted = await bus.runOnLeader('simulate', { id, balls: b.balls, outcome, reset: !!b.reset }, run);
    return { status: 201, body: { matchId: id, emitted: emitted.length, latestSeq: engine.latestSeq(id), balls: emitted } };
  });

  router.get('/api/stats', () => ({
    body: {
      instance: instanceId,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      bus: bus.info(),
      connections: hub.count(),
      rooms: Object.fromEntries([...hub.rooms].map(([k, v]) => [k, v.size])),
      broadcastsSent: hub.sent,
      llm: llm.stats(),
      ai: { commentary: commentator.stats(), ask: asker.stats(), moderation: moderator.stats(), summaries: summarizer.stats() },
      memory: Math.round(process.memoryUsage().rss / 1048576),
    },
  }));

  // ---- HTTP server -----------------------------------------------------------------------
  const serveStatic = createStaticHandler(join(__dirname, '..', 'public'));

  const cors = {
    'Access-Control-Allow-Origin': cfg.corsOrigin,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };

  function fail(res, err) {
    const e = err instanceof HttpError ? err : null;
    if (!e) log.error('unhandled error', { error: err?.message, stack: err?.stack?.split('\n').slice(0, 4).join(' | ') });
    const status = e ? e.status : 500;
    const headers = { ...cors, ...securityHeaders(false) };
    if (e?.extra?.retryAfterSec) headers['Retry-After'] = String(e.extra.retryAfterSec);
    if (res.headersSent) return res.end();
    const payload = e ? errorBody(e) : { error: 'Internal server error', code: 'internal_error' };
    if (payload.retryAfterSec !== undefined) payload.retryAfterSec = e.extra.retryAfterSec;
    sendJson(res, status, payload, headers);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { ...cors });
          return res.end();
        }
        const hit = router.match(req.method === 'HEAD' ? 'GET' : req.method, url.pathname);
        if (!hit) throw new HttpError(404, 'not_found', 'No such endpoint');
        if (hit.methodNotAllowed) throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
        const out = await hit.route.handlers[0](req, url, hit.params);
        return sendJson(res, out.status || 200, out.body, { ...cors, ...securityHeaders(false) });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      if (await serveStatic(req, res, url.pathname)) return;
      // single-page app fallback for extension-less paths
      if (!/\.[a-z0-9]+$/i.test(url.pathname) && (await serveStatic(req, res, '/'))) return;
      throw new HttpError(404, 'not_found', 'Not found');
    } catch (err) {
      fail(res, err);
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  // ---- WebSocket upgrade ---------------------------------------------------------------------
  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
      const id = url.searchParams.get('matchId') || 'demo';
      if (!engine.getMatchRow(id)) return rejectUpgrade(socket, 404, 'Unknown match');
      const sinceRaw = url.searchParams.get('since');
      let since = null;
      if (sinceRaw !== null && sinceRaw !== '') {
        since = Number(sinceRaw);
        if (!Number.isInteger(since) || since < 0) return rejectUpgrade(socket, 400, 'since must be a non-negative integer');
      }
      const ip = clientIp(req);
      if (hub.countByIp(ip) >= cfg.ws.maxPerIp) return rejectUpgrade(socket, 429, 'Too many connections from this address');
      if (hub.count(id) >= cfg.ws.maxPerMatch) return rejectUpgrade(socket, 503, 'Match room is full');

      const conn = acceptUpgrade(req, socket, head, { maxBuffered: cfg.ws.maxBufferedBytes, ip });
      if (!conn) return;

      // ---- the reconnect protocol -----------------------------------------------------------
      // Everything below runs in ONE synchronous turn of the event loop. Balls are produced
      // by code running on this same loop, so none can be inserted between "read the missed
      // balls" and "join the live room". Result: the client sees every missed ball in order,
      // then live balls, with no gap and no duplicate.
      const latest = engine.latestSeq(id);
      conn.sendText(JSON.stringify({ type: 'hello', matchId: id, latestSeq: latest, since, serverTime: Date.now(), instance: instanceId }));
      if (since !== null && since < latest) {
        const missed = engine.jsonSince(id, since);
        for (const json of missed) conn.sendText(json);
      }
      hub.join(id, conn);

      let msgs = 0;
      const resetT = setInterval(() => { msgs = 0; }, 10_000);
      resetT.unref?.();
      conn.on('close', () => clearInterval(resetT));
      conn.on('message', (m) => {
        if (++msgs > 60) return conn.close(1008, 'too many messages');
        if (typeof m !== 'string') return;
        try {
          const data = JSON.parse(m);
          if (data?.type === 'ping') conn.sendText(JSON.stringify({ type: 'pong', t: data.t ?? null, serverTime: Date.now() }));
        } catch {
          /* ignore malformed client messages */
        }
      });
    } catch (err) {
      log.error('ws upgrade failed', { error: err.message });
      try {
        rejectUpgrade(socket, 500, 'Internal error');
      } catch {
        socket.destroy();
      }
    }
  });

  // ---- bus events from OTHER instances ---------------------------------------------------------
  bus.onEvent((ev) => {
    try {
      if (ev.t === 'ball') engine.applyRemoteBall(ev.rec);
      else if (ev.t === 'commentary') engine.applyCommentary(ev.matchId, ev.seq, ev.text, ev.source);
      else if (ev.t === 'summary') hub.broadcast(ev.matchId, { type: 'summary', ...ev });
      else if (ev.t === 'chat') hub.broadcast(ev.msg.matchId, { type: 'chat', ...ev.msg });
      else if (ev.t === 'leader') engine.resetCaches();
      else if (ev.t === 'simulate') return engine.simulate(ev.args.id, ev.args);
    } catch (err) {
      log.error('bus event failed', { type: ev.t, error: err.message });
    }
    return undefined;
  });

  // ---- lifecycle --------------------------------------------------------------------------------
  async function start() {
    await seedAdmin();
    await bus.start({ engine });
    engine.seedMatches({ withHistory: await bus.claim('seed-history', 60) });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.port, cfg.host, resolve);
    });
    engine.startLoop();
    const port = server.address().port;
    log.info('krikbuzz-live listening', {
      port, instance: instanceId, bus: bus.kind, llm: llm.enabled ? llm.model : 'off (templates + rules)',
      simulator: cfg.simulator ? `every ${cfg.ballIntervalMs}ms` : 'off',
    });
    return port;
  }

  async function close() {
    engine.stopLoop();
    hub.closeAll();
    await bus.close();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      setTimeout(resolve, 1500).unref?.();
    });
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }

  return { cfg, server, db, hub, bus, engine, predictions, chat, llm, start, close, instanceId, port: () => server.address()?.port };
}
