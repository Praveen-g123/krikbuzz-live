# Krikbuzz Live

A real-time cricket match centre for fans on phones. Every ball is sequenced, stored and pushed to every connected fan in milliseconds. A fan who loses network resumes from the exact ball they last saw. Around the live score sit AI commentary, over-by-over predictions with a live leaderboard, fan chat with moderation, and "Ask the match", which answers only from recorded data.

* **Zero npm dependencies.** Node 22+ only (built-in `node:sqlite`, `node:crypto`, `node:http`, native WebSocket client in tests). The WebSocket server, JWT, password hashing, Redis client and rate limiter are all in `src/`, so there is nothing to install and nothing to audit but this repo.
* **Always live.** A demo match with id `demo` is bowled by a built-in simulator, one ball every 2.5 seconds, looping forever.
* **75 automated tests**, including a 50-client realtime test, reconnect replay, prediction locking, chat moderation, grounded-AI rejection, and a two-instance Redis cluster.

## Run it

```bash
node -v          # 22.13 or newer
npm start        # http://localhost:3000
npm test         # 75 tests (the 7 cluster tests need redis-server and skip themselves without it)
```

Configure with environment variables (all listed in `.env.example`). The ones that matter:

|Variable|Purpose|
|-|-|
|`JWT\_SECRET`|Signs login tokens. **Set a long random value in production**, identical on every instance.|
|`ADMIN\_EMAIL`, `ADMIN\_PASSWORD`|The admin account, created or updated on every boot. Needed for `POST /simulate`.|
|`GROQ\_API\_KEY` or `GEMINI\_API\_KEY` or `OPENROUTER\_API\_KEY`|Turns on the LLM (commentary, Ask, moderation, innings recap). Optional: without it, deterministic templates and rules are used.|
|`LLM\_API\_KEY`, `LLM\_BASE\_URL`, `LLM\_MODEL`|Any other OpenAI-compatible provider (Bedrock gateway, local Ollama, ...). `LLM\_MODEL` overrides the default model name if a provider retires it.|
|`DB\_PATH`|SQLite file. Put it on a persistent disk to keep accounts across restarts.|
|`REDIS\_URL`|Same value on every instance to scale out (see below).|
|`BALL\_INTERVAL\_MS`, `OVERS\_PER\_INNINGS`, `SIMULATOR=off`|Demo match pacing.|

## What is where

```
src/
  cricket.js        pure scoring rules: balls in, scoreboard out (no I/O)
  simulator.js      decides what happens on each delivery (seedable RNG)
  engine.js         sequencing, persistence, prediction settlement, replay cache, demo loop
  app.js            HTTP routes, auth, WebSocket upgrade, wiring
  ws.js  hub.js     RFC 6455 WebSocket server; rooms and fan-out
  predictions.js    locking, one-per-over, leaderboard
  chat.js           rate limit + moderation pipeline
  auth.js           scrypt passwords, HS256 JWT
  db.js             SQLite schema
  redis-bus.js      Redis pub/sub, leader lease, shared rate limits
  ai/               llm client, grounding guards, commentary, ask, moderation, summaries
public/             mobile-first client (plain ES modules, no build) + service worker
test/               unit, contract, realtime, cluster, AI-grounding tests
scripts/loadtest.js N fans + reconnect-replay check against any URL
docs/WALKTHROUGH.md the three walkthrough questions answered, plus a code tour
```

## API contract

All JSON. Protected routes take `Authorization: Bearer <token>`.

|Route|Notes|
|-|-|
|`GET /api/health`|`{ "status": "ok" }`|
|`POST /api/auth/signup` `{email,password,name}`|201 `{ token, user }`. Role is always `fan`; a `role` in the body is ignored.|
|`POST /api/auth/login` `{email,password}`|200 `{ token, user }`, 401 on bad credentials.|
|`GET /api/auth/me`|The current user.|
|`GET /api/matches`|`{ matches: \[...] }` with live score.|
|`GET /api/matches/:id`|Match state, latest seq, and the over open for prediction.|
|`GET /api/matches/:id/balls?since=<seq>`|`{ balls: \[...], latestSeq, hasMore }`: every ball after `seq`, in order.|
|`GET /api/matches/:id/scorecard`|Full scorecard plus innings recaps.|
|`WS /ws?matchId=<id>\&since=<seq>`|Every ball is `{"type":"ball","seq":N,...}`. See below.|
|`POST /api/matches/:id/predictions` `{innings,over,bucket}`|`bucket` is `0-5`, `6-10` or `11+`. `over` counts from 0. 409 if locked or already predicted.|
|`GET /api/matches/:id/predictions/open`|The next over that can still be predicted.|
|`GET /api/matches/:id/leaderboard`|Ranked fans; includes `me` when authenticated.|
|`POST /api/matches/:id/chat` `{text}`|201, 422 if blocked by moderation, 429 over 5 messages per 10 s.|
|`POST /api/matches/:id/ask` `{question}`|`{ answer, source, grounded }`.|
|`POST /api/matches/:id/simulate`|**Admin only** (401 anonymous, 403 fan). Body `{balls, outcome:{runs\|wicket\|extra}, reset}`.|

**WebSocket messages** (server to client): `hello` (first, with `latestSeq`), then `ball` (with `seq`, `score`, `ts`), `commentary` (arrives after its ball, referencing `ballSeq`), `over\_complete`, `leaderboard`, `chat`, `summary`, `match\_end`, `viewers`. Without `since`, no history is sent. With `since`, every ball after it is replayed in order, then live balls follow.

Over numbers count from 0 (over 0 is the first over), matching cricket notation `0.1`.

## Features against the brief

|Requirement|Where|
|-|-|
|M1 Auth and roles|scrypt hashes, HS256 JWT, role re-read from the database on every request (a demotion is instant), per-account login throttle, timing-equalised unknown-email path|
|M2 Live feed|one row per delivery with a per-match `seq`; the scoreboard is a pure reduction of those rows (`cricket.js`), overs count legal balls only|
|M3 Realtime|pre-encoded frame fan-out; replay and join happen in one synchronous turn so no ball can slip between them|
|M4 Predictions|UNIQUE index enforces one per fan per over; lock on first delivery (even a wide); scored inside the transaction that stores the over's last ball|
|M5 Fan chat|sliding-window limiter (exactly 5 per 10 s), local rules then LLM moderation, 422 on abuse; a blocked message never uses a rate-limit slot|
|M6a Commentary|broadcast after the ball, never before; checked against the ball's own facts; deterministic template fallback|
|M6b Ask the match|rules answer common questions from the scorecard; LLM answers are verified number-by-number and name-by-name; otherwise an honest refusal|
|M7 Product quality|mobile-first, loading, empty and error states, keyboard tabs, visible focus, screen-reader announcements, reduced motion, dark mode|
|G1 Scale out|`REDIS\_URL`: pub/sub fan-out, leader lease, cluster-wide rate limits and admin commands|
|G2 Innings recap|summary with exactly 3 highlights when an innings ends, verified against the scorecard|
|Bonus|wicket notifications (while the app is open in a background tab), offline scorecard PWA, voice "Ask the match" (browsers with speech recognition)|

## Deploy

**Render (free tier):** New, Blueprint, choose this repo. Set `ADMIN\_PASSWORD` and one AI key when asked. `render.yaml` does the rest. Two things to know about the free tier: the filesystem is ephemeral (accounts and predictions reset on restart, which is fine for a demo; attach a disk and point `DB\_PATH` at it to keep them), and the service sleeps after about 15 minutes idle, so open the link before a demo or ping `/api/health` every few minutes.

**Docker:** `docker build -t krikbuzz . \&\& docker run -p 3000:3000 -v kb:/data -e JWT\_SECRET=... -e ADMIN\_PASSWORD=... krikbuzz`

**Load test any deployment:**

```bash
node scripts/loadtest.js https://your-app.example.com --clients 50 --balls 20
```

It opens N WebSocket fans, checks every ball reaches every fan in order within 1 second, drops half of them, brings them back with `since=`, and verifies they receive every missed ball with no gaps or duplicates.

## Scaling out (G1)

Run two or more instances with the same `REDIS\_URL`, `JWT\_SECRET` and database. One instance holds a Redis lease and bowls the balls; every instance relays each ball to its own sockets. Kill the leader and another takes over within the lease (6 s by default) with the sequence continuing. SQLite can be shared by processes on one host; across hosts, swap `db.js` for Postgres (the SQL is plain and the access is already isolated in `db.js` and a few prepared statements).

## Live demo and test logins

* Live: https://krikbuzz-live-y9jn.onrender.com (the free host can take about 50 seconds to wake up on the first visit)
* Match id `demo` is always live and loops forever.
* **Fan:** sign up with any email and a password of 8 or more characters.
* **Admin** (can use `POST /api/matches/:id/simulate`): `admin@krikbuzz.live` / `Krik-Six-Wicket-8688`

## Tests and feature status

```bash
node --test          # 75 tests: scoring engine, contract, realtime and replay, predictions, chat, grounded AI, Redis cluster (cluster tests skip if redis-server is absent)
```

All of M1 to M7, G1, G2 and the three bonus items are implemented. Known gaps are under "Honest limits" below.

## AI usage log

I built this with Claude (Claude Code) as a pair programmer, working from the problem statement.

* **Where the AI helped:** scaffolding, the hand-written WebSocket and Redis clients, the test suites, the UI, and drafting these docs.
* **What I checked myself:** I ran the full test suite, ran the load test (50 and 3,000 fans), drove the app in a mobile-size browser, and read the code paths for reconnect replay, prediction locking and AI grounding.
* **Bugs the tests found in AI-written code, and the fixes:** a forced outcome applied only to the first simulated ball; "Who won the 2011 World Cup?" was answered with the current match result (added an out-of-scope guard); a follower could skip a broadcast in a Redis race (added a dedupe map).
* **AI inside the product:** commentary, "Ask the match", moderation and the innings recap use an OpenAI-compatible model when a key is set, and fall back to rules and templates otherwise. Model output is verified against the match facts before it is shown.

## Honest limits

* The LLM path is tested against a mocked provider (including hallucinating ones). It has not been run against a live provider from the build environment, so check commentary after adding a key, and set `LLM\_MODEL` if a default model name has been retired.
* "Push notifications" are browser notifications that fire while the app is open in a background tab. True push to a closed browser needs a push service and VAPID keys, which are not set up here.
* Voice input uses the browser's speech recognition, so it appears only where the browser supports it (Chrome, Edge, Safari).
* Redis scale-out was verified with two instances and a real Redis on one machine, not across hosts.

