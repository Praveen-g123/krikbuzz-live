#!/usr/bin/env node
// Realtime load test: N WebSocket fans on one match, measuring how long every ball takes to
// reach every fan, then proving the reconnect-replay guarantee.
//
//   node scripts/loadtest.js https://your-app.example.com            # 50 clients, 20 balls
//   node scripts/loadtest.js http://localhost:3000 --clients 1000 --balls 15
//
// Latency is measured against the ball's server timestamp (ball.ts), so it includes the
// network path from the server to each client. Run it from a different machine for honest numbers.
// Needs Node 22+ (global WebSocket and fetch). No dependencies.

const args = process.argv.slice(2);
const base = (args.find((a) => /^https?:/.test(a)) || 'http://localhost:3000').replace(/\/$/, '');
const opt = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? Number(args[i + 1]) : d; };
const CLIENTS = opt('clients', 50);
const BALLS = opt('balls', 20);
const MATCH = args.includes('--match') ? args[args.indexOf('--match') + 1] : 'demo';
const wsUrl = (q) => `${base.replace(/^http/, 'ws')}/ws?${q}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

async function latestSeq() {
  const r = await fetch(`${base}/api/matches/${MATCH}/balls?since=999999999`);
  return (await r.json()).latestSeq;
}

function openFan(query) {
  const fan = { seqs: [], lat: [], ws: new WebSocket(wsUrl(query)), open: false, errors: 0 };
  fan.ws.addEventListener('open', () => { fan.open = true; });
  fan.ws.addEventListener('error', () => { fan.errors += 1; });
  fan.ws.addEventListener('message', (ev) => {
    const now = Date.now();
    const m = JSON.parse(ev.data);
    if (m.type !== 'ball') return;
    fan.seqs.push(m.seq);
    fan.lat.push(now - m.ts);
  });
  return fan;
}

async function main() {
  console.log(`Target ${base}  match=${MATCH}  clients=${CLIENTS}  balls=${BALLS}`);
  const t0 = Date.now();
  const fans = Array.from({ length: CLIENTS }, () => openFan(`matchId=${MATCH}`));
  while (fans.some((f) => !f.open && f.errors === 0) && Date.now() - t0 < 30_000) await sleep(50);
  const connected = fans.filter((f) => f.open).length;
  console.log(`connected ${connected}/${CLIENTS} in ${Date.now() - t0} ms`);
  if (connected === 0) process.exit(2);

  const start = await latestSeq();
  console.log(`waiting for ${BALLS} live balls (latest seq ${start}) ...`);
  const deadline = Date.now() + BALLS * 6000 + 10_000;
  while (Date.now() < deadline && fans.filter((f) => f.open).some((f) => f.seqs.length < BALLS)) await sleep(250);

  const live = fans.filter((f) => f.open);
  const all = live.flatMap((f) => f.lat);
  const complete = live.filter((f) => f.seqs.length >= BALLS).length;
  const ordered = live.every((f) => f.seqs.every((s, i) => i === 0 || s === f.seqs[i - 1] + 1));
  console.log('\n--- fan-out ---');
  console.log(`fans that received all ${BALLS} balls: ${complete}/${live.length}`);
  console.log(`seq strictly increasing and gap-free for every fan: ${ordered}`);
  console.log(`latency ms  p50=${pct(all, 50)}  p95=${pct(all, 95)}  p99=${pct(all, 99)}  max=${Math.max(...all)}`);
  const under1s = all.filter((l) => l < 1000).length;
  console.log(`balls delivered within 1000 ms: ${under1s}/${all.length} (${((under1s / all.length) * 100).toFixed(2)}%)`);

  // ---- reconnect replay: half the fans drop, come back with since=<last seq> ----
  console.log('\n--- reconnect replay ---');
  const droppers = live.slice(0, Math.max(1, Math.floor(live.length / 2)));
  const lastSeen = new Map(droppers.map((f) => [f, f.seqs.at(-1)]));
  droppers.forEach((f) => f.ws.close());
  console.log(`${droppers.length} fans went offline at their last seq; waiting for the match to move on ...`);
  const gapStart = await latestSeq();
  while ((await latestSeq()) < gapStart + 4) await sleep(500);
  const back = droppers.map((f) => ({ f, re: openFan(`matchId=${MATCH}&since=${lastSeen.get(f)}`) }));
  await sleep(2500);
  const target = await latestSeq();
  let perfect = 0;
  for (const { f, re } of back) {
    const got = re.seqs;
    const want = Array.from({ length: Math.max(0, (got.at(-1) ?? 0) - lastSeen.get(f)) }, (_, i) => lastSeen.get(f) + 1 + i);
    if (got.length > 0 && got[0] === lastSeen.get(f) + 1 && JSON.stringify(got) === JSON.stringify(want)) perfect += 1;
  }
  console.log(`fans that got every missed ball, in order, no duplicates, then live ones: ${perfect}/${back.length}  (latest seq now ${target})`);

  fans.forEach((f) => f.ws.close());
  back.forEach(({ re }) => re.ws.close());
  const ok = complete === live.length && ordered && under1s === all.length && perfect === back.length;
  console.log(`\nRESULT: ${ok ? 'PASS' : 'FAIL'}`);
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
