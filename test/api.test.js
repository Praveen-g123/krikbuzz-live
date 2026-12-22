import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers.js';

let t;
before(async () => { t = await boot(); });
after(async () => { await t.close(); });

test('GET /api/health', async () => {
  const r = await t.call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok' });
});

test('signup returns token + user and never accepts a role from the client', async () => {
  const r = await t.call('POST', '/api/auth/signup', { body: { email: 'Role@Test.local', password: 'password123', name: 'Sneaky', role: 'admin' } });
  assert.equal(r.status, 201);
  assert.equal(typeof r.body.token, 'string');
  assert.equal(r.body.user.role, 'fan');
  assert.equal(r.body.user.email, 'role@test.local', 'email is normalised');
  assert.equal(r.body.user.password_hash, undefined);
  assert.equal(r.body.user.passwordHash, undefined);
});

test('signup validation and duplicates', async () => {
  const bad = (body) => t.call('POST', '/api/auth/signup', { body });
  assert.equal((await bad({ email: 'nope', password: 'password123', name: 'X' })).status, 400);
  assert.equal((await bad({ email: 'a@b.co', password: 'short', name: 'X' })).status, 400);
  assert.equal((await bad({ email: 'a@b.co', password: 'password123', name: '   ' })).status, 400);
  assert.equal((await bad({ email: 'dup@test.local', password: 'password123', name: 'D' })).status, 201);
  assert.equal((await bad({ email: 'DUP@test.local', password: 'password123', name: 'D' })).status, 409);
  const notJson = await fetch(`${t.base}/api/auth/signup`, { method: 'POST', body: '{broken', headers: { 'content-type': 'application/json' } });
  assert.equal(notJson.status, 400);
});

test('login: correct, wrong password and unknown email look the same', async () => {
  await t.call('POST', '/api/auth/signup', { body: { email: 'login@test.local', password: 'password123', name: 'L' } });
  const ok = await t.call('POST', '/api/auth/login', { body: { email: 'login@test.local', password: 'password123' } });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  const wrong = await t.call('POST', '/api/auth/login', { body: { email: 'login@test.local', password: 'wrongpass1' } });
  const unknown = await t.call('POST', '/api/auth/login', { body: { email: 'ghost@test.local', password: 'wrongpass1' } });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(wrong.body, unknown.body, 'no user enumeration');
});

test('bearer auth: missing, garbage, tampered and valid tokens', async () => {
  const { token } = await t.signup();
  assert.equal((await t.call('GET', '/api/auth/me')).status, 401);
  assert.equal((await t.call('GET', '/api/auth/me', { token: 'garbage' })).status, 401);
  const [h, p, s] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: JSON.parse(Buffer.from(p, 'base64url')).sub, role: 'admin', exp: 9999999999 })).toString('base64url');
  assert.equal((await t.call('GET', '/api/auth/me', { token: `${h}.${forged}.${s}` })).status, 401, 'tampered payload rejected');
  const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${p}.`;
  assert.equal((await t.call('GET', '/api/auth/me', { token: none })).status, 401, 'alg=none rejected');
  const me = await t.call('GET', '/api/auth/me', { token });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.role, 'fan');
});

test('roles: /simulate is admin only (401 anon, 403 fan, 201 admin)', async () => {
  const fan = await t.signup();
  const anon = await t.call('POST', '/api/matches/demo/simulate', { body: { runs: 1 } });
  const asFan = await t.call('POST', '/api/matches/demo/simulate', { token: fan.token, body: { runs: 1 } });
  const asAdmin = await t.call('POST', '/api/matches/demo/simulate', { token: await t.admin(), body: { runs: 1 } });
  assert.equal(anon.status, 401);
  assert.equal(asFan.status, 403);
  assert.equal(asAdmin.status, 201);
  assert.equal(asAdmin.body.emitted, 1);
});

test('role is read from the database, not the token (demotion is immediate)', async () => {
  const fan = await t.signup();
  t.app.db.prepare("UPDATE users SET role='admin' WHERE id=?").run(fan.user.id);
  assert.equal((await t.call('POST', '/api/matches/demo/simulate', { token: fan.token, body: { runs: 0 } })).status, 201);
  t.app.db.prepare("UPDATE users SET role='fan' WHERE id=?").run(fan.user.id);
  assert.equal((await t.call('POST', '/api/matches/demo/simulate', { token: fan.token, body: { runs: 0 } })).status, 403);
});

test('GET /api/matches lists the demo match', async () => {
  const r = await t.call('GET', '/api/matches');
  assert.equal(r.status, 200);
  const demo = r.body.matches.find((m) => m.id === 'demo');
  assert.ok(demo);
  assert.equal(demo.status, 'live');
  assert.ok(r.body.matches.length >= 2);
  assert.equal((await t.call('GET', '/api/matches/nope')).status, 404);
});

test('balls: sequenced, since works, scoreboard is correct to the ball', async () => {
  const admin = await t.admin();
  const before = (await t.call('GET', '/api/matches/demo/balls')).body.latestSeq;
  const sim = (outcome) => t.call('POST', '/api/matches/demo/simulate', { token: admin, body: { outcome } });
  // start from a clean game so the arithmetic below is exact
  await t.call('POST', '/api/matches/demo/simulate', { token: admin, body: { reset: true, outcome: { runs: 1 } } });
  await sim({ extra: 'wide' });
  await sim({ runs: 4 });
  await sim({ wicket: 'bowled' });
  await sim({ extra: 'noball', runs: 6 });
  await sim({ runs: 0 });

  const all = (await t.call('GET', `/api/matches/demo/balls?since=${before}`)).body;
  assert.equal(all.balls.length, 6);
  all.balls.forEach((b, i) => assert.equal(b.seq, before + 1 + i, 'strictly increasing, gap free'));
  const last = all.balls.at(-1);
  // 1 + (wide=1) + 4 + wicket(0) + noball(1+6=7) + 0 = 13 runs, 1 wicket, legal balls: 1,4,W,dot = 4
  assert.equal(last.score.runs, 13);
  assert.equal(last.score.wickets, 1);
  assert.equal(last.score.legalBalls, 4);
  assert.equal(last.score.oversText, '0.4');
  assert.equal(last.score.runRate, 19.5); // 13 * 6 / 4
  assert.equal(all.balls[1].extraType, 'wide');
  assert.equal(all.balls[1].score.legalBalls, 1, 'wide is not a legal ball');

  const since = await t.call('GET', `/api/matches/demo/balls?since=${before + 4}`);
  assert.deepEqual(since.body.balls.map((b) => b.seq), [before + 5, before + 6]);
  assert.equal((await t.call('GET', '/api/matches/demo/balls?since=-1')).status, 400);
  assert.equal((await t.call('GET', '/api/matches/demo/balls?since=abc')).status, 400);
  const beyond = await t.call('GET', `/api/matches/demo/balls?since=${before + 999}`);
  assert.deepEqual(beyond.body.balls, []);
});

test('scorecard endpoint matches the feed', async () => {
  const sc = (await t.call('GET', '/api/matches/demo/scorecard')).body;
  const feedLast = (await t.call('GET', '/api/matches/demo')).body.score;
  const inn = sc.innings.at(-1);
  assert.equal(inn.runs, feedLast.runs);
  assert.equal(inn.wickets, feedLast.wickets);
  assert.equal(inn.oversText, feedLast.oversText);
  assert.equal(inn.runRate, feedLast.runRate);
  const batterRuns = inn.batting.reduce((s, b) => s + b.runs, 0);
  assert.equal(batterRuns + inn.extras.total, inn.runs, 'batter runs + extras = team total');
});

test('security: unknown routes 404, wrong method 405, oversize body 413, headers set', async () => {
  assert.equal((await t.call('GET', '/api/nothing')).status, 404);
  assert.equal((await t.call('DELETE', '/api/health')).status, 405);
  const big = await fetch(`${t.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(40_000) }) });
  assert.equal(big.status, 413);
  const home = await fetch(`${t.base}/`);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  // path traversal can never read outside public/: the response is the app shell or a 404, never file contents
  for (const p of ['/..%2f..%2fetc%2fpasswd', '/%2e%2e/%2e%2e/etc/passwd', '/js/../../package.json', '/src/app.js']) {
    const r = await fetch(`${t.base}${p}`);
    const text = await r.text();
    assert.ok(!/root:|"name": "krikbuzz|createApp/.test(text), `${p} leaked file contents`);
  }
  assert.equal((await fetch(`${t.base}/missing-file.js`)).status, 404);
});

test('login is rate limited per ACCOUNT (brute-force protection), not per shared IP', async () => {
  const strict = await boot({ cfg: { auth: { ipMax: 10_000, accountMax: 5, windowMs: 60_000 } } });
  try {
    const codes = [];
    for (let i = 0; i < 7; i += 1) {
      const r = await strict.call('POST', '/api/auth/login', { body: { email: 'x@y.co', password: 'whatever1' } });
      codes.push(r.status);
      if (r.status === 429) assert.ok(Number(r.headers.get('retry-after')) >= 1, 'Retry-After header present');
    }
    assert.deepEqual(codes, [401, 401, 401, 401, 401, 429, 429]);
    // a different account from the same IP is not affected: carrier NAT shares IPs between thousands of fans
    const other = await strict.call('POST', '/api/auth/login', { body: { email: 'someone-else@y.co', password: 'whatever1' } });
    assert.equal(other.status, 401);
  } finally {
    await strict.close();
  }
});
