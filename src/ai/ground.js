// Grounding guards: the part that stops an LLM inventing statistics.
//
// Principle: never trust model output. The model is only ever shown a JSON
// "facts pack" built from our database. Afterwards we verify mechanically that
//   1. every number in its answer exists in that facts pack, and
//   2. every proper noun (player/team name) exists in that facts pack.
// If either check fails the answer is thrown away and a deterministic
// template built from the same facts is used instead.

const NUM_RE = /\d+(?:[.,]\d+)*/g;

const toNumber = (s) => Number(String(s).replace(/,/g, ''));

/** All numbers mentioned in a string, normalised ("3.40" -> 3.4). */
export function numbersIn(text) {
  const out = [];
  for (const m of String(text).matchAll(NUM_RE)) {
    const n = toNumber(m[0]);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/** Every number that appears anywhere inside a JSON-able facts object. */
export function collectNumbers(value, into = new Set()) {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) into.add(value);
  } else if (typeof value === 'string') {
    for (const n of numbersIn(value)) into.add(n);
  } else if (Array.isArray(value)) {
    for (const v of value) collectNumbers(v, into);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectNumbers(v, into);
  }
  return into;
}

/** Numbers present in `text` but absent from the allowed set. */
export function ungroundedNumbers(text, allowed) {
  return numbersIn(text).filter((n) => !allowed.has(n));
}

const COMMON_CAPS = new Set([
  'four', 'six', 'wide', 'bye', 'leg', 'no', 'free', 'hit', 'ball', 'over', 'overs', 'innings', 'match', 'game', 'powerplay',
  'wicket', 'wickets', 'lbw', 'out', 'run', 'runs', 'caught', 'bowled', 'stumped', 'dot', 'single', 'boundary', 'what', 'and', 'the',
  'a', 'an', 'i', 'it', 'its', "it's", 'he', 'she', 'they', 'both', 'that', 'this', 'there', 'first', 'second', 'current', 'currently',
  'yes', 'not', 'so', 'in', 'on', 'at', 'of', 'to', 'for', 'with', 'after', 'before', 'off', 'by', 'from', 'one', 'two', 'three',
]);

/** Lower-cased word set from names/teams so "Arjun Rao" allows both "arjun" and "rao". */
export function nameTokens(names) {
  const set = new Set();
  for (const n of names) for (const t of String(n).toLowerCase().split(/[^a-z']+/)) if (t.length > 1) set.add(t);
  return set;
}

/**
 * Capitalised words that are not at the start of a sentence and not a known
 * name. Catches "...just like Kohli's masterclass" style inventions.
 */
export function unknownProperNouns(text, allowedTokens) {
  const bad = [];
  const sentences = String(text).split(/(?<=[.!?])\s+/);
  for (const s of sentences) {
    const words = s.match(/[A-Za-z][A-Za-z'’]*/g) || [];
    words.forEach((w, i) => {
      if (i === 0) return; // sentence-initial capital is ordinary grammar
      if (!/^[A-Z][a-z]/.test(w)) return;
      const lower = w.toLowerCase().replace(/['’]s$/, '');
      if (allowedTokens.has(lower) || COMMON_CAPS.has(lower)) return;
      bad.push(w);
    });
  }
  return bad;
}

const STAT_WORDS = /\b(century|hundred|half-?century|fifty|hat-?trick|record|career|average|milestone|all-time|world cup|ipl|test match|odi|legend|greatest|history)\b/i;
export function mentionsUnsupportedStat(text) {
  return STAT_WORDS.test(text);
}

/** Leniently pull a JSON object out of model output (handles ```json fences and chatter). */
export function parseJsonLoose(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}
