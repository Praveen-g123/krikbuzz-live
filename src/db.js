// SQLite storage (node:sqlite, built into Node 22 - no native dependency to compile).
// The API is synchronous, which keeps hot paths simple and, importantly, makes
// "replay missed balls then join the live room" atomic with respect to the
// event loop: no ball can be inserted between those two steps.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  team_a     TEXT NOT NULL,
  team_b     TEXT NOT NULL,
  overs      INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- One row per delivery. 'seq' is the per-match, strictly increasing cursor
-- clients use to resume after a disconnect.
CREATE TABLE IF NOT EXISTS balls (
  match_id          TEXT    NOT NULL,
  seq               INTEGER NOT NULL,
  game              INTEGER NOT NULL,
  innings           INTEGER NOT NULL,
  over_no           INTEGER NOT NULL,
  delivery          INTEGER NOT NULL,
  legal             INTEGER NOT NULL,
  batter            TEXT    NOT NULL,
  non_striker       TEXT    NOT NULL,
  bowler            TEXT    NOT NULL,
  runs_bat          INTEGER NOT NULL,
  extras            INTEGER NOT NULL,
  extra_type        TEXT,
  wicket_kind       TEXT,
  player_out        TEXT,
  fielder           TEXT,
  free_hit          INTEGER NOT NULL DEFAULT 0,
  commentary        TEXT,
  commentary_source TEXT,
  score_json        TEXT    NOT NULL,
  meta_json         TEXT    NOT NULL,
  ts                INTEGER NOT NULL,
  PRIMARY KEY (match_id, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS balls_game ON balls (match_id, game, innings, over_no);

CREATE TABLE IF NOT EXISTS predictions (
  id            TEXT PRIMARY KEY,
  match_id      TEXT NOT NULL,
  game          INTEGER NOT NULL,
  innings       INTEGER NOT NULL,
  over_no       INTEGER NOT NULL,
  user_id       TEXT NOT NULL,
  bucket        TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','scored','void')),
  points        INTEGER,
  actual_runs   INTEGER,
  actual_bucket TEXT,
  created_at    INTEGER NOT NULL,
  -- one prediction per fan per over, enforced by the database itself
  UNIQUE (match_id, game, innings, over_no, user_id)
);
CREATE INDEX IF NOT EXISTS predictions_lb ON predictions (match_id, user_id);
CREATE INDEX IF NOT EXISTS predictions_over ON predictions (match_id, game, innings, over_no, status);

CREATE TABLE IF NOT EXISTS chat (
  id        TEXT PRIMARY KEY,
  match_id  TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  user_name TEXT NOT NULL,
  text      TEXT NOT NULL,
  ts        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_match ON chat (match_id, ts);

CREATE TABLE IF NOT EXISTS summaries (
  match_id   TEXT NOT NULL,
  game       INTEGER NOT NULL,
  innings    INTEGER NOT NULL,
  summary    TEXT NOT NULL,
  highlights TEXT NOT NULL,
  source     TEXT NOT NULL,
  ts         INTEGER NOT NULL,
  PRIMARY KEY (match_id, game, innings)
);
`;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  return db;
}

/** Run fn inside a transaction; rolls back on any throw. Never nest. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw err;
  }
}

export function isUniqueViolation(err) {
  return /UNIQUE constraint failed|constraint failed: UNIQUE/i.test(err?.message || '') || err?.errcode === 2067 || err?.errcode === 1555;
}
