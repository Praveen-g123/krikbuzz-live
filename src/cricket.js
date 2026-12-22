// Pure cricket scoring logic. No I/O, no clocks, no randomness.
//
// The database stores only FACTS (one row per delivery). Every number a fan
// sees - runs, wickets, overs, run rate, scorecards, AI answers - is derived
// from those facts by the reducer in this file. One source of truth means the
// scoreboard cannot drift from the ball-by-ball feed.

import { round1, round2 } from './util.js';
import { getSquad } from './squads.js';

export const BUCKETS = ['0-5', '6-10', '11+'];
export const MAX_WICKETS = 10;
export const EXTRA_TYPES = ['wide', 'noball', 'bye', 'legbye'];
export const WICKET_KINDS = ['bowled', 'caught', 'lbw', 'stumped', 'run out', 'hit wicket'];

// ---- small formatting helpers ----------------------------------------------

/** Overs are counted in LEGAL balls only: 14 legal balls -> "2.2". */
export const oversText = (legalBalls) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
export const oversNum = (legalBalls) => Number(oversText(legalBalls));
export const runRate = (runs, legalBalls) => (legalBalls > 0 ? round2((runs * 6) / legalBalls) : 0);
export const strikeRate = (runs, balls) => (balls > 0 ? round1((runs * 100) / balls) : 0);
export const economy = (runs, legalBalls) => (legalBalls > 0 ? round2((runs * 6) / legalBalls) : 0);

export function bucketOf(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/** 10 points for the right bucket, 3 for an adjacent bucket, otherwise 0. */
export function predictionPoints(predicted, actual) {
  if (predicted === actual) return 10;
  return Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual)) === 1 ? 3 : 0;
}

/** Compact symbol for the "this over" strip: 0 1 2 4 6 W Wd Nb B1 Lb1 */
export function ballSymbol(b) {
  if (b.wicketKind) return 'W';
  if (b.extraType === 'wide') return b.extras > 1 ? `Wd${b.extras}` : 'Wd';
  if (b.extraType === 'noball') return b.runsBat > 0 ? `Nb${b.runsBat}` : 'Nb';
  if (b.extraType === 'bye') return `B${b.extras}`;
  if (b.extraType === 'legbye') return `Lb${b.extras}`;
  return String(b.runsBat);
}

/** Runs the batters physically ran (decides strike rotation). */
function runsRun(b) {
  if (b.extraType === 'wide') return Math.max(0, b.extras - 1);
  if (b.extraType === 'noball') return b.runsBat;
  if (b.extraType) return b.extras; // bye / leg bye
  return b.runsBat;
}

// ---- game / innings construction ---------------------------------------------

export function newInnings(number, battingTeam, bowlingTeam) {
  const bat = getSquad(battingTeam);
  const bowl = getSquad(bowlingTeam);
  const inn = {
    number,
    battingTeam,
    bowlingTeam,
    order: bat.batters.slice(),
    bowlPool: bowl.bowlers.slice(),
    fielders: bowl.batters.slice(),
    keeper: bowl.keeper,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    extras: { wide: 0, noball: 0, bye: 0, legbye: 0 },
    batters: {},
    bowlers: {},
    striker: bat.batters[0],
    nonStriker: bat.batters[1],
    nextIdx: 2,
    fow: [],
    over: 0, // index of the over currently being bowled (0-based)
    legalInOver: 0,
    deliveryInOver: 0,
    overRuns: 0,
    overConceded: 0,
    overBalls: [],
    freeHit: false,
    done: false,
  };
  ensureBatter(inn, inn.striker);
  ensureBatter(inn, inn.nonStriker);
  return inn;
}

export function newGame(match, game, oversPerInnings) {
  // Teams alternate who bats first so the loop has variety.
  const [first, second] = game % 2 === 1 ? [match.teamA, match.teamB] : [match.teamB, match.teamA];
  return {
    matchId: match.id,
    game,
    teams: { a: match.teamA, b: match.teamB },
    battingFirst: first,
    battingSecond: second,
    oversPerInnings,
    innings: [newInnings(1, first, second)],
    complete: false,
    result: null,
    seq: 0,
  };
}

function ensureBatter(inn, name) {
  if (!inn.batters[name]) {
    inn.batters[name] = { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, how: null };
  }
  return inn.batters[name];
}
function ensureBowler(inn, name) {
  if (!inn.bowlers[name]) {
    inn.bowlers[name] = { name, legalBalls: 0, runs: 0, wickets: 0, maidens: 0, wides: 0, noballs: 0 };
  }
  return inn.bowlers[name];
}

export function currentInnings(gs) {
  return gs.innings[gs.innings.length - 1];
}

export function targetOf(gs) {
  return gs.innings[0].runs + 1;
}

/** Start innings 2 once innings 1 is over (called lazily before the next delivery). */
export function ensureInningsFor(gs, number) {
  while (gs.innings.length < number) {
    gs.innings.push(newInnings(gs.innings.length + 1, gs.battingSecond, gs.battingFirst));
  }
  return gs.innings[number - 1];
}

/**
 * Who will face / bowl the next delivery. Does not mutate except to open
 * innings 2 when innings 1 has finished.
 */
export function nextDelivery(gs) {
  if (gs.complete) return null;
  let inn = currentInnings(gs);
  if (inn.done) inn = ensureInningsFor(gs, inn.number + 1);
  return {
    innings: inn.number,
    over: inn.over,
    delivery: inn.deliveryInOver + 1,
    batter: inn.striker,
    nonStriker: inn.nonStriker,
    bowler: inn.bowlPool[inn.over % inn.bowlPool.length],
    freeHit: inn.freeHit,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    wickets: inn.wickets,
    runs: inn.runs,
    legalBalls: inn.legalBalls,
    target: inn.number === 2 ? targetOf(gs) : null,
    fielders: inn.fielders,
    keeper: inn.keeper,
  };
}

// ---- the reducer -------------------------------------------------------------

function dismissalText(w, bowler, keeper) {
  switch (w.kind) {
    case 'bowled': return `b ${bowler}`;
    case 'lbw': return `lbw b ${bowler}`;
    case 'caught': return w.fielder === bowler ? `c & b ${bowler}` : `c ${w.fielder} b ${bowler}`;
    case 'stumped': return `st ${w.fielder || keeper} b ${bowler}`;
    case 'hit wicket': return `hit wicket b ${bowler}`;
    case 'run out': return `run out (${w.fielder || 'direct hit'})`;
    default: return w.kind;
  }
}

/**
 * Apply one delivery. `ball` carries the facts:
 *   innings, over, batter, nonStriker, bowler, runsBat, extras, extraType,
 *   wicketKind, playerOut, fielder, legal
 * Mutates `gs`; returns { snapshot, events } where events describes anything
 * that finished because of this ball (over / innings / game).
 */
export function applyDelivery(gs, ball) {
  const inn = ensureInningsFor(gs, ball.innings);
  const total = ball.runsBat + ball.extras;
  const legal = ball.extraType !== 'wide' && ball.extraType !== 'noball';
  const overOfBall = inn.over;

  inn.runs += total;
  if (ball.extraType) inn.extras[ball.extraType] += ball.extras;

  // batter: balls faced = every delivery except wides
  const bt = ensureBatter(inn, ball.batter);
  if (ball.extraType !== 'wide') bt.balls += 1;
  bt.runs += ball.runsBat;
  if (ball.runsBat === 4) bt.fours += 1;
  if (ball.runsBat === 6) bt.sixes += 1;

  // bowler: byes and leg byes are not charged to the bowler
  const bw = ensureBowler(inn, ball.bowler);
  const charged = ball.runsBat + (ball.extraType === 'wide' || ball.extraType === 'noball' ? ball.extras : 0);
  bw.runs += charged;
  inn.overConceded += charged;
  if (ball.extraType === 'wide') bw.wides += ball.extras;
  if (ball.extraType === 'noball') bw.noballs += 1;
  if (legal) {
    bw.legalBalls += 1;
    inn.legalBalls += 1;
    inn.legalInOver += 1;
  }
  inn.deliveryInOver += 1;
  inn.overRuns += total;
  inn.overBalls.push(ballSymbol(ball));

  // wicket
  if (ball.wicketKind) {
    const out = ensureBatter(inn, ball.playerOut);
    out.out = true;
    out.how = dismissalText({ kind: ball.wicketKind, fielder: ball.fielder }, ball.bowler, inn.keeper);
    inn.wickets += 1;
    if (ball.wicketKind !== 'run out') bw.wickets += 1; // run outs are not credited to the bowler
    inn.fow.push({ wicket: inn.wickets, runs: inn.runs, overs: oversText(inn.legalBalls), player: ball.playerOut });
    const replacement = inn.nextIdx < inn.order.length && inn.wickets < MAX_WICKETS ? inn.order[inn.nextIdx++] : null;
    if (replacement) ensureBatter(inn, replacement);
    if (ball.playerOut === inn.striker) inn.striker = replacement;
    else inn.nonStriker = replacement;
  }

  // strike rotation
  const swap = () => {
    [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
  };
  if (runsRun(ball) % 2 === 1) swap();

  // free hit: granted by a no-ball, kept through wides, consumed by a fair delivery
  if (ball.extraType === 'noball') inn.freeHit = true;
  else if (!(ball.freeHit && ball.extraType === 'wide')) inn.freeHit = false;

  // ---- snapshot of the scoreboard AFTER this ball (what fans see) ----
  const snapshot = {
    innings: inn.number,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs: oversNum(inn.legalBalls),
    oversText: oversText(inn.legalBalls),
    runRate: runRate(inn.runs, inn.legalBalls),
    thisOver: inn.overBalls.slice(),
    over: overOfBall,
    legalInOver: inn.legalInOver, // legal balls bowled in this over, including this one (0-6)
    target: null,
    runsNeeded: null,
    ballsLeft: null,
    requiredRate: null,
    striker: null,
    nonStriker: null,
    bowler: ball.bowler,
  };
  if (inn.number === 2) {
    const target = targetOf(gs);
    const ballsLeft = gs.oversPerInnings * 6 - inn.legalBalls;
    const needed = Math.max(0, target - inn.runs);
    snapshot.target = target;
    snapshot.runsNeeded = needed;
    snapshot.ballsLeft = ballsLeft;
    snapshot.requiredRate = ballsLeft > 0 ? round2((needed * 6) / ballsLeft) : null;
  }

  // ---- what finished because of this ball ----
  const events = { overComplete: null, inningsComplete: false, gameComplete: false, result: null };
  let overFinished = false;
  if (legal && inn.legalInOver === 6) {
    overFinished = true;
    if (inn.overConceded === 0 && inn.deliveryInOver === 6) {
      // a maiden: six legal balls, nothing conceded by the bowler
      bw.maidens += 1;
    }
  }

  const allOut = inn.wickets >= MAX_WICKETS;
  const oversDone = inn.legalBalls >= gs.oversPerInnings * 6;
  const chased = inn.number === 2 && inn.runs >= targetOf(gs);
  if (allOut || oversDone || chased) {
    inn.done = true;
    events.inningsComplete = true;
    if (inn.number === 2) {
      gs.complete = true;
      gs.result = resultText(gs);
      events.gameComplete = true;
      events.result = gs.result;
    }
  }

  if (overFinished || (events.inningsComplete && inn.deliveryInOver > 0)) {
    events.overComplete = {
      innings: inn.number,
      over: overOfBall,
      runs: inn.overRuns,
      partial: !overFinished,
    };
  }

  if (overFinished) {
    swap(); // batters change ends at the end of an over
    inn.over += 1;
    inn.legalInOver = 0;
    inn.deliveryInOver = 0;
    inn.overRuns = 0;
    inn.overConceded = 0;
    inn.overBalls = [];
  }

  // keep the on-strike pair in the snapshot consistent with the state after the roll-over
  snapshot.striker = inn.striker;
  snapshot.nonStriker = inn.nonStriker;
  // the pair at the crease with their scores, and the bowler's figures: the scoreboard needs no extra request
  snapshot.crease = [inn.striker, inn.nonStriker]
    .map((name, i) => (name ? { name, runs: inn.batters[name].runs, balls: inn.batters[name].balls, onStrike: i === 0 } : null))
    .filter(Boolean);
  snapshot.bowlerFigures = { overs: oversText(bw.legalBalls), runs: bw.runs, wickets: bw.wickets };
  gs.seq += 1;
  return { snapshot, events };
}

export function resultText(gs) {
  const [a, b] = gs.innings;
  if (!b) return null;
  const target = a.runs + 1;
  if (b.runs >= target) {
    const wl = MAX_WICKETS - b.wickets;
    const bl = gs.oversPerInnings * 6 - b.legalBalls;
    return `${b.battingTeam} won by ${wl} wicket${wl === 1 ? '' : 's'} (${bl} ball${bl === 1 ? '' : 's'} left)`;
  }
  if (b.runs === a.runs) return 'Match tied';
  const diff = a.runs - b.runs;
  return `${a.battingTeam} won by ${diff} run${diff === 1 ? '' : 's'}`;
}

/** Rebuild a game purely from stored ball rows (used on boot and for queries). */
export function reduceGame(match, game, oversPerInnings, balls) {
  const gs = newGame(match, game, oversPerInnings);
  for (const b of balls) applyDelivery(gs, b);
  return gs;
}

// ---- scorecards ---------------------------------------------------------------

export function inningsCard(inn, gs) {
  const batting = inn.order
    .filter((n) => inn.batters[n])
    .map((n) => {
      const b = inn.batters[n];
      const atCrease = !b.out && (n === inn.striker || n === inn.nonStriker) && !inn.done;
      return {
        name: b.name,
        runs: b.runs,
        balls: b.balls,
        fours: b.fours,
        sixes: b.sixes,
        strikeRate: strikeRate(b.runs, b.balls),
        status: b.out ? 'out' : 'not out',
        how: b.out ? b.how : null,
        onStrike: atCrease && n === inn.striker,
        atCrease,
      };
    });
  const yetToBat = inn.order.filter((n) => !inn.batters[n]);
  const bowling = Object.values(inn.bowlers).map((b) => ({
    name: b.name,
    overs: oversText(b.legalBalls),
    legalBalls: b.legalBalls,
    maidens: b.maidens,
    runs: b.runs,
    wickets: b.wickets,
    economy: economy(b.runs, b.legalBalls),
    wides: b.wides,
    noBalls: b.noballs,
  }));
  const extrasTotal = inn.extras.wide + inn.extras.noball + inn.extras.bye + inn.extras.legbye;
  const fours = Object.values(inn.batters).reduce((s, b) => s + b.fours, 0);
  const sixes = Object.values(inn.batters).reduce((s, b) => s + b.sixes, 0);
  const card = {
    innings: inn.number,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs: oversNum(inn.legalBalls),
    oversText: oversText(inn.legalBalls),
    runRate: runRate(inn.runs, inn.legalBalls),
    done: inn.done,
    batting,
    yetToBat,
    bowling,
    extras: {
      total: extrasTotal,
      wides: inn.extras.wide,
      noBalls: inn.extras.noball,
      byes: inn.extras.bye,
      legByes: inn.extras.legbye,
    },
    fallOfWickets: inn.fow,
    fours,
    sixes,
    thisOver: inn.overBalls.slice(),
  };
  if (inn.number === 2 && gs) {
    const target = targetOf(gs);
    const ballsLeft = gs.oversPerInnings * 6 - inn.legalBalls;
    card.target = target;
    card.runsNeeded = Math.max(0, target - inn.runs);
    card.ballsLeft = ballsLeft;
    card.requiredRate = ballsLeft > 0 ? round2((Math.max(0, target - inn.runs) * 6) / ballsLeft) : null;
  }
  return card;
}

export function scorecard(gs) {
  return {
    matchId: gs.matchId,
    game: gs.game,
    status: gs.complete ? 'completed' : 'live',
    result: gs.result,
    oversPerInnings: gs.oversPerInnings,
    innings: gs.innings.map((i) => inningsCard(i, gs)),
  };
}

/**
 * The next over a fan could still predict (first one that has not started),
 * plus the overs after it. Predictions lock the moment an over's first ball is bowled.
 */
export function nextOver(gs) {
  if (gs.complete) return { game: gs.game + 1, innings: 1, over: 0, newGame: true };
  const inn = currentInnings(gs);
  if (inn.done) {
    // between innings: innings 2 over 0 is next
    return { game: gs.game, innings: inn.number + 1, over: 0 };
  }
  const startedCurrent = inn.deliveryInOver > 0;
  const over = startedCurrent ? inn.over + 1 : inn.over;
  if (over >= gs.oversPerInnings) {
    return inn.number === 1 ? { game: gs.game, innings: 2, over: 0 } : null;
  }
  return { game: gs.game, innings: inn.number, over };
}
