# Architecture

Krikbuzz Live is one Node 22 process with no npm dependencies: HTTP API, a hand-written WebSocket server, a SQLite store and an optional Redis bus for several instances.

## Diagram

```
                      +--------------------------- one instance ---------------------------+
 browser (PWA)        |                                                                    |
 ┌────────────┐  HTTP |  http.js Router ── auth.js (scrypt, HS256 JWT, role from DB)       |
 │ feed       │──────▶|        │                                                           |
 │ scorecard  │       |        ├─ predictions.js  chat.js  ai/ask.js  ai/summary.js        |
 │ predict    │  WS   |        │                                                           |
 │ chat / Ask │◀═════▶|  ws.js ── hub.js (rooms per match, pre-encoded frames)             |
 └────────────┘ since |        ▲                                                           |
   localStorage       |        │ broadcast                                                 |
   (offline card)     |  engine.js: simulate → persistBall (SQLite tx) → afterCommit       |
                      |        │         │                         │                       |
                      |        │         │                         └─ ai/commentary.js     |
                      |        │         ▼                            (async, grounded)    |
                      |        │   SQLite (WAL): users matches balls predictions chat      |
                      |        ▼                                                           |
                      |  bus.js (local)  or  redis-bus.js ───────────────┐                 |
                      +--------------------------------------------------│-----------------+
                                                                         ▼
                                          Redis: pub/sub channel per match, leader lease,
                                          shared rate-limit scripts, admin RPC channel
                                                                         ▲
                      +------------------ second instance ---------------│-----------------+
                      |  same code: follows the leader's balls, serves its own sockets      |
                      +---------------------------------------------------------------------+
```

## Data model (SQLite)

| Table | Key | Purpose |
|---|---|---|
| `users` | id, unique email | email, scrypt hash, role (`fan` or `admin`) |
| `matches` | id (`demo` is always live) | teams, status, innings, overs setting |
| `balls` | PK `(match_id, seq)` | one row per delivery: innings, over, ball, batter, bowler, runs, extras, wicket, legal flag, timestamp |
| `predictions` | UNIQUE `(match_id, user_id, innings, over)` | bucket (`0-5`, `6-10`, `11+`), points, scored flag |
| `chat` | id | match, user, text, time |
| `summaries` | `(match_id, innings)` | the 3-highlight AI recap |

The scoreboard is never stored. It is a pure reduction of the `balls` rows (`src/cricket.js`), so a replay, a restart and a second instance all produce the same numbers.

## Key flows

**A ball.** The leader generates a delivery. One SQLite transaction stores the ball and, if it ends the over, scores that over's predictions. After commit the ball is broadcast with `commentary: null`, so the AI can never delay the feed. Commentary arrives a moment later as its own message.

**Reconnect.** The client keeps `lastSeq`, advanced only after a ball is applied. It reconnects to `/ws?matchId=&since=lastSeq`. The server replays every ball above `since` (from a ring buffer of the last 600 frames, else from SQLite) and joins the room in the same synchronous turn, so no ball falls between replay and live.

**Prediction lock.** The first delivery of an over, even a wide, locks it. The UNIQUE index gives one pick per fan per over even under concurrent requests.

**AI grounding.** The model only sees JSON facts built from the balls table. Common questions are answered by rules from the scorecard. LLM output is checked: every number, player name and stat word must appear in the facts, otherwise it is replaced by a template or an honest "I can't tell from this match". Out-of-scope questions are refused before reaching the model.

**Scale out (G1).** One instance holds a Redis lease (`SET NX PX`, renewed by Lua) and bowls the balls; every instance relays them to its own sockets. Rate limits are shared through Redis. Admin commands on a follower are forwarded to the leader. If Redis is down, each instance degrades to local mode.

## Trade-offs

| Choice | Why | Cost |
|---|---|---|
| No npm dependencies (own WebSocket, RESP client) | nothing to install, smaller attack surface, every line is explainable | more code to maintain than using `ws` and `ioredis` |
| SQLite in WAL mode | zero setup, transactions give exactly-once scoring | shared by processes on one host only; swap `db.js` for Postgres to span hosts |
| Facts-only data model | replay and recovery are trivial and consistent | scoreboard is recomputed; cached per match |
| Full ball frame (about 970 bytes) | simple, self-contained clients | a delta format (about 120 bytes) would cut bandwidth about 8x at scale |
| Commentary sent after the ball | AI latency or failure never touches the live feed | commentary appears slightly later |
| Per-IP limits generous, login limit per account | many Indian mobile users share one carrier IP | a single account is the unit for brute-force protection |
| Plain ES modules and strict CSP | no build step, no inline script, no `innerHTML` | no framework conveniences |

## What breaks first at 100,000 fans

The single-threaded fan-out loop on one instance (about 10 µs per socket, so about 1 s per ball). Then chat broadcast and write volume, reconnect herds after a deploy, and the LLM quota. Mitigations: shard fans across instances through the Redis bus (built), send delta frames, shard chat rooms, move to Postgres and put a CDN in front of static files. Measured numbers are in `docs/WALKTHROUGH.md`.
