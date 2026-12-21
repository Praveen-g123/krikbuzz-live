import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  newGame, nextDelivery, applyDelivery, inningsCard, currentInnings, nextOver, oversText, runRate,
  bucketOf, predictionPoints, BUCKETS, scorecard, resultText,
} from '../src/cricket.js';

const match = { id: 'm1', teamA: 'Deccan Hawks', teamB: 'Coastal Kings' };

/** Bowl one delivery using whoever the engine says is on strike / bowling. */
function bowl(gs, d = {}) {
  const ctx = nextDelivery(gs);
  const ball = {
    innings: ctx.innings, over: ctx.over, batter: ctx.batter, nonStriker: ctx.nonStriker, bowler: ctx.bowler,
    freeHit: ctx.freeHit, runsBat: 0, extras: 0, extraType: null, wicketKind: null, playerOut: null, fielder: null,
    ...d,
  };
  ball.legal = ball.extraType !== 'wide' && ball.extraType !== 'noball';
  return { ball, ...applyDelivery(gs, ball) };
}

test('overs are counted in legal balls only', () => {
  assert.equal(oversText(0), '0.0');
  assert.equal(oversText(14), '2.2');
  assert.equal(oversText(30), '5.0');
  assert.equal(runRate(34, 14), 14.57);
  assert.equal(runRate(10, 0), 0);
});

test('wide and no-ball add runs but not a legal ball', () => {
  const gs = newGame(match, 1, 5);
  bowl(gs, { extraType: 'wide', extras: 1 });
  bowl(gs, { extraType: 'noball', extras: 1, runsBat: 4 });
  const inn = currentInnings(gs);
  assert.equal(inn.runs, 6);
  assert.equal(inn.legalBalls, 0);
  const { snapshot } = bowl(gs, { runsBat: 1 });
  assert.equal(snapshot.runs, 7);
  assert.equal(snapshot.legalBalls, 1);
  assert.equal(snapshot.oversText, '0.1');
});

test('batter stats: wides are not faced, no-balls are; byes are faced but score nothing', () => {
  const gs = newGame(match, 1, 5);
  const opener = nextDelivery(gs).batter;
  bowl(gs, { extraType: 'wide', extras: 1 });
  bowl(gs, { extraType: 'noball', extras: 1, runsBat: 6 });
  bowl(gs, { extraType: 'bye', extras: 1 });
  const card = inningsCard(currentInnings(gs), gs);
  const b = card.batting.find((x) => x.name === opener);
  assert.equal(b.runs, 6);
  assert.equal(b.balls, 2, 'no-ball + bye faced, wide not');
  assert.equal(b.sixes, 1);
  assert.equal(card.extras.total, 3);
  assert.equal(card.extras.wides, 1);
  assert.equal(card.extras.noBalls, 1);
  assert.equal(card.extras.byes, 1);
});

test('bowler is not charged for byes and leg byes', () => {
  const gs = newGame(match, 1, 5);
  bowl(gs, { extraType: 'bye', extras: 2 });
  bowl(gs, { extraType: 'legbye', extras: 1 });
  bowl(gs, { runsBat: 3 });
  bowl(gs, { extraType: 'wide', extras: 1 });
  const bw = inningsCard(currentInnings(gs), gs).bowling[0];
  assert.equal(bw.runs, 4, '3 off the bat + 1 wide');
  assert.equal(bw.legalBalls, 3);
  assert.equal(inningsCard(currentInnings(gs), gs).runs, 7);
});

test('strike rotates on odd runs and at the end of each over', () => {
  const gs = newGame(match, 1, 5);
  const s0 = nextDelivery(gs);
  bowl(gs, { runsBat: 1 });
  assert.equal(nextDelivery(gs).batter, s0.nonStriker);
  bowl(gs, { runsBat: 2 });
  assert.equal(nextDelivery(gs).batter, s0.nonStriker, 'even runs keep strike');
  bowl(gs, { runsBat: 0 });
  bowl(gs, { runsBat: 4 });
  bowl(gs, { runsBat: 0 });
  const last = bowl(gs, { runsBat: 0 }); // 6th legal ball
  assert.equal(last.events.overComplete.runs, 7);
  assert.equal(last.events.overComplete.over, 0);
  assert.equal(nextDelivery(gs).batter, s0.batter, 'ends swapped after the over (net: original striker)');
  assert.equal(nextDelivery(gs).over, 1);
});

test('wicket: new batter comes in, bowler credit, run out not credited', () => {
  const gs = newGame(match, 1, 5);
  const c = nextDelivery(gs);
  const r = bowl(gs, { wicketKind: 'bowled', playerOut: c.batter });
  const inn = currentInnings(gs);
  assert.equal(inn.wickets, 1);
  assert.equal(r.snapshot.wickets, 1);
  assert.equal(inn.striker, 'Sameer Khan', 'third batter walks in');
  assert.equal(inn.bowlers[c.bowler].wickets, 1);
  assert.equal(inn.batters[c.batter].how, `b ${c.bowler}`);

  const c2 = nextDelivery(gs);
  bowl(gs, { wicketKind: 'run out', playerOut: c2.nonStriker, fielder: 'Dev Malhotra' });
  assert.equal(inn.wickets, 2);
  assert.equal(inn.bowlers[c2.bowler].wickets, 1, 'run out is not a bowler wicket');
  assert.equal(inn.fow.length, 2);
  assert.deepEqual(inn.fow[0], { wicket: 1, runs: 0, overs: '0.1', player: c.batter });
});

test('free hit follows a no-ball and is consumed by a fair delivery', () => {
  const gs = newGame(match, 1, 5);
  assert.equal(nextDelivery(gs).freeHit, false);
  bowl(gs, { extraType: 'noball', extras: 1 });
  assert.equal(nextDelivery(gs).freeHit, true);
  bowl(gs, { extraType: 'wide', extras: 1 });
  assert.equal(nextDelivery(gs).freeHit, true, 'a wide does not consume the free hit');
  bowl(gs, { runsBat: 1 });
  assert.equal(nextDelivery(gs).freeHit, false);
});

test('maiden over is detected', () => {
  const gs = newGame(match, 1, 5);
  for (let i = 0; i < 6; i += 1) bowl(gs, { runsBat: 0 });
  const bw = inningsCard(currentInnings(gs), gs).bowling[0];
  assert.equal(bw.maidens, 1);
  assert.equal(bw.overs, '1.0');
  assert.equal(bw.economy, 0);
});

test('innings 1 ends after the last over; innings 2 sets the target and required rate', () => {
  const gs = newGame(match, 1, 2); // 2-over innings
  let last;
  for (let i = 0; i < 12; i += 1) last = bowl(gs, { runsBat: 1 });
  assert.equal(last.events.inningsComplete, true);
  assert.equal(last.events.gameComplete, false);
  assert.equal(gs.innings[0].runs, 12);
  const next = nextDelivery(gs);
  assert.equal(next.innings, 2);
  assert.equal(next.target, 13);
  assert.equal(next.battingTeam, 'Coastal Kings');
  const { snapshot } = bowl(gs, { runsBat: 4 });
  assert.equal(snapshot.target, 13);
  assert.equal(snapshot.runsNeeded, 9);
  assert.equal(snapshot.ballsLeft, 11);
  assert.equal(snapshot.requiredRate, 4.91);
});

test('chase completed: game ends mid-over, partial over reported, result text', () => {
  const gs = newGame(match, 1, 2);
  for (let i = 0; i < 12; i += 1) bowl(gs, { runsBat: 1 }); // 12 runs
  bowl(gs, { runsBat: 6 });
  bowl(gs, { runsBat: 6 });
  const fin = bowl(gs, { runsBat: 1 }); // 13 -> chased
  assert.equal(fin.events.gameComplete, true);
  assert.equal(fin.events.overComplete.partial, true);
  assert.equal(fin.events.overComplete.runs, 13);
  assert.equal(gs.result, 'Coastal Kings won by 10 wickets (9 balls left)');
  assert.equal(nextDelivery(gs), null);
});

test('defending side wins by runs; equal scores tie', () => {
  const g1 = newGame(match, 1, 1);
  for (let i = 0; i < 6; i += 1) bowl(g1, { runsBat: 2 });
  for (let i = 0; i < 6; i += 1) bowl(g1, { runsBat: 1 });
  assert.equal(g1.result, 'Deccan Hawks won by 6 runs');

  const g2 = newGame(match, 1, 1);
  for (let i = 0; i < 6; i += 1) bowl(g2, { runsBat: 1 });
  for (let i = 0; i < 6; i += 1) bowl(g2, { runsBat: 1 });
  assert.equal(g2.result, 'Match tied');
});

test('all out ends the innings at 10 wickets', () => {
  const gs = newGame(match, 1, 20);
  let last;
  for (let i = 0; i < 10; i += 1) {
    const c = nextDelivery(gs);
    last = bowl(gs, { wicketKind: 'caught', playerOut: c.batter, fielder: c.fielders[3] });
  }
  assert.equal(last.events.inningsComplete, true);
  assert.equal(currentInnings(gs).wickets, 10);
  assert.equal(nextDelivery(gs).innings, 2);
  assert.equal(inningsCard(gs.innings[0], gs).batting.length, 11);
});

test('batting teams alternate between games', () => {
  assert.equal(newGame(match, 1, 5).battingFirst, 'Deccan Hawks');
  assert.equal(newGame(match, 2, 5).battingFirst, 'Coastal Kings');
});

test('nextOver: the first over that has not started', () => {
  const gs = newGame(match, 3, 5);
  assert.deepEqual(nextOver(gs), { game: 3, innings: 1, over: 0 });
  bowl(gs, { runsBat: 1 });
  assert.deepEqual(nextOver(gs), { game: 3, innings: 1, over: 1 }, 'over 0 has started -> locked');
  for (let i = 0; i < 5; i += 1) bowl(gs, { runsBat: 1 });
  assert.deepEqual(nextOver(gs), { game: 3, innings: 1, over: 1 });
});

test('prediction buckets and points', () => {
  assert.deepEqual(BUCKETS, ['0-5', '6-10', '11+']);
  assert.equal(bucketOf(0), '0-5');
  assert.equal(bucketOf(5), '0-5');
  assert.equal(bucketOf(6), '6-10');
  assert.equal(bucketOf(10), '6-10');
  assert.equal(bucketOf(11), '11+');
  assert.equal(bucketOf(24), '11+');
  assert.equal(predictionPoints('6-10', '6-10'), 10);
  assert.equal(predictionPoints('0-5', '6-10'), 3);
  assert.equal(predictionPoints('11+', '6-10'), 3);
  assert.equal(predictionPoints('0-5', '11+'), 0);
});

test('scorecard shape and result passthrough', () => {
  const gs = newGame(match, 1, 1);
  for (let i = 0; i < 6; i += 1) bowl(gs, { runsBat: 1 });
  const sc = scorecard(gs);
  assert.equal(sc.status, 'live');
  assert.equal(sc.innings[0].runs, 6);
  assert.equal(sc.innings[0].done, true);
  assert.equal(resultText(gs), null);
});
