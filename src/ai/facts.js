// Build a compact, fully-derived "facts pack" for a game. Everything the Ask
// feature may say comes from this object - it is both the LLM's only context
// and the source of the deterministic answers.

import { scorecard } from '../cricket.js';
import { getSquad } from '../squads.js';

export function buildFacts(gs, match) {
  const sc = scorecard(gs);
  const players = new Set();
  for (const team of [match.teamA, match.teamB]) for (const n of getSquad(team).batters) players.add(n);

  const batters = [];
  const bowlers = [];
  for (const inn of sc.innings) {
    for (const b of inn.batting) batters.push({ ...b, team: inn.battingTeam, innings: inn.innings });
    for (const b of inn.bowling) bowlers.push({ ...b, team: inn.bowlingTeam, innings: inn.innings });
  }

  const topScorer = [...batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const topWicketTaker = [...bowlers].filter((b) => b.wickets > 0).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0] || null;
  const mostSixes = [...batters].filter((b) => b.sixes > 0).sort((a, b) => b.sixes - a.sixes || b.runs - a.runs)[0] || null;
  const mostFours = [...batters].filter((b) => b.fours > 0).sort((a, b) => b.fours - a.fours || b.runs - a.runs)[0] || null;

  const innings = sc.innings.map((i) => ({
    innings: i.innings,
    battingTeam: i.battingTeam,
    bowlingTeam: i.bowlingTeam,
    runs: i.runs,
    wickets: i.wickets,
    overs: i.oversText,
    legalBalls: i.legalBalls,
    runRate: i.runRate,
    finished: i.done,
    target: i.target ?? null,
    runsNeeded: i.runsNeeded ?? null,
    ballsLeft: i.ballsLeft ?? null,
    requiredRate: i.requiredRate ?? null,
    fours: i.fours,
    sixes: i.sixes,
    extras: i.extras,
    batting: i.batting.map(({ name, runs, balls, fours, sixes, strikeRate, status, how, atCrease, onStrike }) => ({
      name, runs, balls, fours, sixes, strikeRate, status, how, atCrease, onStrike,
    })),
    bowling: i.bowling.map(({ name, overs, maidens, runs, wickets, economy }) => ({ name, overs, maidens, runs, wickets, economy })),
    fallOfWickets: i.fallOfWickets,
    yetToBat: i.yetToBat,
  }));

  const lastInnings = innings[innings.length - 1];
  const lastWicketInn = [...innings].reverse().find((i) => i.fallOfWickets.length > 0);
  let lastWicket = null;
  if (lastWicketInn) {
    const f = lastWicketInn.fallOfWickets[lastWicketInn.fallOfWickets.length - 1];
    const card = lastWicketInn.batting.find((b) => b.name === f.player);
    lastWicket = {
      innings: lastWicketInn.innings,
      team: lastWicketInn.battingTeam,
      player: f.player,
      how: card?.how ?? null,
      runsScored: card?.runs ?? null,
      ballsFaced: card?.balls ?? null,
      teamScore: `${f.runs}/${f.wicket}`,
      overs: f.overs,
      wicketNumber: f.wicket,
    };
  }

  const live = !gs.complete;
  const curInn = gs.innings[gs.innings.length - 1];
  const current = lastInnings
    ? {
        innings: lastInnings.innings,
        battingTeam: lastInnings.battingTeam,
        bowlingTeam: lastInnings.bowlingTeam,
        bowler: live && !curInn.done ? curInn.bowlPool[curInn.over % curInn.bowlPool.length] : null,
        atCrease: lastInnings.batting.filter((b) => b.atCrease).map((b) => ({ name: b.name, runs: b.runs, balls: b.balls, onStrike: b.onStrike })),
      }
    : null;

  return {
    match: {
      title: match.title,
      teams: [match.teamA, match.teamB],
      game: gs.game,
      status: live ? 'live' : 'completed',
      result: gs.result,
      oversPerInnings: gs.oversPerInnings,
    },
    innings,
    current,
    lastWicket,
    topScorer: topScorer && topScorer.runs > 0 ? pickBat(topScorer) : null,
    topWicketTaker: topWicketTaker ? pickBowl(topWicketTaker) : null,
    mostSixes: mostSixes ? pickBat(mostSixes) : null,
    mostFours: mostFours ? pickBat(mostFours) : null,
    totals: {
      fours: innings.reduce((s, i) => s + i.fours, 0),
      sixes: innings.reduce((s, i) => s + i.sixes, 0),
      wickets: innings.reduce((s, i) => s + i.wickets, 0),
      runs: innings.reduce((s, i) => s + i.runs, 0),
    },
    _players: [...players], // for name resolution; stripped before sending to the LLM
  };
}

const pickBat = (b) => ({ name: b.name, team: b.team, innings: b.innings, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, strikeRate: b.strikeRate, status: b.status });
const pickBowl = (b) => ({ name: b.name, team: b.team, innings: b.innings, overs: b.overs, runs: b.runs, wickets: b.wickets, economy: b.economy });

/** The version of the facts that goes into a prompt. */
export function promptFacts(facts) {
  const { _players, ...rest } = facts;
  return rest;
}
