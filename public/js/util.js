// Small DOM helpers. Everything user-controlled (chat text, names) is inserted with
// textContent / text nodes, never innerHTML, so there is no HTML-injection path.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** h('div', {class:'x', onClick: fn, hidden: true}, 'text', childEl, [more]) */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const clear = (el) => el.replaceChildren();

/** Replace an element's children, skipping null/false and flattening arrays (unlike replaceChildren, which prints "null"). */
export function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : /(s|x|ch|sh)$/.test(word) ? 'es' : 's'}`; // six -> sixes

export function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
export function safeSet(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode or storage full: the app works without it */
  }
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
}

// ---- cricket display helpers --------------------------------------------------------

/** 0.1, 0.2 ... A wide or no-ball shows the number of the ball that will be re-bowled. */
export function overLabel(b) {
  const n = b.legal ? b.score.legalInOver : b.score.legalInOver + 1;
  return `${b.over}.${n}`;
}

export function ballSymbol(b) {
  if (b.wicket) return 'W';
  if (b.extraType === 'wide') return b.extras > 1 ? `Wd${b.extras}` : 'Wd';
  if (b.extraType === 'noball') return b.runs > 0 ? `Nb${b.runs}` : 'Nb';
  if (b.extraType === 'bye') return `B${b.extras}`;
  if (b.extraType === 'legbye') return `Lb${b.extras}`;
  return String(b.runs);
}

/** Style for a ball chip from its symbol (the over strip only receives symbols). */
export function symbolClass(sym) {
  if (sym === 'W') return 'wicket';
  if (/^(Wd|Nb|B|Lb)/.test(sym)) return 'extra';
  if (sym === '4') return 'four';
  if (sym === '6') return 'six';
  if (sym === '0') return 'dot';
  return 'run';
}

const KIND = { bowled: 'bowled', lbw: 'lbw', caught: 'caught', stumped: 'stumped', 'run out': 'run out', 'hit wicket': 'hit wicket' };

/** Plain factual description of a ball, shown until (or instead of) the AI commentary. */
export function describeBall(b) {
  if (b.wicket) return `Out, ${KIND[b.dismissal.kind] || b.dismissal.kind}: ${b.dismissal.playerOut}`;
  if (b.extraType === 'wide') return plural(b.extras, 'wide');
  if (b.extraType === 'noball') return b.runs > 0 ? `No-ball and ${plural(b.runs, 'run')}` : 'No-ball';
  if (b.extraType === 'bye') return plural(b.extras, 'bye');
  if (b.extraType === 'legbye') return plural(b.extras, 'leg bye');
  if (b.runs === 0) return 'No run';
  if (b.runs === 4) return 'Four';
  if (b.runs === 6) return 'Six';
  return plural(b.runs, 'run');
}

export const bucketLabel = (b) => (b === '11+' ? '11 or more' : b.replace('-', ' to '));
