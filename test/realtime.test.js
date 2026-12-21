import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, openWs, sleep } from './helpers.js';

let t;
let admin;
before(async () => {
  t = await boot();
  admin = await t.admin();
});
after(async () => { await t.close(); });

const bowl = (outcome, balls = 1) => t.call('POST', '/api/matches/demo/simulate', { token: admin, body: { balls, outcome } });
const latest = async () => (await t.call('GET', '/api/matches/demo/balls?since=999999')).body.latestSeq;

test('50 clients each receive every ball within 1 second, same seq, increasing', async () => {
  const clients = await Promise.all(
    Array.from({ length: 50 }, async () => {
      const c = openWs(t.base, 'matchId=demo');
      await c.opened;
      await c.waitFor((m) => m.type === 'hello');
      return c;
    }),
  );
  const seqBefore = await latest();
  for (let i = 0; i < 4; i += 1) {
    const sentAt = Date.now();
    await bowl({ runs: i % 2 ? 4 : 1 });
    await Promise.all(clients.map((c) => c.waitFor((m) => m.type === 'ball' && m.seq === seqBefore + 1 + i, 1000)));
    const slowest = Math.max(...clients.map((c) => c.messages.find((m) => m.type === 'ball' && m.seq === seqBefore + 1 + i)._at)) - sentAt;
    assert.ok(slowest < 1000, `ball ${i} reached all 50 clients in ${slowest}ms`);
  }
  for (const c of clients) {
    const seqs = c.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
    assert.deepEqual(seqs, [seqBefore + 1, seqBefore + 2, seqBefore + 3, seqBefore + 4]);
    c.close();
  }
});

test('ball message shape: type, integer seq, score, no commentary yet', async () => {
  const c = openWs(t.base);
  await c.opened;
  await c.waitFor((m) => m.type === 'hello');
  await bowl({ runs: 6 });
  const b = await c.waitFor((m) => m.type === 'ball');
  assert.equal(Number.isInteger(b.seq), true);
  assert.equal(b.runs, 6);
  assert.equal(b.boundary, 6);
  assert.equal(b.commentary, null, 'the ball is broadcast BEFORE any commentary exists');
  assert.ok(b.score.oversText && typeof b.score.runRate === 'number');
  const cm = await c.waitFor((m) => m.type === 'commentary' && m.ballSeq === b.seq);
  assert.ok(cm.text.length > 10, 'commentary arrives afterwards as its own message');
  assert.equal(cm.source, 'template');
  const stored = (await t.call('GET', `/api/matches/demo/balls?since=${b.seq - 1}`)).body.balls[0];
  assert.equal(stored.commentary, cm.text, 'and is persisted onto the ball');
  c.close();
});

test('reconnect with since=<last seq> replays every missed ball, in order, before live ones', async () => {
  const c1 = openWs(t.base);
  await c1.opened;
  await c1.waitFor((m) => m.type === 'hello');
  await bowl({ runs: 1 });
  const first = await c1.waitFor((m) => m.type === 'ball');
  const lastSeen = first.seq;
  c1.close(); // network drops
  await sleep(50);

  await bowl({ runs: 2 }, 3); // 3 balls bowled while the fan is offline
  const c2 = openWs(t.base, `matchId=demo&since=${lastSeen}`);
  await c2.opened;
  const hello = await c2.waitFor((m) => m.type === 'hello');
  assert.equal(hello.since, lastSeen);
  await c2.waitFor((m) => m.type === 'ball' && m.seq === lastSeen + 3);
  await bowl({ runs: 0 }); // a live ball after the replay
  await c2.waitFor((m) => m.type === 'ball' && m.seq === lastSeen + 4);

  const balls = c2.messages.filter((m) => m.type === 'ball');
  assert.deepEqual(balls.map((b) => b.seq), [lastSeen + 1, lastSeen + 2, lastSeen + 3, lastSeen + 4], 'missed balls first, in order, then live, no duplicates');
  assert.equal(c2.messages[0].type, 'hello', 'hello precedes replay');
  c2.close();
});

test('no gap and no duplicate when balls are produced WHILE a client is reconnecting', async () => {
  const since = await latest();
  const c = openWs(t.base, `matchId=demo&since=${since - 5}`);
  const burst = bowl({ runs: 1 }, 25); // concurrent with the handshake
  await c.opened;
  await burst;
  const target = await latest();
  await c.waitFor((m) => m.type === 'ball' && m.seq === target, 3000);
  const seqs = c.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
  const expected = Array.from({ length: target - (since - 5) }, (_, i) => since - 5 + 1 + i);
  assert.deepEqual(seqs, expected);
  c.close();
});

test('connecting without since replays nothing; since=latest replays nothing', async () => {
  const cur = await latest();
  const a = openWs(t.base);
  const b = openWs(t.base, `matchId=demo&since=${cur}`);
  await Promise.all([a.opened, b.opened]);
  await a.waitFor((m) => m.type === 'hello');
  const hb = await b.waitFor((m) => m.type === 'hello');
  assert.equal(hb.latestSeq, cur);
  await sleep(150);
  assert.equal(a.messages.filter((m) => m.type === 'ball').length, 0);
  assert.equal(b.messages.filter((m) => m.type === 'ball').length, 0);
  a.close();
  b.close();
});

test('a client far behind the in-memory window is served from the database', async () => {
  await bowl({ runs: 1 }, 40);
  const cur = await latest();
  const c = openWs(t.base, 'matchId=demo&since=0');
  await c.opened;
  await c.waitFor((m) => m.type === 'ball' && m.seq === cur, 4000);
  const seqs = c.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
  assert.equal(seqs[0], 1);
  assert.equal(seqs.length, cur);
  assert.ok(seqs.every((s, i) => s === i + 1));
  c.close();
});

test('bad handshakes are rejected: unknown match, bad since, wrong path', async () => {
  for (const q of ['matchId=nope', 'matchId=demo&since=abc', 'matchId=demo&since=-3']) {
    const c = openWs(t.base, q);
    await assert.rejects(c.opened, /ws error/, q);
  }
  const wrong = new WebSocket(`${t.base.replace('http', 'ws')}/socket`);
  await assert.rejects(new Promise((res, rej) => { wrong.addEventListener('open', res); wrong.addEventListener('error', () => rej(new Error('ws error'))); }), /ws error/);
});

test('application-level ping gets a pong', async () => {
  const c = openWs(t.base);
  await c.opened;
  await c.waitFor((m) => m.type === 'hello');
  c.ws.send(JSON.stringify({ type: 'ping', t: 123 }));
  const pong = await c.waitFor((m) => m.type === 'pong');
  assert.equal(pong.t, 123);
  c.ws.send('not json at all');
  c.ws.send(JSON.stringify({ type: 'ping', t: 5 }));
  await c.waitFor((m) => m.type === 'pong' && m.t === 5);
  c.close();
});

test('a hung LLM never delays the live feed; commentary falls back to a template', async () => {
  const hung = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  const slow = await boot({
    cfg: { llm: { apiKey: 'k', baseUrl: 'http://llm.invalid/v1', model: 'x', timeoutMs: 800 } },
    fetchImpl: hung,
  });
  try {
    const tok = await slow.admin();
    const c = openWs(slow.base);
    await c.opened;
    await c.waitFor((m) => m.type === 'hello');
    const t0 = Date.now();
    await slow.call('POST', '/api/matches/demo/simulate', { token: tok, body: { outcome: { runs: 4 } } });
    const ball = await c.waitFor((m) => m.type === 'ball');
    assert.ok(ball._at - t0 < 500, `ball delivered in ${ball._at - t0}ms while the LLM hangs`);
    const cm = await c.waitFor((m) => m.type === 'commentary', 5000);
    assert.equal(cm.source, 'template');
    c.close();
  } finally {
    await slow.close();
  }
});

test('over completion pushes over_complete + leaderboard events', async () => {
  const c = openWs(t.base);
  await c.opened;
  await c.waitFor((m) => m.type === 'hello');
  await t.call('POST', '/api/matches/demo/simulate', { token: admin, body: { reset: true, outcome: { runs: 1 } } });
  await bowl({ runs: 1 }, 5);
  const oc = await c.waitFor((m) => m.type === 'over_complete', 2000);
  assert.equal(oc.over, 0);
  assert.equal(oc.runs, 6);
  assert.equal(oc.bucket, '6-10');
  await c.waitFor((m) => m.type === 'leaderboard', 2000);
  c.close();
});
