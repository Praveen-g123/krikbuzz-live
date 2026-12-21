// Predictions and the leaderboard.
//
// Rules (M4)
//  * A fan predicts the runs bucket (0-5, 6-10, 11+) for an over that has not started.
//  * The over LOCKS when its first delivery is bowled. The check reads the same
//    in-memory game state the ball pipeline mutates, in the same synchronous
//    tick as the INSERT, so there is no window between "still open" and "saved".
//  * One prediction per fan per over - enforced by a UNIQUE index, not by app code,
//    so even a flood of parallel requests cannot create two rows.
//  * Scoring happens inside the transaction that stores the over's last ball
//    (engine.persistBall): 10 for the right bucket, 3 for an adjacent one.

import { BUCKETS, nextOver } from './cricket.js';
import { HttpError, uid } from './util.js';
import { isUniqueViolation } from './db.js';

export function createPredictions({ db, engine, hub }) {
  const q = {
    insert: db.prepare(`INSERT INTO predictions (id, match_id, game, innings, over_no, user_id, bucket, created_at) VALUES (?,?,?,?,?,?,?,?)`),
    mine: db.prepare(`SELECT game, innings, over_no AS over, bucket, status, points, actual_runs AS actualRuns, actual_bucket AS actualBucket
      FROM predictions WHERE match_id = ? AND user_id = ? AND game = ? ORDER BY innings, over_no`),
    board: db.prepare(`SELECT p.user_id AS userId, u.name AS name,
        COALESCE(SUM(p.points), 0) AS points,
        SUM(CASE WHEN p.status = 'scored' THEN 1 ELSE 0 END) AS scored,
        SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS correct,
        COUNT(*) AS predictions
      FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ?
      GROUP BY p.user_id
      ORDER BY points DESC, correct DESC, predictions DESC, name ASC, userId ASC`),
  };

  /** The over a fan can predict next, in the game that is (or is about to be) current. */
  function openOver(matchId) {
    const gs = engine.state(matchId);
    const next = nextOver(gs);
    const m = engine.requireMatch(matchId);
    if (!next) return { open: false, game: gs.game, oversPerInnings: m.overs };
    return { open: true, game: next.game, innings: next.innings, over: next.over, oversPerInnings: m.overs, newGame: !!next.newGame };
  }

  /** Is (innings, over) still in the future for the game it would belong to? */
  function classify(matchId, innings, over) {
    const gs = engine.state(matchId);
    const m = engine.requireMatch(matchId);
    const next = nextOver(gs);
    const game = next ? next.game : gs.game;
    if (!Number.isInteger(innings) || innings < 1 || innings > 2) return { error: [400, 'invalid_innings', 'innings must be 1 or 2'] };
    if (!Number.isInteger(over) || over < 0 || over >= m.overs) {
      return { error: [400, 'invalid_over', `over must be an integer from 0 to ${m.overs - 1} (overs are numbered from 0: over 0 is the first over)`] };
    }
    if (!next) return { error: [409, 'over_locked', 'This game has no overs left to predict'] };
    const open = innings > next.innings || (innings === next.innings && over >= next.over);
    if (!open) return { error: [409, 'over_locked', `Over ${over} of innings ${innings} has already started, so predictions are locked`] };
    return { game };
  }

  function create(matchId, user, body) {
    const innings = Number(body.innings);
    const over = Number(body.over);
    const bucket = typeof body.bucket === 'string' ? body.bucket.trim().replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, '') : body.bucket;
    if (!BUCKETS.includes(bucket)) throw new HttpError(400, 'invalid_bucket', `bucket must be one of ${BUCKETS.join(', ')}`);
    const c = classify(matchId, innings, over);
    if (c.error) throw new HttpError(...c.error);
    try {
      q.insert.run(uid(), matchId, c.game, innings, over, user.id, bucket, Date.now());
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, 'already_predicted', 'You have already predicted this over');
      throw err;
    }
    return { matchId, game: c.game, innings, over, bucket, status: 'pending', points: null };
  }

  function mine(matchId, user) {
    const gs = engine.state(matchId);
    const next = nextOver(gs);
    const game = next ? next.game : gs.game;
    const current = q.mine.all(matchId, user.id, gs.game);
    const upcoming = game !== gs.game ? q.mine.all(matchId, user.id, game) : [];
    return { game, predictions: [...current, ...upcoming] };
  }

  let cache = new Map(); // matchId -> { at, rows }
  function rows(matchId) {
    const hit = cache.get(matchId);
    const now = Date.now();
    if (hit && now - hit.at < 1000) return hit.rows; // 1s cache: a burst of leaderboard polls costs one query
    const all = q.board.all(matchId).map((r) => ({ ...r, points: Number(r.points), scored: Number(r.scored), correct: Number(r.correct), predictions: Number(r.predictions) }));
    // competition ranking: equal points and correct picks share a rank
    let rank = 0;
    let prev = null;
    all.forEach((r, i) => {
      if (!prev || prev.points !== r.points || prev.correct !== r.correct) rank = i + 1;
      r.rank = rank;
      prev = r;
    });
    cache.set(matchId, { at: now, rows: all });
    return all;
  }

  function leaderboard(matchId, { limit = 50, userId = null } = {}) {
    engine.requireMatch(matchId);
    const all = rows(matchId);
    const top = all.slice(0, Math.min(200, Math.max(1, limit)));
    const me = userId ? all.find((r) => r.userId === userId) || null : null;
    return { matchId, leaderboard: top, total: all.length, me };
  }

  /** Called by the engine when an over finishes (and by replicas on the bus). */
  function broadcastLeaderboard(matchId) {
    cache.delete(matchId);
    hub.broadcast(matchId, { type: 'leaderboard', matchId, leaderboard: rows(matchId).slice(0, 10), total: rows(matchId).length });
  }

  return { openOver, create, mine, leaderboard, broadcastLeaderboard, invalidate: (id) => cache.delete(id) };
}
