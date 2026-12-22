// The match engine: owns ball sequencing, persistence, prediction settlement,
// the replay cache, and the always-live demo loop.
//
// Design rules
//  * The database stores FACTS (one row per delivery). Game state is a pure
//    reduction of those rows (cricket.js), cached in memory and rebuilt on boot.
//  * Everything that must be atomic (insert ball + settle predictions) happens
//    in ONE synchronous transaction. Node is single-threaded and node:sqlite is
//    synchronous, so a ball can never be half-applied or interleave with a
//    prediction being accepted.
//  * Broadcast happens immediately after commit, BEFORE any AI work. AI output
//    (commentary, summaries) arrives later as separate messages.

import {
  newGame, nextDelivery, applyDelivery, reduceGame, scorecard, nextOver, bucketOf, inningsCard,
} from './cricket.js';
import { randomDelivery, forcedDelivery } from './simulator.js';
import { tx } from './db.js';
import { mulberry32, HttpError } from './util.js';
import { templateCommentary } from './ai/commentary.js';
import { inningsFactsFromCard, templateSummary } from './ai/summary.js';

const RING_SIZE = 600;

const SEED_MATCHES = [
  { id: 'demo', title: 'Hawks v Kings - Live Demo', teamA: 'Deccan Hawks', teamB: 'Coastal Kings' },
  { id: 'archive-1', title: 'Dynamos v Knights - Full Replay', teamA: 'Delhi Dynamos', teamB: 'Kolkata Knights' },
];

export function createEngine({ db, cfg, hub, bus, commentator, summarizer, log }) {
  const states = new Map(); // matchId -> game state (cricket.js)
  const latest = new Map(); // matchId -> latest seq
  const rings = new Map(); // matchId -> [{ seq, ball, json }]
  const fanned = new Map(); // matchId -> highest seq already pushed to THIS instance's sockets
  const rng = cfg.rngSeed != null ? mulberry32(cfg.rngSeed) : Math.random;
  let timer = null;
  let tickCount = 0;
  const hooks = {}; // { leaderboard(matchId) } - set by the app so the engine does not import prediction code

  const q = {
    match: db.prepare('SELECT * FROM matches WHERE id = ?'),
    matches: db.prepare('SELECT * FROM matches ORDER BY created_at, id'),
    insertMatch: db.prepare('INSERT OR IGNORE INTO matches (id, title, team_a, team_b, overs, created_at) VALUES (?,?,?,?,?,?)'),
    maxSeq: db.prepare('SELECT MAX(seq) AS s FROM balls WHERE match_id = ?'),
    maxGame: db.prepare('SELECT MAX(game) AS g FROM balls WHERE match_id = ?'),
    gameBalls: db.prepare('SELECT * FROM balls WHERE match_id = ? AND game = ? ORDER BY seq'),
    since: db.prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq LIMIT ?'),
    lastBall: db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 1'),
    recent: db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT ?'),
    insertBall: db.prepare(`INSERT OR IGNORE INTO balls
      (match_id, seq, game, innings, over_no, delivery, legal, batter, non_striker, bowler, runs_bat, extras, extra_type,
       wicket_kind, player_out, fielder, free_hit, commentary, commentary_source, score_json, meta_json, ts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    setCommentary: db.prepare('UPDATE balls SET commentary = ?, commentary_source = ? WHERE match_id = ? AND seq = ?'),
    overRuns: db.prepare('SELECT COALESCE(SUM(runs_bat + extras),0) AS runs, COALESCE(SUM(legal),0) AS legal FROM balls WHERE match_id=? AND game=? AND innings=? AND over_no=?'),
    scorePending: db.prepare(`UPDATE predictions SET status='scored', actual_runs=?, actual_bucket=?,
      points = CASE WHEN bucket = ? THEN 10 WHEN bucket = '6-10' OR ? = '6-10' THEN 3 ELSE 0 END
      WHERE match_id=? AND game=? AND innings=? AND over_no=? AND status='pending'`),
    voidPending: db.prepare("UPDATE predictions SET status='void', points=0 WHERE match_id=? AND game=? AND innings=? AND status='pending'"),
    pruneBalls: db.prepare('DELETE FROM balls WHERE match_id = ? AND game <= ?'),
    pruneSummaries: db.prepare('DELETE FROM summaries WHERE match_id = ? AND game <= ?'),
    upsertSummary: db.prepare(`INSERT INTO summaries (match_id, game, innings, summary, highlights, source, ts) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(match_id, game, innings) DO NOTHING`),
    summaries: db.prepare('SELECT * FROM summaries WHERE match_id = ? AND game = ? ORDER BY innings'),
  };

  // ---- row <-> object mapping ------------------------------------------------

  function rowToBall(row) {
    const score = JSON.parse(row.score_json);
    const meta = JSON.parse(row.meta_json);
    return {
      matchId: row.match_id,
      seq: row.seq,
      game: row.game,
      innings: row.innings,
      over: row.over_no,
      ball: score.legalInOver,
      delivery: row.delivery,
      legal: !!row.legal,
      batter: row.batter,
      nonStriker: row.non_striker,
      bowler: row.bowler,
      runs: row.runs_bat,
      extras: row.extras,
      extraType: row.extra_type,
      total: row.runs_bat + row.extras,
      wicket: !!row.wicket_kind,
      dismissal: row.wicket_kind ? { kind: row.wicket_kind, playerOut: row.player_out, fielder: row.fielder } : null,
      freeHit: !!row.free_hit,
      boundary: !row.extra_type && (row.runs_bat === 4 || row.runs_bat === 6) ? row.runs_bat : null,
      commentary: row.commentary,
      commentarySource: row.commentary_source,
      ts: row.ts,
      score,
      event: meta.events,
    };
  }
  const rowToDelivery = (row) => ({
    innings: row.innings,
    over: row.over_no,
    batter: row.batter,
    nonStriker: row.non_striker,
    bowler: row.bowler,
    freeHit: !!row.free_hit,
    legal: !!row.legal,
    runsBat: row.runs_bat,
    extras: row.extras,
    extraType: row.extra_type,
    wicketKind: row.wicket_kind,
    playerOut: row.player_out,
    fielder: row.fielder,
  });

  // ---- matches & state --------------------------------------------------------

  function getMatchRow(id) {
    const r = q.match.get(id);
    return r ? { id: r.id, title: r.title, teamA: r.team_a, teamB: r.team_b, overs: r.overs } : null;
  }
  function requireMatch(id) {
    const m = getMatchRow(id);
    if (!m) throw new HttpError(404, 'match_not_found', `No match with id "${id}"`);
    return m;
  }
  const listMatches = () => q.matches.all().map((r) => ({ id: r.id, title: r.title, teamA: r.team_a, teamB: r.team_b, overs: r.overs }));

  function state(matchId) {
    let gs = states.get(matchId);
    if (gs) return gs;
    const match = requireMatch(matchId);
    const game = q.maxGame.get(matchId).g;
    if (game == null) {
      gs = newGame(match, 1, match.overs);
    } else {
      gs = reduceGame(match, game, match.overs, q.gameBalls.all(matchId, game).map(rowToDelivery));
    }
    states.set(matchId, gs);
    return gs;
  }

  function latestSeq(matchId) {
    let s = latest.get(matchId);
    if (s == null) {
      s = q.maxSeq.get(matchId).s ?? 0;
      latest.set(matchId, s);
    }
    return s;
  }

  // ---- replay cache --------------------------------------------------------------

  function ringFor(matchId) {
    let ring = rings.get(matchId);
    if (!ring) {
      ring = q
        .recent.all(matchId, RING_SIZE)
        .reverse()
        .map((row) => {
          const ball = rowToBall(row);
          return { seq: ball.seq, ball, json: JSON.stringify({ type: 'ball', ...ball }) };
        });
      rings.set(matchId, ring);
    }
    return ring;
  }
  function ringPush(matchId, ball) {
    const ring = ringFor(matchId);
    if (ring.length && ring[ring.length - 1].seq >= ball.seq) return; // ring was (re)built from the database and already has it
    ring.push({ seq: ball.seq, ball, json: JSON.stringify({ type: 'ball', ...ball }) });
    if (ring.length > RING_SIZE) ring.shift();
  }

  /** Balls with seq > since, oldest first. Served from memory when the ring covers the gap. */
  function ballsSince(matchId, since, limit = 2000) {
    const ring = ringFor(matchId);
    if (ring.length && since + 1 >= ring[0].seq) {
      const out = [];
      for (const it of ring) if (it.seq > since && out.length < limit) out.push(it.ball);
      return out;
    }
    return q.since.all(matchId, since, limit).map(rowToBall);
  }
  /** Same, as ready-to-send JSON strings (no re-serialisation per reconnecting client). */
  function jsonSince(matchId, since) {
    const ring = ringFor(matchId);
    if (ring.length && since + 1 >= ring[0].seq) {
      const out = [];
      for (const it of ring) if (it.seq > since) out.push(it.json);
      return out;
    }
    return q.since.all(matchId, since, 5000).map((r) => JSON.stringify({ type: 'ball', ...rowToBall(r) }));
  }
  function lastBall(matchId) {
    const ring = ringFor(matchId);
    if (ring.length) return ring[ring.length - 1].ball;
    const row = q.lastBall.get(matchId);
    return row ? rowToBall(row) : null;
  }

  // ---- persistence (shared by the origin instance and replicas) ---------------------

  /** Atomically insert one ball and settle anything it completes. Returns false if already present. */
  function persistBall(rec) {
    return tx(db, () => {
      const r = q.insertBall.run(
        rec.matchId, rec.seq, rec.game, rec.innings, rec.over, rec.delivery, rec.legal ? 1 : 0, rec.batter, rec.nonStriker, rec.bowler,
        rec.runsBat, rec.extras, rec.extraType, rec.wicketKind, rec.playerOut, rec.fielder, rec.freeHit ? 1 : 0,
        rec.commentary ?? null, rec.commentarySource ?? null, JSON.stringify(rec.score), JSON.stringify({ events: rec.events }), rec.ts,
      );
      if (r.changes === 0) return false;
      const ev = rec.events;
      if (ev.overComplete) {
        const bucket = bucketOf(ev.overComplete.runs);
        q.scorePending.run(ev.overComplete.runs, bucket, bucket, bucket, rec.matchId, rec.game, ev.overComplete.innings, ev.overComplete.over);
      }
      if (ev.inningsComplete) q.voidPending.run(rec.matchId, rec.game, rec.innings);
      if (rec.innings === 1 && rec.over === 0 && rec.delivery === 1 && rec.game > cfg.retentionGames) {
        q.pruneBalls.run(rec.matchId, rec.game - cfg.retentionGames);
        q.pruneSummaries.run(rec.matchId, rec.game - cfg.retentionGames);
        rings.delete(rec.matchId); // rebuilt lazily from what is left
      }
      return true;
    });
  }

  /** In-memory + realtime side effects after a ball is durably stored. */
  function afterCommit(matchId, ball, { origin }) {
    if (ball.seq <= (fanned.get(matchId) ?? 0)) return; // this instance already pushed it (duplicate delivery)
    fanned.set(matchId, ball.seq);
    latest.set(matchId, Math.max(latestSeq(matchId), ball.seq));
    ringPush(matchId, ball);
    const ring = rings.get(matchId);
    const item = ring.findLast((x) => x.seq === ball.seq);
    hub.broadcast(matchId, item ? item.json : JSON.stringify({ type: 'ball', ...ball })); // <- the fan-out, before any AI work
    const ev = ball.event;
    if (ev.overComplete) {
      hub.broadcast(matchId, {
        type: 'over_complete', matchId, game: ball.game, innings: ev.overComplete.innings, over: ev.overComplete.over,
        runs: ev.overComplete.runs, bucket: bucketOf(ev.overComplete.runs),
      });
      hooks.leaderboard?.(matchId);
    }
    if (ev.gameComplete) hub.broadcast(matchId, { type: 'match_end', matchId, game: ball.game, result: ev.result });
    if (origin) {
      scheduleCommentary(matchId, ball);
      if (ev.inningsComplete) scheduleSummary(matchId, ball.game, ball.innings);
    }
  }

  // ---- AI side-channels (never block the feed) ----------------------------------------

  function scheduleCommentary(matchId, ball) {
    commentator.commentate(ball).then(({ text, source }) => {
      applyCommentary(matchId, ball.seq, text, source);
      bus.publish({ t: 'commentary', matchId, seq: ball.seq, text, source });
    });
  }

  function applyCommentary(matchId, seq, text, source) {
    q.setCommentary.run(text, source, matchId, seq);
    const ring = rings.get(matchId);
    const it = ring?.findLast((x) => x.seq === seq);
    if (it) {
      it.ball.commentary = text;
      it.ball.commentarySource = source;
      it.json = JSON.stringify({ type: 'ball', ...it.ball });
    }
    hub.broadcast(matchId, { type: 'commentary', matchId, ballSeq: seq, text, source });
  }

  function summaryCard(matchId, game, innings) {
    const gs = state(matchId);
    if (gs.game !== game) return null;
    const inn = gs.innings[innings - 1];
    return inn ? inningsCard(inn, gs) : null;
  }

  function scheduleSummary(matchId, game, innings) {
    const card = summaryCard(matchId, game, innings);
    if (!card) return;
    const facts = inningsFactsFromCard(card, game);
    summarizer.summarize(facts).then((s) => {
      const row = applySummary({ matchId, game, innings, ...s });
      if (row) bus.publish({ t: 'summary', ...row });
    });
  }

  function applySummary(s) {
    const r = q.upsertSummary.run(s.matchId, s.game, s.innings, s.summary, JSON.stringify(s.highlights), s.source, Date.now());
    if (r.changes === 0) return null;
    hub.broadcast(s.matchId, { type: 'summary', matchId: s.matchId, game: s.game, innings: s.innings, summary: s.summary, highlights: s.highlights, source: s.source });
    return { matchId: s.matchId, game: s.game, innings: s.innings, summary: s.summary, highlights: s.highlights, source: s.source };
  }

  function getSummaries(matchId) {
    const gs = state(matchId);
    return q.summaries.all(matchId, gs.game).map((r) => ({
      game: r.game, innings: r.innings, summary: r.summary, highlights: JSON.parse(r.highlights), source: r.source,
    }));
  }

  // ---- generating balls (origin instance only) --------------------------------------------

  /**
   * Bowl one delivery. `outcome` (admin) forces what happens; otherwise it is random.
   * `seed: true` is used for the pre-recorded archive match: no async AI, templates inline.
   */
  function emitBall(matchId, { outcome = null, seed = false, rngOverride = null } = {}) {
    const match = requireMatch(matchId);
    let gs = state(matchId);
    if (gs.complete) {
      gs = newGame(match, gs.game + 1, match.overs);
      states.set(matchId, gs);
    }
    const ctx = nextDelivery(gs);
    const roll = rngOverride || rng;
    const d = outcome ? forcedDelivery(ctx, outcome, roll) : randomDelivery(ctx, roll, match.overs);
    const delivery = {
      innings: ctx.innings, over: ctx.over, batter: ctx.batter, nonStriker: ctx.nonStriker, bowler: ctx.bowler, freeHit: ctx.freeHit, ...d,
    };
    delivery.legal = delivery.extraType !== 'wide' && delivery.extraType !== 'noball';

    let applied;
    try {
      applied = applyDelivery(gs, delivery);
    } catch (err) {
      states.delete(matchId);
      throw err;
    }
    const rec = {
      matchId, seq: (q.maxSeq.get(matchId).s ?? 0) + 1, game: gs.game, delivery: ctx.delivery, ...delivery,
      score: applied.snapshot, events: applied.events, ts: Date.now(),
    };
    try {
      if (seed) {
        const apiBall = { ...rowToBall({ ...toRow(rec), score_json: JSON.stringify(rec.score), meta_json: JSON.stringify({ events: rec.events }) }) };
        rec.commentary = templateCommentary(apiBall);
        rec.commentarySource = 'template';
      }
      if (!persistBall(rec)) {
        // another writer took this seq (brief split brain): our cache is stale, rebuild from the database
        resetCaches(matchId);
        return null;
      }
    } catch (err) {
      resetCaches(matchId); // cache may be ahead of the database: rebuild from facts next time
      throw err;
    }
    const ball = rowToBall({ ...toRow(rec), score_json: JSON.stringify(rec.score), meta_json: JSON.stringify({ events: rec.events }) });
    if (seed) {
      if (rec.events.inningsComplete) {
        const card = summaryCard(matchId, gs.game, rec.innings);
        if (card) q.upsertSummary.run(matchId, gs.game, rec.innings, ...summaryRow(card, gs.game));
      }
      latest.set(matchId, ball.seq);
      rings.delete(matchId);
      return ball;
    }
    afterCommit(matchId, ball, { origin: true });
    bus.publish({ t: 'ball', rec });
    return ball;
  }

  function summaryRow(card, game) {
    const s = templateSummary(inningsFactsFromCard(card, game));
    return [s.summary, JSON.stringify(s.highlights), 'template', Date.now()];
  }

  const toRow = (rec) => ({
    match_id: rec.matchId, seq: rec.seq, game: rec.game, innings: rec.innings, over_no: rec.over, delivery: rec.delivery,
    legal: rec.legal ? 1 : 0, batter: rec.batter, non_striker: rec.nonStriker, bowler: rec.bowler, runs_bat: rec.runsBat,
    extras: rec.extras, extra_type: rec.extraType, wicket_kind: rec.wicketKind, player_out: rec.playerOut, fielder: rec.fielder,
    free_hit: rec.freeHit ? 1 : 0, commentary: rec.commentary ?? null, commentary_source: rec.commentarySource ?? null, ts: rec.ts,
  });

  /**
   * A ball produced by the leader instance and announced over the bus. The leader already
   * committed it to the shared database, so a follower only refreshes its caches and fans
   * the ball out to ITS connected sockets.
   */
  function applyRemoteBall(rec) {
    states.delete(rec.matchId); // rebuild lazily from the shared facts
    const ball = rowToBall({ ...toRow(rec), score_json: JSON.stringify(rec.score), meta_json: JSON.stringify({ events: rec.events }) });
    afterCommit(rec.matchId, ball, { origin: false });
  }

  /**
   * Admin command. Bowls `balls` deliveries immediately; a forced `outcome` (e.g. {runs: 6})
   * applies to every one of them, otherwise they are random. `reset` starts a fresh game
   * on the next ball. Returns the emitted balls.
   */
  function simulate(matchId, { balls = 1, outcome = null, reset = false } = {}) {
    requireMatch(matchId);
    const n = Math.max(1, Math.min(120, Math.trunc(Number(balls)) || 1));
    if (reset) {
      const gs = state(matchId);
      if (!gs.complete) gs.complete = true; // abandon the current game; next ball opens game+1
    }
    const emitted = [];
    for (let i = 0; i < n; i += 1) emitted.push(emitBall(matchId, { outcome })); // a forced outcome applies to every ball requested
    return emitted;
  }

  // ---- reading --------------------------------------------------------------------------------

  function matchSummary(matchId) {
    const m = requireMatch(matchId);
    const gs = state(matchId);
    const last = lastBall(matchId);
    const looping = matchId === 'demo' && cfg.simulator;
    return {
      id: m.id,
      title: m.title,
      teamA: m.teamA,
      teamB: m.teamB,
      oversPerInnings: m.overs,
      status: looping || !gs.complete ? 'live' : 'completed',
      game: gs.game,
      latestSeq: latestSeq(matchId),
      viewers: hub.count(matchId),
      score: last ? last.score : null,
      result: gs.complete ? gs.result : null,
    };
  }

  function matchState(matchId) {
    const gs = state(matchId);
    const last = lastBall(matchId);
    return {
      game: gs.game,
      status: gs.complete ? 'completed' : 'live',
      result: gs.result,
      latestSeq: latestSeq(matchId),
      score: last ? last.score : null,
      next: nextOver(gs),
      oversPerInnings: gs.oversPerInnings,
    };
  }

  function getScorecard(matchId) {
    return scorecard(state(matchId));
  }

  function resetCaches(matchId) {
    if (matchId) {
      states.delete(matchId);
      latest.delete(matchId);
      rings.delete(matchId);
    } else {
      states.clear();
      latest.clear();
      rings.clear();
    }
  }

  // ---- lifecycle ---------------------------------------------------------------------------------

  function seedMatches({ withHistory = true } = {}) {
    for (const m of SEED_MATCHES) q.insertMatch.run(m.id, m.title, m.teamA, m.teamB, cfg.oversPerInnings, Date.now());
    // a finished game so the match list is not empty and Ask/scorecard work on a completed match.
    // With several instances only the one that wins the claim writes it.
    if (withHistory && !q.maxSeq.get('archive-1').s) {
      const r = mulberry32(20260101);
      for (let i = 0; i < 400 && !state('archive-1').complete; i += 1) emitBall('archive-1', { seed: true, rngOverride: r });
      states.delete('archive-1');
      latest.delete('archive-1');
    }
  }

  function startLoop() {
    if (!cfg.simulator || timer) return;
    timer = setInterval(() => {
      if (!bus.isLeader()) return;
      tickCount += 1;
      try {
        emitBall('demo');
      } catch (err) {
        log.error('simulator tick failed', { error: err.message });
      }
    }, cfg.ballIntervalMs);
    timer.unref?.();
  }
  function stopLoop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    seedMatches, startLoop, stopLoop,
    listMatches, getMatchRow, requireMatch, matchSummary, matchState, getScorecard,
    state, latestSeq, ballsSince, jsonSince, lastBall,
    hooks, resetCaches, emitBall, simulate, applyRemoteBall, applyCommentary, applySummary, getSummaries,
    stats: () => ({ ticks: tickCount, matches: states.size }),
  };
}
