// One line of commentary per ball.
//
// Hard requirements: (1) generated from the ball data ONLY, (2) never blocks
// the live feed. The ball is broadcast first with commentary = null; this
// module runs afterwards and its result arrives as a separate "commentary"
// message. If the LLM is slow, down, or says something unsupported by the data,
// a deterministic template (built from the same data) is used instead, so
// every ball always ends up with a line.

import { collectNumbers, ungroundedNumbers, nameTokens, unknownProperNouns, mentionsUnsupportedStat } from './ground.js';

/** The only facts the model (or template) is allowed to use for a delivery. */
export function ballFacts(ball) {
  const s = ball.score;
  const boundary = ball.extraType ? null : ball.runs === 4 ? 4 : ball.runs === 6 ? 6 : null;
  return {
    over: `${ball.over}.${s.legalInOver}`,
    bowler: ball.bowler,
    batter: ball.batter,
    runsOffBat: ball.runs,
    extras: ball.extras,
    extraType: ball.extraType,
    boundary,
    wicket: ball.dismissal ? { kind: ball.dismissal.kind, playerOut: ball.dismissal.playerOut, fielder: ball.dismissal.fielder } : null,
    freeHit: ball.freeHit,
    teamScore: `${s.runs}/${s.wickets}`,
    battingTeam: s.battingTeam,
    oversBowled: s.oversText,
  };
}

const pick = (arr, n) => arr[n % arr.length];

/** Deterministic, data-only commentary. Variety comes from the ball's seq. */
export function templateCommentary(ball) {
  const f = ballFacts(ball);
  const n = ball.seq;
  const { bowler: b, batter: bt } = f;
  const tail = ` (${f.teamScore})`;

  if (f.wicket) {
    const w = f.wicket;
    const by = {
      bowled: [`BOWLED! ${b} knocks over the stumps and ${w.playerOut} has to go`, `Timber! ${b} cleans up ${w.playerOut}`],
      lbw: [`LBW! ${b} traps ${w.playerOut} in front and the finger goes up`, `Plumb in front, ${w.playerOut} is gone, lbw to ${b}`],
      caught: [`OUT! ${w.playerOut} skies it and ${w.fielder || 'the fielder'} takes the catch off ${b}`, `Taken! ${w.fielder || 'A fielder'} holds on and ${w.playerOut} departs, ${b} gets the wicket`],
      stumped: [`Stumped! ${w.playerOut} is beaten by ${b} and the keeper does the rest`, `Down the track and gone, ${w.playerOut} stumped off ${b}`],
      'run out': [`RUN OUT! Mix-up in the middle and ${w.playerOut} is short of the crease`, `Direct hit! ${w.playerOut} is run out`],
      'hit wicket': [`Hit wicket! ${w.playerOut} disturbs the stumps off ${b}`],
    }[w.kind] || [`WICKET! ${w.playerOut} is out`];
    return pick(by, n) + tail;
  }
  if (f.extraType === 'wide') {
    return pick([`Wide from ${b}, ${f.extras} to the total`, `${b} strays down the leg side, wide called`], n) + tail;
  }
  if (f.extraType === 'noball') {
    const hit = f.runsOffBat > 0 ? ` and ${bt} makes it count with ${f.runsOffBat} off the bat` : '';
    return `No-ball from ${b}${hit}, a free hit coming up${tail}`;
  }
  if (f.extraType === 'bye') return `${f.extras} bye${f.extras > 1 ? 's' : ''} as the ball beats everyone${tail}`;
  if (f.extraType === 'legbye') return `${f.extras} leg bye${f.extras > 1 ? 's' : ''} off the pads${tail}`;
  if (f.boundary === 6) {
    return pick([`SIX! ${bt} launches ${b} high over the ropes`, `Massive! ${bt} clears the boundary off ${b}`, `That is out of here, ${bt} smashes a six`], n) + tail;
  }
  if (f.boundary === 4) {
    return pick([`FOUR! ${bt} finds the gap off ${b}`, `Cracking shot, ${bt} pierces the field for four`, `Races away to the fence, ${bt} picks up four`], n) + tail;
  }
  const r = f.runsOffBat;
  if (r === 0) return pick([`Dot ball, ${bt} defends against ${b}`, `${b} keeps it tight, no run`, `Beaten! ${bt} swings and misses`], n) + tail;
  if (r === 1) return pick([`${bt} works it away for a single`, `Quick single taken off ${b}`], n) + tail;
  if (r === 2) return `${bt} places it into the gap and they come back for two${tail}`;
  return `${bt} gets ${r} with some good running${tail}`;
}

const SYSTEM = `You are a lively cricket commentator for a live scoreboard app.
You receive ONE delivery as JSON. Write exactly ONE sentence (max 22 words) of commentary about it.
Rules:
- Use ONLY the names, numbers and facts present in the JSON.
- Never invent statistics, milestones, records, history, weather, crowd reactions or player form.
- Do not mention any number that is not in the JSON.
- Plain text only: no emojis, no hashtags, no quotation marks.`;

export function createCommentator({ llm, log }) {
  const stats = { llm: 0, template: 0, rejected: 0 };
  let queued = 0;

  /** @returns {Promise<{text:string, source:'llm'|'template'}>} never rejects */
  async function commentate(ball) {
    const facts = ballFacts(ball);
    // Backlog guard: if we are falling behind, skip the model rather than lag the feed.
    if (llm.enabled && queued < 8) {
      queued += 1;
      try {
        const raw = await llm.chat({ system: SYSTEM, user: JSON.stringify(facts), maxTokens: 60, temperature: 0.7, timeoutMs: 2500 });
        const text = raw.replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ');
        const allowedNums = collectNumbers(facts);
        const names = nameTokens([facts.bowler, facts.batter, facts.battingTeam, facts.wicket?.playerOut, facts.wicket?.fielder].filter(Boolean));
        const ok =
          text.length > 8 &&
          text.length <= 220 &&
          !text.includes('\n') &&
          ungroundedNumbers(text, allowedNums).length === 0 &&
          unknownProperNouns(text, names).length === 0 &&
          !mentionsUnsupportedStat(text);
        if (ok) {
          stats.llm += 1;
          return { text, source: 'llm' };
        }
        stats.rejected += 1;
        log?.debug('commentary rejected by grounding check', { text });
      } catch (err) {
        log?.debug('commentary llm unavailable', { reason: err.message });
      } finally {
        queued -= 1;
      }
    }
    stats.template += 1;
    return { text: templateCommentary(ball), source: 'template' };
  }

  return { commentate, stats: () => ({ ...stats }) };
}
