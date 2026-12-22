// G1: two instances + Redis. Skipped automatically when redis-server is not installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { boot, openWs, sleep } from './helpers.js';

const hasRedis = spawnSync('redis-server', ['--version']).status === 0;
const opts = { skip: hasRedis ? false : 'redis-server not installed' };

let redis; let dir; let A; let B; let url;

async function waitPort(port) {
  for (let i = 0; i < 60; i += 1) {
    const ok = await new Promise((res) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });
    if (ok) return;
    await sleep(100);
  }
  throw new Error('redis did not start');
}

async function until(fn, ms = 8000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(60);
  }
  throw new Error(`timed out waiting for ${what}`);
}

before(async () => {
  if (!hasRedis) return;
  const port = 20000 + Math.floor(Math.random() * 30000);
  redis = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no', '--bind', '127.0.0.1'], { stdio: 'ignore' });
  await waitPort(port);
  url = `redis://127.0.0.1:${port}`;
  dir = mkdtempSync(join(tmpdir(), 'kb-cluster-'));
  const shared = { dbPath: join(dir, 'shared.db'), redisUrl: url, leaseMs: 1500 };
  A = await boot({ cfg: { ...shared, instanceId: 'A' } });
  B = await boot({ cfg: { ...shared, instanceId: 'B' } });
  await until(async () => (await A.call('GET', '/api/stats')).body.bus.connected && (await B.call('GET', '/api/stats')).body.bus.connected, 5000, 'both instances connected to redis');
});
after(async () => {
  await A?.close().catch(() => {});
  await B?.close().catch(() => {});
  redis?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const leaderOf = async () => {
  const a = (await A.call('GET', '/api/stats')).body.bus.leader;
  const b = (await B.call('GET', '/api/stats')).body.bus.leader;
  return { a, b };
};

test('exactly one instance is the leader', opts, async () => {
  await until(async () => { const l = await leaderOf(); return l.a !== l.b; }, 5000, 'a single leader');
  const l = await leaderOf();
  assert.equal(Number(l.a) + Number(l.b), 1);
});

test('users and data are shared: sign up on A, use the token on B', opts, async () => {
  const { token } = await A.signup();
  const me = await B.call('GET', '/api/auth/me', { token });
  assert.equal(me.status, 200);
});

test('a ball bowled through the FOLLOWER reaches fans connected to BOTH instances', opts, async () => {
  const leaderIsA = (await leaderOf()).a;
  const follower = leaderIsA ? B : A;
  const leader = leaderIsA ? A : B;
  const adminTok = await follower.admin();

  const onFollower = openWs(follower.base);
  const onLeader = openWs(leader.base);
  await Promise.all([onFollower.opened, onLeader.opened]);
  await onFollower.waitFor((m) => m.type === 'hello');
  await onLeader.waitFor((m) => m.type === 'hello');

  const t0 = Date.now();
  const r = await follower.call('POST', '/api/matches/demo/simulate', { token: adminTok, body: { outcome: { runs: 6 } } }); // forwarded to the leader over redis
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = await onFollower.waitFor((m) => m.type === 'ball', 3000);
  const b = await onLeader.waitFor((m) => m.type === 'ball', 3000);
  assert.equal(a.seq, b.seq, 'same ball, same seq on both instances');
  assert.ok(a._at - t0 < 1000 && b._at - t0 < 1000, `fan-out latency ${a._at - t0}ms / ${b._at - t0}ms`);
  // commentary follows on both
  await onFollower.waitFor((m) => m.type === 'commentary' && m.ballSeq === a.seq, 3000);
  await onLeader.waitFor((m) => m.type === 'commentary' && m.ballSeq === a.seq, 3000);
  onFollower.close();
  onLeader.close();
});

test('chat posted on one instance appears for fans on the other', opts, async () => {
  const room = openWs(A.base);
  await room.opened;
  await room.waitFor((m) => m.type === 'hello');
  const f = await B.signup('Remote');
  const r = await B.call('POST', '/api/matches/demo/chat', { token: f.token, body: { text: 'hello from instance B' } });
  assert.equal(r.status, 201);
  const m = await room.waitFor((x) => x.type === 'chat', 2000);
  assert.equal(m.text, 'hello from instance B');
  room.close();
});

test('the chat rate limit is shared: 5 per 10s across BOTH instances, not per instance', opts, async () => {
  const f = await A.signup('Spammer');
  const codes = [];
  for (let i = 0; i < 6; i += 1) {
    const inst = i % 2 === 0 ? A : B;
    codes.push((await inst.call('POST', '/api/matches/demo/chat', { token: f.token, body: { text: `shared limit ${i}` } })).status);
  }
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
});

test('reconnect replay works against the other instance', opts, async () => {
  const adminTok = await A.admin();
  const cur = (await A.call('GET', '/api/matches/demo/balls?since=9999999')).body.latestSeq;
  for (let i = 0; i < 3; i += 1) await A.call('POST', '/api/matches/demo/simulate', { token: adminTok, body: { outcome: { runs: 1 } } });
  const c = openWs(B.base, `matchId=demo&since=${cur}`);
  await c.opened;
  await c.waitFor((m) => m.type === 'ball' && m.seq === cur + 3, 3000);
  assert.deepEqual(c.messages.filter((m) => m.type === 'ball').map((m) => m.seq), [cur + 1, cur + 2, cur + 3]);
  c.close();
});

test('leader failover: when the leader goes away the other instance takes over and seq continues', opts, async () => {
  const before = await leaderOf();
  const dying = before.a ? A : B;
  const survivor = before.a ? B : A;
  const seqBefore = (await survivor.call('GET', '/api/matches/demo/balls?since=9999999')).body.latestSeq;
  await dying.close();
  await until(async () => (await survivor.call('GET', '/api/stats')).body.bus.leader, 8000, 'survivor to become leader');
  const adminTok = await survivor.admin();
  const r = await survivor.call('POST', '/api/matches/demo/simulate', { token: adminTok, body: { outcome: { runs: 4 } } });
  assert.equal(r.status, 201);
  assert.equal(r.body.balls[0].seq, seqBefore + 1, 'sequence continues without a gap or duplicate');
  if (dying === A) A = null; else B = null;
});
