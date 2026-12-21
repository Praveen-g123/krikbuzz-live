import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, openWs } from './helpers.js';

let t;
let admin;
before(async () => {
  t = await boot();
  admin = await t.admin();
});
after(async () => { await t.close(); });

const bowl = (outcome) => t.call('POST', '/api/matches/demo/simulate', { token: admin, body: { outcome } });
const predict = (token, body) => t.call('POST', '/api/matches/demo/predictions', { token, body });

let A; let B; let C; let D;

test('the open over is exposed: innings 1, over 0 before any ball', async () => {
  const r = await t.call('GET', '/api/matches/demo/predictions/open');
  assert.equal(r.status, 200);
  assert.deepEqual({ innings: r.body.innings, over: r.body.over, open: r.body.open }, { innings: 1, over: 0, open: true });
});

test('validation: auth required, bucket/over/innings checked', async () => {
  A = await t.signup('Asha'); B = await t.signup('Bala'); C = await t.signup('Chitra'); D = await t.signup('Dev');
  assert.equal((await predict(undefined, { innings: 1, over: 0, bucket: '6-10' })).status, 401);
  assert.equal((await predict(A.token, { innings: 1, over: 0, bucket: '7-9' })).status, 400);
  assert.equal((await predict(A.token, { innings: 1, over: 0 })).status, 400);
  assert.equal((await predict(A.token, { innings: 1, over: -1, bucket: '0-5' })).status, 400);
  assert.equal((await predict(A.token, { innings: 1, over: 5, bucket: '0-5' })).status, 400, '5-over match: overs 0..4');
  assert.equal((await predict(A.token, { innings: 1, over: 1.5, bucket: '0-5' })).status, 400);
  assert.equal((await predict(A.token, { innings: 3, over: 0, bucket: '0-5' })).status, 400);
  assert.equal((await predict(A.token, { innings: 'x', over: 0, bucket: '0-5' })).status, 400);
});

test('one prediction per fan per over, enforced even under parallel requests', async () => {
  const first = await predict(A.token, { innings: 1, over: 0, bucket: '6-10' });
  assert.equal(first.status, 201);
  assert.equal(first.body.bucket, '6-10');
  const dup = await predict(A.token, { innings: 1, over: 0, bucket: '0-5' });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, 'already_predicted');

  const racers = await Promise.all(Array.from({ length: 12 }, () => predict(B.token, { innings: 1, over: 0, bucket: '0-5' })));
  assert.equal(racers.filter((r) => r.status === 201).length, 1, 'exactly one of 12 parallel requests wins');
  assert.equal(racers.filter((r) => r.status === 409).length, 11);

  assert.equal((await predict(C.token, { innings: 1, over: 0, bucket: '11+' })).status, 201);
  // future overs can be predicted too
  assert.equal((await predict(A.token, { innings: 1, over: 1, bucket: '11+' })).status, 201);
  assert.equal((await predict(D.token, { innings: 1, over: 1, bucket: '0-5' })).status, 201);
  assert.equal((await predict(A.token, { innings: 2, over: 0, bucket: '6-10' })).status, 201, 'innings 2 can be predicted in advance');
});

test('over locks the moment its first ball is bowled - even a wide', async () => {
  const room = openWs(t.base);
  await room.opened;
  await bowl({ extra: 'wide' }); // delivery 1 of over 0 - a wide, not a legal ball, but the over has started
  const late = await predict(D.token, { innings: 1, over: 0, bucket: '6-10' });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'over_locked');
  const open = (await t.call('GET', '/api/matches/demo/predictions/open')).body;
  assert.equal(open.over, 1, 'next predictable over has moved on');
  assert.equal((await predict(D.token, { innings: 1, over: 2, bucket: '0-5' })).status, 201, 'later overs still open');
  room.close();
});

test('scoring: 10 for the right bucket, 3 for an adjacent one, 0 otherwise; leaderboard ranks them', async () => {
  const room = openWs(t.base);
  await room.opened;
  await room.waitFor((m) => m.type === 'hello');
  // over 0 so far: wide (1). Add 5 legal balls so the total is 1 + 4+2+1+0+0 = 8  -> bucket 6-10
  for (const runs of [4, 2, 1, 0]) await bowl({ runs });
  const before = (await t.call('GET', '/api/matches/demo/leaderboard')).body;
  assert.equal(before.leaderboard.find((r) => r.userId === A.user.id).points, 0, 'nothing scored until the over ends');
  await bowl({ runs: 0 }); // 6th legal ball? legal so far: 4,2,1,0 = 4 legal + this = 5 -> one more needed
  await bowl({ runs: 0 });
  const oc = await room.waitFor((m) => m.type === 'over_complete', 2000);
  assert.equal(oc.runs, 8);
  assert.equal(oc.bucket, '6-10');
  const lb = await room.waitFor((m) => m.type === 'leaderboard', 2000);
  assert.ok(lb.leaderboard.length >= 3);

  const mine = (token) => t.call('GET', '/api/matches/demo/predictions/mine', { token });
  const a0 = (await mine(A.token)).body.predictions.find((p) => p.over === 0 && p.innings === 1);
  const b0 = (await mine(B.token)).body.predictions.find((p) => p.over === 0 && p.innings === 1);
  const c0 = (await mine(C.token)).body.predictions.find((p) => p.over === 0 && p.innings === 1);
  assert.deepEqual([a0.status, a0.points, a0.actualRuns, a0.actualBucket], ['scored', 10, 8, '6-10']);
  assert.equal(b0.points, 3, '0-5 is adjacent to 6-10');
  assert.equal(c0.points, 3, '11+ is adjacent to 6-10');

  // over 1 = 12 runs -> 11+. A predicted 11+ (10), D predicted 0-5 (0 points: not adjacent)
  for (const runs of [6, 6, 0, 0, 0, 0]) await bowl({ runs });
  const board = (await t.call('GET', '/api/matches/demo/leaderboard', { token: D.token })).body;
  const byId = Object.fromEntries(board.leaderboard.map((r) => [r.userId, r]));
  assert.equal(byId[A.user.id].points, 20);
  assert.equal(byId[A.user.id].correct, 2);
  assert.equal(byId[B.user.id].points, 3);
  assert.equal(byId[C.user.id].points, 3);
  assert.equal(byId[D.user.id].points, 0);
  assert.equal(byId[A.user.id].rank, 1);
  assert.equal(byId[B.user.id].rank, 2);
  assert.equal(byId[C.user.id].rank, 2, 'ties share a rank');
  assert.equal(byId[D.user.id].rank, 4);
  assert.equal(board.me.userId, D.user.id, 'authenticated callers get their own row');
  assert.deepEqual(board.leaderboard.map((r) => r.points), [...board.leaderboard.map((r) => r.points)].sort((x, y) => y - x));
  room.close();
});

test('an over is scored exactly once (re-emitting nothing changes points)', async () => {
  const before = (await t.call('GET', '/api/matches/demo/leaderboard')).body.leaderboard.map((r) => r.points);
  await bowl({ runs: 1 });
  const after = (await t.call('GET', '/api/matches/demo/leaderboard')).body.leaderboard.map((r) => r.points);
  assert.deepEqual(after, before);
});

test('predictions for the over that is currently being bowled are refused', async () => {
  // over 2 has now started (one ball bowled above)
  const r = await predict(A.token, { innings: 1, over: 2, bucket: '0-5' });
  assert.equal(r.status, 409);
});

test('leaderboard is public and unknown matches 404', async () => {
  assert.equal((await t.call('GET', '/api/matches/demo/leaderboard')).status, 200);
  assert.equal((await t.call('GET', '/api/matches/nope/leaderboard')).status, 404);
  assert.equal((await t.call('GET', '/api/matches/demo/predictions/mine')).status, 401);
});

test('pending predictions are voided when the innings ends without that over being bowled', async () => {
  // fan predicts over 4 of innings 1, then a wicket-fest ends the innings (10 wickets)
  const E = await t.signup('Esha');
  assert.equal((await predict(E.token, { innings: 1, over: 4, bucket: '0-5' })).status, 201);
  for (let i = 0; i < 10; i += 1) await bowl({ wicket: 'bowled' });
  const mine = (await t.call('GET', '/api/matches/demo/predictions/mine', { token: E.token })).body.predictions;
  const p = mine.find((x) => x.innings === 1 && x.over === 4);
  assert.equal(p.status, 'void');
  assert.equal(p.points, 0);
});
