// Delivery generator for the demo match. Pure: (context, rng) -> outcome.
// It only decides WHAT happens on a ball. The scoring rules live in cricket.js.

import { clamp } from './util.js';

const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

function weighted(rng, entries) {
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let x = rng() * total;
  for (const [value, w] of entries) {
    x -= w;
    if (x < 0) return value;
  }
  return entries[entries.length - 1][0];
}

/**
 * How hard are the batters going? ~1 is normal, >1 means big hitting (and more risk).
 * Powerplay and death overs are livelier; a steep required rate forces the chase.
 */
function aggression(ctx, oversPerInnings) {
  const progress = ctx.legalBalls / (oversPerInnings * 6);
  let a = 1;
  if (progress < 0.3) a += 0.1; // powerplay
  if (progress > 0.75) a += 0.3; // death overs
  if (ctx.target) {
    const ballsLeft = Math.max(1, oversPerInnings * 6 - ctx.legalBalls);
    const rrr = ((ctx.target - ctx.runs) * 6) / ballsLeft;
    a += clamp((rrr - 8) / 8, -0.2, 0.7);
  }
  // tail-enders swing harder and get out more
  if (ctx.wickets >= 7) a += 0.15;
  return clamp(a, 0.7, 1.8);
}

function wicketFor(rng, ctx, freeHit) {
  const kind = freeHit
    ? 'run out'
    : weighted(rng, [['caught', 0.46], ['bowled', 0.22], ['lbw', 0.14], ['run out', 0.09], ['stumped', 0.07], ['hit wicket', 0.02]]);
  let playerOut = ctx.batter;
  if (kind === 'run out' && rng() < 0.4) playerOut = ctx.nonStriker;
  let fielder = null;
  if (kind === 'caught') fielder = rng() < 0.18 ? ctx.bowler : pick(rng, ctx.fielders);
  if (kind === 'stumped') fielder = ctx.keeper;
  if (kind === 'run out') fielder = pick(rng, ctx.fielders);
  return { wicketKind: kind, playerOut, fielder };
}

/**
 * @param ctx result of cricket.nextDelivery(gs)
 * @returns {{runsBat:number, extras:number, extraType:string|null, wicketKind:string|null, playerOut:string|null, fielder:string|null}}
 */
export function randomDelivery(ctx, rng, oversPerInnings) {
  const out = { runsBat: 0, extras: 0, extraType: null, wicketKind: null, playerOut: null, fielder: null };
  const x = rng();

  // extras (~8% of deliveries)
  if (x < 0.04) {
    out.extraType = 'wide';
    out.extras = 1 + (rng() < 0.1 ? weighted(rng, [[1, 3], [4, 2]]) : 0);
    return out;
  }
  if (x < 0.052) {
    out.extraType = 'noball';
    out.extras = 1;
    out.runsBat = weighted(rng, [[0, 4], [1, 4], [2, 1], [4, 3], [6, 2]]);
    return out;
  }
  if (x < 0.059) {
    out.extraType = 'bye';
    out.extras = weighted(rng, [[1, 6], [2, 2], [4, 1]]);
    return out;
  }
  if (x < 0.069) {
    out.extraType = 'legbye';
    out.extras = weighted(rng, [[1, 7], [2, 2], [4, 1]]);
    return out;
  }

  // a fair delivery off the bat
  const a = aggression(ctx, oversPerInnings);
  const pWicket = ctx.freeHit ? 0.006 : 0.042 * a;
  if (rng() < pWicket) {
    Object.assign(out, wicketFor(rng, ctx, ctx.freeHit));
    if (out.wicketKind === 'run out') out.runsBat = weighted(rng, [[0, 5], [1, 4], [2, 1]]);
    return out;
  }
  const boost = a - 1;
  out.runsBat = weighted(rng, [
    [0, Math.max(0.18, 0.36 - 0.1 * boost)],
    [1, 0.3],
    [2, 0.075],
    [3, 0.01],
    [4, 0.115 + 0.07 * boost],
    [6, 0.055 + 0.08 * boost],
  ]);
  return out;
}

/**
 * Admin-forced outcome for POST /simulate, e.g. {runs:6}, {wicket:true},
 * {extra:'wide'}. Anything not specified is a dot ball.
 */
export function forcedDelivery(ctx, spec = {}, rng = Math.random) {
  const out = { runsBat: 0, extras: 0, extraType: null, wicketKind: null, playerOut: null, fielder: null };
  const extra = spec.extra ?? spec.extraType ?? null;
  if (extra) {
    const t = String(extra).toLowerCase().replace(/[-_\s]/g, '');
    if (t === 'wide' || t === 'wd') {
      out.extraType = 'wide';
      out.extras = clamp(Number(spec.extras ?? 1) || 1, 1, 5);
    } else if (t === 'noball' || t === 'nb') {
      out.extraType = 'noball';
      out.extras = 1;
      out.runsBat = clamp(Number(spec.runs ?? 0) || 0, 0, 6);
    } else if (t === 'bye' || t === 'legbye') {
      out.extraType = t;
      out.extras = clamp(Number(spec.extras ?? spec.runs ?? 1) || 1, 1, 4);
    }
    return out;
  }
  if (spec.wicket) {
    const kind = typeof spec.wicket === 'string' ? spec.wicket : 'bowled';
    Object.assign(out, wicketFor(() => 0.99, ctx, false), { wicketKind: kind === 'caught' || kind === 'lbw' || kind === 'stumped' || kind === 'run out' || kind === 'hit wicket' ? kind : 'bowled' });
    if (out.wicketKind === 'bowled' || out.wicketKind === 'lbw') out.fielder = null;
    if (out.wicketKind === 'caught') out.fielder = ctx.fielders[3] || null;
    if (out.wicketKind === 'stumped') out.fielder = ctx.keeper;
    out.playerOut = ctx.batter;
    if (ctx.freeHit && out.wicketKind !== 'run out') {
      out.wicketKind = 'run out';
      out.fielder = ctx.fielders[2] || null;
    }
    return out;
  }
  const runs = Number(spec.runs ?? 0);
  out.runsBat = [0, 1, 2, 3, 4, 6].includes(runs) ? runs : clamp(Math.trunc(runs) || 0, 0, 6);
  void rng;
  return out;
}
