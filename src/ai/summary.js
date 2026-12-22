// G2: an innings summary with exactly 3 highlights, generated when an innings ends.
// Same safety model as everything else: the LLM only sees derived facts, and its
// output is verified against them. The deterministic fallback uses the same facts.

import { collectNumbers, ungroundedNumbers, nameTokens, unknownProperNouns, parseJsonLoose, mentionsUnsupportedStat } from './ground.js';

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : /(s|x|ch|sh)$/.test(w) ? 'es' : 's'}`; // six -> sixes

export function inningsFactsFromCard(card, game) {
  const topBat = [...card.batting].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const topBowl = [...card.bowling].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0] || null;
  return {
    game,
    innings: card.innings,
    battingTeam: card.battingTeam,
    bowlingTeam: card.bowlingTeam,
    runs: card.runs,
    wickets: card.wickets,
    overs: card.oversText,
    runRate: card.runRate,
    fours: card.fours,
    sixes: card.sixes,
    extras: card.extras.total,
    topBatter: topBat && { name: topBat.name, runs: topBat.runs, balls: topBat.balls, fours: topBat.fours, sixes: topBat.sixes },
    topBowler: topBowl && { name: topBowl.name, wickets: topBowl.wickets, runs: topBowl.runs, overs: topBowl.overs, economy: topBowl.economy },
    firstWicket: card.fallOfWickets[0] || null,
    target: card.target ?? null,
  };
}

export function templateSummary(f) {
  const summary = `${f.battingTeam} finished on ${f.runs}/${f.wickets} in ${f.overs} overs at a run rate of ${f.runRate}.`;
  const highlights = [];
  if (f.topBatter && f.topBatter.runs > 0) {
    highlights.push(`${f.topBatter.name} top-scored with ${f.topBatter.runs} off ${plural(f.topBatter.balls, 'ball')} (${plural(f.topBatter.fours, 'four')}, ${plural(f.topBatter.sixes, 'six')}).`);
  }
  if (f.topBowler) {
    highlights.push(
      f.topBowler.wickets > 0
        ? `${f.topBowler.name} was the pick of the bowlers with ${f.topBowler.wickets}/${f.topBowler.runs} in ${f.topBowler.overs} overs.`
        : `${f.topBowler.name} bowled ${f.topBowler.overs} overs for ${f.topBowler.runs} runs (economy ${f.topBowler.economy}).`,
    );
  }
  highlights.push(`The innings had ${plural(f.fours, 'four')} and ${plural(f.sixes, 'six')}, plus ${plural(f.extras, 'extra run')}.`);
  if (highlights.length < 3 && f.target != null) highlights.push(`The chase target was ${f.target}.`);
  if (highlights.length < 3 && f.firstWicket) highlights.push(`The first wicket fell at ${f.firstWicket.runs}/${f.firstWicket.wicket}.`);
  while (highlights.length < 3) highlights.push(`${f.battingTeam} scored ${f.runs} runs in total.`);
  return { summary, highlights: highlights.slice(0, 3) };
}

const SYSTEM = `You write a short cricket innings recap from ONE innings facts JSON.
Return ONLY JSON: {"summary": "<one sentence>", "highlights": ["<h1>", "<h2>", "<h3>"]} with EXACTLY 3 highlights, each one sentence.
Use only names and numbers present in the JSON. Never invent records, milestones, history or comparisons. No emojis.`;

export function createSummarizer({ llm, log }) {
  const stats = { llm: 0, template: 0, rejected: 0 };

  async function summarize(facts) {
    if (llm.enabled) {
      try {
        const raw = await llm.chat({ system: SYSTEM, user: JSON.stringify(facts), json: true, maxTokens: 300, temperature: 0.4, timeoutMs: 8000 });
        const p = parseJsonLoose(raw);
        if (p && typeof p.summary === 'string' && Array.isArray(p.highlights) && p.highlights.length === 3 && p.highlights.every((h) => typeof h === 'string' && h.trim())) {
          const text = [p.summary, ...p.highlights].join(' ');
          const nums = collectNumbers(facts);
          const names = nameTokens([facts.battingTeam, facts.bowlingTeam, facts.topBatter?.name, facts.topBowler?.name, facts.firstWicket?.player].filter(Boolean));
          if (ungroundedNumbers(text, nums).length === 0 && unknownProperNouns(text, names).length === 0 && !mentionsUnsupportedStat(text)) {
            stats.llm += 1;
            return { summary: p.summary.trim(), highlights: p.highlights.map((h) => h.trim()), source: 'llm' };
          }
        }
        stats.rejected += 1;
      } catch (err) {
        log?.debug('summary llm unavailable', { reason: err.message });
      }
    }
    stats.template += 1;
    return { ...templateSummary(facts), source: 'template' };
  }

  return { summarize, stats: () => ({ ...stats }) };
}
