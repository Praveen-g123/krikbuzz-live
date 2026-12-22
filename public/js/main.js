// Krikbuzz Live client. Plain ES modules, no build step.
//
// Data flow:  REST (initial state + gap fill)  +  WebSocket (live balls, chat, leaderboard)
//   -> one state object S  ->  render functions that rewrite one region each.
// The cursor S.lastSeq is advanced ONLY when a ball is applied, and it is what a reconnecting
// socket sends as ?since=, so a dropped connection can never skip or repeat a ball.

import { $, $$, h, fill, plural, safeGet, safeSet, fmtTime, overLabel, ballSymbol, symbolClass, describeBall, bucketLabel } from './util.js';
import { api, session } from './api.js';
import { connect } from './socket.js';

const TABS = ['live', 'scorecard', 'predict', 'chat', 'ask'];
const FEED_MAX = 150;

const S = {
  matches: [],
  matchId: 'demo',
  match: null,
  game: 0,
  score: null,
  result: null,
  lastSeq: 0,
  feed: [], // newest first
  status: 'connecting',
  viewers: 0,
  scorecard: null,
  scInnings: null,
  scLoading: false,
  scOfflineAt: null,
  summaries: [],
  openOver: null,
  mine: [],
  leaderboard: [],
  lbTotal: 0,
  me: null,
  chat: [],
  unread: 0,
  asks: [],
  tab: 'live',
  event: null,
  newestSeq: 0,
};

let sock = null;
let loadToken = 0; // guards against a slow load finishing after the user switched match

// ---------------------------------------------------------------------------------------
// small UI utilities
// ---------------------------------------------------------------------------------------

const dirty = new Set();
let raf = 0;
function schedule(...names) {
  names.forEach((n) => dirty.add(n));
  if (!raf) raf = requestAnimationFrame(flush);
}
function flush() {
  raf = 0;
  const names = [...dirty];
  dirty.clear();
  for (const n of names) RENDER[n]?.();
}

let announceTimer = 0;
function announce(text) {
  const el = $('#banner-live');
  el.textContent = '';
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => { el.textContent = text; }, 60);
}

let toastTimer = 0;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function notice(text) {
  const el = $('#notice');
  el.textContent = text || '';
  el.hidden = !text;
}

const errText = (err, fallback) => (err?.status === 0 ? err.message : err?.message || fallback);

// ---------------------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------------------

const RENDER = {
  status: renderStatus,
  board: renderBoard,
  feed: renderFeed,
  scorecard: renderScorecard,
  predict: renderPredict,
  leaderboard: renderLeaderboard,
  chat: renderChat,
  ask: renderAsk,
  account: renderAccount,
};

const STATUS_TEXT = { connecting: 'Connecting', live: 'Live', reconnecting: 'Reconnecting', offline: 'Offline' };
function renderStatus() {
  const el = $('#conn');
  el.dataset.state = S.status;
  el.textContent = STATUS_TEXT[S.status] || S.status;
}

function stat(label, value) {
  return h('div', {}, h('dt', {}, label), h('dd', {}, value));
}

function renderBoard() {
  const el = $('#board');
  if (!S.match) return;
  const s = S.score;
  if (!s) {
    fill(el, h('p', { class: 'board-empty', id: 'board-title' }, `${S.match.title}. No balls bowled yet.`));
    return;
  }
  const chasing = s.target !== null && s.target !== undefined;
  const status = S.result
    ? h('p', { class: 'result' }, S.result)
    : chasing
      ? h('p', { class: 'chase' }, s.runsNeeded > 0 ? `Need ${plural(s.runsNeeded, 'run')} from ${plural(s.ballsLeft, 'ball')}` : 'Target reached')
      : null;

  fill(el, 
    h('div', { class: 'board-head' },
      h('h2', { class: 'team', id: 'board-title' }, s.battingTeam, h('span', { class: 'vs' }, `v ${s.bowlingTeam}`)),
      h('p', { class: 'viewers' }, S.viewers ? `${S.viewers} watching` : ''),
    ),
    h('p', { class: `score${S.newestSeq === S.lastSeq && S.justBall ? ' tick' : ''}`, 'aria-label': `${s.runs} for ${s.wickets}` },
      h('span', {}, s.runs), h('span', { class: 'slash', 'aria-hidden': 'true' }, '/'), h('span', { class: 'wk' }, s.wickets)),
    h('dl', { class: 'stats' },
      stat('Overs', s.oversText),
      stat('Run rate', s.runRate.toFixed(2)),
      chasing && stat('Target', s.target),
      chasing && s.requiredRate !== null && stat('Required', s.requiredRate.toFixed(2)),
    ),
    status,
    s.crease?.length
      ? h('ul', { class: 'crease', 'aria-label': 'Batters at the crease' },
        s.crease.map((b) => h('li', { class: b.onStrike ? 'on-strike' : '' },
          h('span', { class: 'nm' }, b.name), h('span', {}, `${b.runs} (${b.balls})`))))
      : null,
    s.bowler && s.bowlerFigures
      ? h('p', { class: 'bowler-line' }, h('span', {}, `Bowling: ${s.bowler}`),
        h('span', {}, `${s.bowlerFigures.overs} ov, ${s.bowlerFigures.runs} runs, ${s.bowlerFigures.wickets} wkt`))
      : null,
    h('div', { class: 'over-wrap' },
      h('h3', {}, 'This over'),
      h('ol', { class: 'over', 'aria-label': 'This over' },
        s.thisOver.length
          ? s.thisOver.map((sym, i) => h('li', { class: `chip ${symbolClass(sym)}${S.justBall && i === s.thisOver.length - 1 ? ' newest' : ''}` }, sym))
          : h('li', {}, 'Waiting for the first ball')),
    ),
    S.event
      ? h('div', { class: `event ${S.event.cls}` }, S.event.title, S.event.detail ? h('small', {}, S.event.detail) : null)
      : null,
  );
}

function feedItem(b) {
  const kind = b.wicket ? ' wicket-ball' : '';
  const factual = describeBall(b);
  return h('li', {},
    h('div', { class: `ball${kind}` },
      h('div', { class: 'ball-no' }, overLabel(b)),
      h('span', { class: `chip ${symbolClass(ballSymbol(b))}` }, ballSymbol(b)),
      h('div', { class: 'ball-body' },
        h('p', { class: `ball-text${b.commentary ? '' : ' pending'}` }, b.commentary || factual),
        h('p', { class: 'ball-meta' }, `${b.bowler} to ${b.batter}${b.freeHit ? ', free hit' : ''}`),
      ),
    ),
    b.event?.overComplete
      ? h('p', { class: 'over-end' }, `End of over ${b.over + 1}: ${plural(b.event.overComplete.runs, 'run')}, ${b.score.battingTeam} ${b.score.runs}/${b.score.wickets}`)
      : null,
  );
}

function renderFeed() {
  const ol = $('#feed');
  if (!S.match) return;
  if (!S.feed.length) {
    fill(ol, h('li', { class: 'empty' }, S.result ? S.result : 'No balls yet. Each delivery appears here as it is bowled.'));
    return;
  }
  fill(ol, ...S.feed.map(feedItem));
}

// ---- scorecard ---------------------------------------------------------------------------

function battingTable(inn) {
  return h('table', { class: 'tbl' },
    h('caption', {}, `${inn.battingTeam} batting`),
    h('thead', {}, h('tr', {}, ['Batter', 'R', 'B', '4s', '6s', 'SR'].map((t) => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, inn.batting.map((b) => h('tr', {},
      h('td', {}, `${b.name}${b.atCrease ? ' *' : ''}`, h('span', { class: 'how' }, b.status === 'out' ? b.how : 'not out')),
      h('td', { class: 'strong' }, b.runs), h('td', {}, b.balls), h('td', {}, b.fours), h('td', {}, b.sixes), h('td', {}, b.strikeRate.toFixed(1)),
    ))),
  );
}

function bowlingTable(inn) {
  if (!inn.bowling.length) return null;
  return h('table', { class: 'tbl' },
    h('caption', {}, `${inn.bowlingTeam} bowling`),
    h('thead', {}, h('tr', {}, ['Bowler', 'O', 'M', 'R', 'W', 'Econ'].map((t) => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, inn.bowling.map((b) => h('tr', {},
      h('td', {}, b.name), h('td', {}, b.overs), h('td', {}, b.maidens), h('td', {}, b.runs), h('td', { class: 'strong' }, b.wickets), h('td', {}, b.economy.toFixed(2)),
    ))),
  );
}

function renderScorecard() {
  const box = $('#scorecard');
  const sc = S.scorecard;
  if (!sc) {
    fill(box, h('p', { class: 'empty' }, S.scLoading ? 'Loading the scorecard…' : 'The scorecard appears after the first ball.'));
    return;
  }
  const idx = Math.min(S.scInnings ?? sc.innings.length - 1, sc.innings.length - 1);
  const inn = sc.innings[idx];
  const recap = S.summaries.find((x) => x.innings === inn.innings);
  fill(box, 
    S.scOfflineAt ? h('p', { class: 'line error' }, `You are offline. This scorecard was saved at ${fmtTime(S.scOfflineAt)}.`) : null,
    sc.result ? h('p', { class: 'line saved' }, sc.result) : null,
    sc.innings.length > 1
      ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Innings' },
        sc.innings.map((i, n) => h('button', { type: 'button', 'aria-pressed': String(n === idx), onClick: () => { S.scInnings = n; schedule('scorecard'); } }, `${i.battingTeam}`)))
      : null,
    recap
      ? h('blockquote', { class: 'recap' },
        h('p', {}, recap.summary),
        h('ul', {}, recap.highlights.map((t) => h('li', {}, t))),
        h('small', {}, recap.source === 'llm' ? 'Innings recap written by AI from the scorecard' : 'Innings recap generated from the scorecard'))
      : null,
    h('p', { class: 'line strong' }, `${inn.battingTeam} ${inn.runs}/${inn.wickets} after ${inn.oversText} overs, run rate ${inn.runRate.toFixed(2)}${inn.target ? `, target ${inn.target}` : ''}`),
    battingTable(inn),
    h('p', { class: 'line' }, `Extras ${inn.extras.total} (wides ${inn.extras.wides}, no-balls ${inn.extras.noBalls}, byes ${inn.extras.byes}, leg byes ${inn.extras.legByes})`),
    inn.yetToBat.length ? h('p', { class: 'line' }, `Yet to bat: ${inn.yetToBat.join(', ')}`) : null,
    bowlingTable(inn),
    inn.fallOfWickets.length
      ? h('p', { class: 'line' }, `Fall of wickets: ${inn.fallOfWickets.map((f) => `${f.wicket}-${f.runs} (${f.player}, ${f.overs} ov)`).join(', ')}`)
      : null,
  );
}

// ---- predictions --------------------------------------------------------------------------

const BUCKETS = ['0-5', '6-10', '11+'];
let pendingBucket = null;
let predNote = null; // { text, bad }: kept in state because the form re-renders when the open over changes

function currentPick() {
  const o = S.openOver;
  if (!o?.open) return null;
  return S.mine.find((p) => p.game === o.game && p.innings === o.innings && p.over === o.over) || null;
}

function renderPredict() {
  const box = $('#predict');
  const o = S.openOver;
  if (!session.user) {
    fill(box, h('div', { class: 'pred' },
      h('h2', {}, 'Predict the next over'),
      h('p', { class: 'hint' }, 'Pick how many runs the next over will bring. Right bucket scores 10 points, a neighbouring bucket 3.'),
      h('button', { class: 'btn', type: 'button', onClick: () => openAuth('login') }, 'Sign in to predict'),
    ), mineTable());
    return;
  }
  if (!o) return;
  if (!o.open) {
    fill(box, h('div', { class: 'pred' }, h('h2', {}, 'No overs left to predict'), h('p', { class: 'hint' }, 'This game has no upcoming overs. Predictions reopen when the next game starts.')), mineTable());
    return;
  }
  const picked = currentPick();
  const choice = picked ? picked.bucket : pendingBucket;
  fill(box, 
    h('form', { class: 'pred', id: 'pred-form', onSubmit: submitPrediction },
      h('h2', {}, `Over ${o.over + 1}, innings ${o.innings}`),
      h('p', { class: 'hint' }, 'Predictions lock when the first ball of the over is bowled. Right bucket scores 10 points, a neighbouring bucket 3.'),
      h('fieldset', { class: 'buckets' },
        h('legend', {}, 'How many runs will this over bring?'),
        BUCKETS.map((b) => h('label', { class: 'bucket' },
          h('input', { type: 'radio', name: 'bucket', value: b, checked: choice === b, disabled: !!picked, onChange: () => { pendingBucket = b; $('#pred-save').disabled = false; } }),
          bucketLabel(b), h('small', {}, 'runs'))),
      ),
      picked
        ? h('p', { class: 'saved' }, `Saved: ${bucketLabel(picked.bucket)} runs. Locked in for this over.`)
        : h('button', { class: 'btn', id: 'pred-save', type: 'submit', disabled: !pendingBucket }, 'Save prediction'),
      h('p', { id: 'pred-note', class: `form-note${predNote?.bad ? ' bad' : ''}`, role: 'status' }, predNote?.text || ''),
    ),
    mineTable(),
  );
}

function mineTable() {
  const rows = [...S.mine].reverse().slice(0, 8);
  if (!session.user || !rows.length) return h('span');
  return h('table', { class: 'tbl' },
    h('caption', {}, 'Your predictions'),
    h('thead', {}, h('tr', {}, ['Over', 'Your pick', 'Actual', 'Points'].map((t) => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, rows.map((p) => h('tr', {},
      h('td', {}, `${p.over + 1} (inn ${p.innings})`),
      h('td', {}, bucketLabel(p.bucket)),
      h('td', {}, p.status === 'scored' ? `${p.actualRuns} runs` : p.status === 'void' ? 'void' : 'waiting'),
      h('td', { class: 'strong' }, p.points === null || p.points === undefined ? '-' : p.points),
    ))),
  );
}

async function submitPrediction(e) {
  e.preventDefault();
  const o = S.openOver;
  if (!pendingBucket || !o?.open) return;
  const btn = $('#pred-save');
  btn.disabled = true;
  predNote = null;
  try {
    const r = await api(`/api/matches/${S.matchId}/predictions`, { method: 'POST', body: { innings: o.innings, over: o.over, bucket: pendingBucket } });
    S.mine.push({ game: r.game, innings: r.innings, over: r.over, bucket: r.bucket, status: 'pending', points: null });
    pendingBucket = null;
    toast('Prediction saved');
  } catch (err) {
    if (err.code === 'over_locked') {
      predNote = { bad: true, text: 'That over had just started, so your pick was not saved. Your choice is kept for the next over: save it to confirm.' };
      refreshOver();
    } else if (err.code === 'already_predicted') {
      loadMine();
    } else if (err.status === 401) {
      openAuth('login');
    } else {
      predNote = { bad: true, text: errText(err, 'Could not save your prediction. Try again.') };
    }
  }
  schedule('predict');
}

function renderLeaderboard() {
  const box = $('#leaderboard');
  if (!S.leaderboard.length) {
    fill(box, h('p', { class: 'empty' }, 'No predictions scored yet. Be the first on the board.'));
    return;
  }
  const uid = session.user?.id;
  const rows = S.leaderboard.slice(0, 10);
  const meInList = rows.some((r) => r.userId === uid);
  const list = meInList || !S.me ? rows : [...rows, S.me];
  fill(box, h('table', { class: 'tbl' },
    h('caption', { class: 'visually-hidden' }, 'Prediction leaderboard'),
    h('thead', {}, h('tr', {}, ['Fan', 'Points', 'Right'].map((t) => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, list.map((r) => h('tr', { class: r.userId === uid ? 'me' : '' },
      h('td', {}, `${r.rank}. ${r.name}`), h('td', { class: 'strong' }, r.points), h('td', {}, `${r.correct} of ${r.scored}`),
    ))),
  ));
}

// ---- chat ----------------------------------------------------------------------------------

function renderChat() {
  const ol = $('#chat-log');
  const nearBottom = ol.scrollHeight - ol.scrollTop - ol.clientHeight < 80;
  if (!S.chat.length) {
    fill(ol, h('li', { class: 'empty' }, 'No messages yet. Say something about the match.'));
  } else {
    const me = session.user?.id;
    fill(ol, ...S.chat.map((m) => h('li', { class: `msg${m.userId === me ? ' mine' : ''}` }, h('b', {}, m.name), m.text, h('time', {}, fmtTime(m.ts)))));
  }
  if (nearBottom) ol.scrollTop = ol.scrollHeight;
  const badge = $('#chat-badge');
  badge.hidden = S.unread === 0;
  badge.textContent = S.unread > 9 ? '9+' : String(S.unread);
}

let chatCooldown = 0;
function chatNote(text, bad = false) {
  const n = $('#chat-note');
  n.textContent = text;
  n.className = `form-note${bad ? ' bad' : ''}`;
}

function addChat(msg) {
  if (S.chat.some((m) => m.id === msg.id)) return;
  S.chat.push(msg);
  if (S.chat.length > 200) S.chat.shift();
  if (S.tab !== 'chat' && msg.userId !== session.user?.id) S.unread += 1;
  schedule('chat');
}

async function sendChat(e) {
  e.preventDefault();
  if (!session.user) return openAuth('login');
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text || chatCooldown) return;
  const btn = $('#chat-send');
  btn.disabled = true;
  chatNote('');
  try {
    const r = await api(`/api/matches/${S.matchId}/chat`, { method: 'POST', body: { text } });
    input.value = '';
    addChat(r.message);
  } catch (err) {
    if (err.status === 422) chatNote(`${err.message}. Keep it about the cricket.`, true);
    else if (err.status === 429) startCooldown(err.retryAfterSec || 5);
    else if (err.status === 401) openAuth('login');
    else chatNote(errText(err, 'Could not send. Try again.'), true);
  } finally {
    if (!chatCooldown) btn.disabled = false;
  }
}

function startCooldown(seconds) {
  const btn = $('#chat-send');
  chatCooldown = seconds;
  btn.disabled = true;
  const tick = () => {
    if (chatCooldown <= 0) {
      btn.disabled = false;
      chatNote('');
      return;
    }
    chatNote(`You can post 5 messages every 10 seconds. Try again in ${chatCooldown}s.`, true);
    chatCooldown -= 1;
    setTimeout(tick, 1000);
  };
  tick();
}

// ---- ask the match ---------------------------------------------------------------------------

const EXAMPLES = ['Who is the top scorer?', 'How many sixes so far?', 'What is the run rate?', 'Who got out last?', 'How many wickets have fallen?'];
const SOURCE_LABEL = { rules: 'From the scorecard', llm: 'AI answer, checked against the scorecard', refusal: "Not in this match's data" };

function renderAsk() {
  const ol = $('#ask-log');
  fill(ol, ...S.asks.flatMap((x) => [
    h('li', { class: 'q' }, x.q),
    h('li', { class: `a${x.source === 'refusal' ? ' refused' : ''}` },
      h('p', {}, x.pending ? 'Checking the scorecard…' : x.a),
      x.pending ? null : h('small', {}, SOURCE_LABEL[x.source] || '')),
  ]));
  ol.lastElementChild?.scrollIntoView({ block: 'nearest' });
}

async function ask(question) {
  const note = $('#ask-note');
  note.textContent = '';
  note.className = 'form-note';
  const item = { q: question, a: '', source: '', pending: true };
  S.asks.push(item);
  schedule('ask');
  try {
    const r = await api(`/api/matches/${S.matchId}/ask`, { method: 'POST', body: { question } });
    Object.assign(item, { a: r.answer, source: r.source, pending: false });
    if ($('#ask-speak').checked && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(r.answer);
      u.lang = 'en-IN';
      speechSynthesis.speak(u);
    }
  } catch (err) {
    S.asks.pop();
    note.textContent = err.status === 429 ? `Too many questions. Try again in ${err.retryAfterSec || 10}s.` : errText(err, 'Could not get an answer. Try again.');
    note.className = 'form-note bad';
  }
  schedule('ask');
}

// ---- account ----------------------------------------------------------------------------------

function renderAccount() {
  const b = $('#account');
  b.textContent = session.user ? 'Sign out' : 'Sign in';
  b.setAttribute('aria-label', session.user ? `Sign out ${session.user.name}` : 'Sign in');
}

let authMode = 'login';
function setAuthMode(mode) {
  authMode = mode;
  const signup = mode === 'signup';
  $('#auth-title').textContent = signup ? 'Create account' : 'Sign in';
  $('#auth-submit').textContent = signup ? 'Create account' : 'Sign in';
  $('#auth-name-row').hidden = !signup;
  $('#auth-password').autocomplete = signup ? 'new-password' : 'current-password';
  $('#auth-mode-login').setAttribute('aria-pressed', String(!signup));
  $('#auth-mode-signup').setAttribute('aria-pressed', String(signup));
  $('#auth-error').textContent = '';
}

function openAuth(mode = 'login') {
  setAuthMode(mode);
  const dlg = $('#auth');
  if (!dlg.open) dlg.showModal();
  $('#auth-email').focus();
}

async function submitAuth(e) {
  e.preventDefault();
  const err = $('#auth-error');
  err.textContent = '';
  const email = $('#auth-email').value.trim();
  const password = $('#auth-password').value;
  const name = $('#auth-name').value.trim();
  if (!email || !password) { err.textContent = 'Enter your email and password.'; return; }
  if (authMode === 'signup' && !name) { err.textContent = 'Enter a name. It shows next to your chat messages.'; return; }
  if (password.length < 8) { err.textContent = 'Passwords have at least 8 characters.'; return; }
  const btn = $('#auth-submit');
  btn.disabled = true;
  try {
    const r = await api(authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login', { method: 'POST', body: authMode === 'signup' ? { email, password, name } : { email, password } });
    session.set(r.token, r.user);
    $('#auth').close();
    $('#auth-password').value = '';
    toast(`Signed in as ${r.user.name}`);
  } catch (ex) {
    const map = {
      invalid_credentials: 'Email or password is wrong.',
      email_taken: 'That email already has an account. Sign in instead.',
      invalid_email: 'Enter a valid email address.',
      invalid_password: 'Passwords have 8 to 128 characters.',
    };
    err.textContent = map[ex.code] || (ex.status === 429 ? `Too many attempts. Try again in ${ex.retryAfterSec || 30}s.` : errText(ex, 'Could not sign in. Try again.'));
  } finally {
    btn.disabled = false;
  }
}

function onSessionChange() {
  pendingBucket = null;
  predNote = null;
  S.mine = [];
  S.me = null;
  schedule('account', 'predict', 'leaderboard', 'chat');
  if (session.user) { loadMine(); loadLeaderboard(); }
}

// ---------------------------------------------------------------------------------------
// data loading
// ---------------------------------------------------------------------------------------

const cacheKey = (id) => `kb.cache.${id}`;
function saveCache() {
  if (!S.match) return;
  safeSet(cacheKey(S.matchId), JSON.stringify({ at: Date.now(), match: S.match, score: S.score, result: S.result, scorecard: S.scorecard, summaries: S.summaries }));
}

async function loadMatches() {
  try {
    const r = await api('/api/matches');
    S.matches = r.matches;
    safeSet('kb.matches', JSON.stringify(r.matches));
  } catch {
    try { S.matches = JSON.parse(safeGet('kb.matches') || '[]'); } catch { S.matches = []; }
  }
  const sel = $('#match-select');
  fill(sel, ...S.matches.map((m) => h('option', { value: m.id }, m.title)));
  if (!S.matches.some((m) => m.id === S.matchId)) S.matchId = S.matches[0]?.id || 'demo';
  sel.value = S.matchId;
}

function resetMatchState() {
  Object.assign(S, { match: null, game: 0, score: null, result: null, lastSeq: 0, feed: [], viewers: 0, scorecard: null, scInnings: null, summaries: [],
    openOver: null, mine: [], leaderboard: [], lbTotal: 0, me: null, chat: [], unread: 0, asks: [], event: null, scOfflineAt: null });
  pendingBucket = null;
}

async function loadMatch(id) {
  const token = ++loadToken;
  sock?.close();
  sock = null;
  S.matchId = id;
  safeSet('kb.match', id);
  resetMatchState();
  fill($('#board'), h('p', { class: 'board-empty' }, 'Loading the match…'));
  try {
    const detail = await api(`/api/matches/${id}`);
    const since = Math.max(0, detail.latestSeq - 60);
    const [balls, chat, lb] = await Promise.all([
      api(`/api/matches/${id}/balls?since=${since}`),
      api(`/api/matches/${id}/chat?limit=50`),
      api(`/api/matches/${id}/leaderboard`),
    ]);
    if (token !== loadToken) return; // the user switched match while this was loading
    S.match = detail;
    S.game = detail.game;
    S.result = detail.status === 'completed' ? detail.result : null;
    S.openOver = detail.openOver;
    S.feed = balls.balls.filter((b) => b.game === detail.game).reverse();
    S.score = S.feed[0]?.score || detail.score;
    S.lastSeq = Math.max(detail.latestSeq, ...balls.balls.map((b) => b.seq), 0);
    S.chat = chat.messages;
    S.leaderboard = lb.leaderboard;
    S.lbTotal = lb.total;
    S.me = lb.me;
    notice('');
  } catch (err) {
    if (token !== loadToken) return;
    if (!restoreFromCache(id)) {
      notice(`${errText(err, 'Could not load the match.')} Retrying…`);
      fill($('#board'), h('p', { class: 'board-empty' }, 'Could not load the match.'));
      setTimeout(() => token === loadToken && loadMatch(id), 4000);
      return;
    }
    S.status = 'offline';
    schedule('status');
    renderAll();
    return;
  }
  renderAll();
  loadMine();
  if (S.tab === 'scorecard') loadScorecard();
  startSocket(token);
}

/** Offline: show the last scorecard we saved. Returns false when nothing is cached. */
function restoreFromCache(id) {
  let c = null;
  try { c = JSON.parse(safeGet(cacheKey(id)) || 'null'); } catch { c = null; }
  if (!c?.scorecard) return false;
  Object.assign(S, { match: c.match, game: c.match.game, score: c.score, result: c.result, scorecard: c.scorecard, summaries: c.summaries || [], scOfflineAt: c.at });
  notice('You are offline. Showing the scorecard saved on this device. Live updates return when you reconnect.');
  setTab('scorecard');
  return true;
}

async function loadScorecard() {
  if (!S.match) return;
  S.scLoading = !S.scorecard;
  schedule('scorecard');
  try {
    const r = await api(`/api/matches/${S.matchId}/scorecard`);
    S.scorecard = r;
    S.summaries = r.summaries || [];
    S.scOfflineAt = null;
    saveCache();
  } catch {
    if (S.scorecard) S.scOfflineAt = S.scOfflineAt || Date.now();
  }
  S.scLoading = false;
  schedule('scorecard');
}

let scTimer = 0;
const refreshScorecardSoon = () => { clearTimeout(scTimer); scTimer = setTimeout(loadScorecard, 700); };

let overTimer = 0;
function refreshOver() {
  clearTimeout(overTimer);
  overTimer = setTimeout(async () => {
    try {
      S.openOver = await api(`/api/matches/${S.matchId}/predictions/open`);
      schedule('predict');
    } catch { /* the next ball retries */ }
  }, 250);
}

async function loadMine() {
  if (!session.user || !S.match) return;
  try {
    const r = await api(`/api/matches/${S.matchId}/predictions/mine`);
    S.mine = r.predictions;
    schedule('predict');
  } catch { /* signed out or offline */ }
}

async function loadLeaderboard() {
  try {
    const r = await api(`/api/matches/${S.matchId}/leaderboard`);
    S.leaderboard = r.leaderboard;
    S.lbTotal = r.total;
    S.me = r.me;
    schedule('leaderboard');
  } catch { /* keep what we have */ }
}

// ---------------------------------------------------------------------------------------
// live socket
// ---------------------------------------------------------------------------------------

let replayUntil = 0; // balls up to this seq are catch-up, not live: no banners or alerts
let replayCount = 0;
let filling = false;
let held = [];

function startSocket(token) {
  sock = connect({
    matchId: S.matchId,
    getSince: () => S.lastSeq,
    onStatus: (st) => {
      if (token !== loadToken) return;
      S.status = st;
      schedule('status');
      if (st === 'reconnecting') announce('Connection lost. Reconnecting.');
    },
    onMessage: (m) => token === loadToken && onMessage(m),
  });
}

function onMessage(m) {
  switch (m.type) {
    case 'hello':
      if (m.latestSeq < S.lastSeq) { loadMatch(S.matchId); return; } // server restarted with fresh data
      replayUntil = m.since !== null && m.since < m.latestSeq ? m.latestSeq : 0;
      replayCount = 0;
      break;
    case 'ball':
      onBall(m);
      break;
    case 'commentary': {
      const b = S.feed.find((x) => x.seq === m.ballSeq);
      if (b) { b.commentary = m.text; schedule('feed'); }
      break;
    }
    case 'over_complete':
      loadMine();
      refreshOver();
      break;
    case 'leaderboard':
      S.leaderboard = m.leaderboard;
      S.lbTotal = m.total;
      schedule('leaderboard');
      if (session.user) setTimeout(loadMine, Math.random() * 4000); // jittered so a whole room does not refetch at once
      break;
    case 'match_end':
      S.result = m.result;
      schedule('board');
      announce(`Match over. ${m.result}`);
      refreshOver();
      break;
    case 'chat':
      addChat(m);
      break;
    case 'summary':
      S.summaries = [...S.summaries.filter((x) => x.innings !== m.innings), { innings: m.innings, summary: m.summary, highlights: m.highlights, source: m.source }];
      schedule('scorecard');
      break;
    case 'viewers':
      S.viewers = m.count;
      schedule('board');
      break;
    default:
  }
}

async function onBall(b) {
  if (b.seq <= S.lastSeq) return; // duplicate: already applied
  if (filling) { held.push(b); return; }
  if (b.seq > S.lastSeq + 1) { await fillGap(b); return; }
  applyBall(b);
}

/** A seq is missing (should not happen after replay): fetch the gap over REST, in order. */
async function fillGap(trigger) {
  filling = true;
  held.push(trigger);
  try {
    const r = await api(`/api/matches/${S.matchId}/balls?since=${S.lastSeq}`);
    for (const b of r.balls) if (b.seq > S.lastSeq) applyBall(b, false);
  } catch { /* fall through; held balls below may still apply */ }
  filling = false;
  const queue = held.sort((a, b) => a.seq - b.seq);
  held = [];
  for (const b of queue) if (b.seq === S.lastSeq + 1) applyBall(b);
}

function applyBall(b, live = true) {
  if (b.seq <= S.lastSeq) return;
  const replay = !live || b.seq <= replayUntil;
  if (b.game !== S.game) {
    S.game = b.game;
    S.feed = [];
    S.result = null;
    S.scorecard = null;
    S.scInnings = null;
    S.summaries = [];
    if (S.tab === 'scorecard') loadScorecard();
  }
  S.lastSeq = b.seq;
  S.score = b.score;
  S.result = null;
  S.feed.unshift(b);
  if (S.feed.length > FEED_MAX) S.feed.length = FEED_MAX;
  S.newestSeq = b.seq;
  S.justBall = !replay;

  if (replay) {
    replayCount += 1;
    if (b.seq === replayUntil) { toast(`Caught up on ${plural(replayCount, 'ball')}`); announce(`Caught up on ${plural(replayCount, 'ball')}`); }
  } else {
    reactToBall(b);
  }
  schedule('board', 'feed');
  if (b.event?.overComplete || b.delivery === 1) refreshOver();
  if (S.tab === 'scorecard') refreshScorecardSoon();
  if (!replay) setTimeout(() => { if (S.newestSeq === b.seq) { S.justBall = false; } }, 700);
}

let eventTimer = 0;
function reactToBall(b) {
  let ev = null;
  if (b.wicket) ev = { cls: 'wicket', title: 'Wicket', detail: `${b.dismissal.playerOut}, ${b.dismissal.kind}` };
  else if (b.boundary === 6) ev = { cls: 'six', title: 'Six', detail: b.batter };
  else if (b.boundary === 4) ev = { cls: 'four', title: 'Four', detail: b.batter };
  if (ev) {
    S.event = ev;
    clearTimeout(eventTimer);
    eventTimer = setTimeout(() => { S.event = null; schedule('board'); }, 2800);
    announce(`${ev.title}. ${ev.detail}. ${b.score.battingTeam} ${b.score.runs} for ${b.score.wickets}`);
  } else if (b.event?.overComplete) {
    announce(`End of over ${b.over + 1}. ${b.score.battingTeam} ${b.score.runs} for ${b.score.wickets}`);
  }
  if (b.wicket) wicketAlert(b);
}

// ---- wicket alerts (notifications while the tab is in the background) ------------------------------

const alertsOn = () => safeGet('kb.alerts') === '1' && 'Notification' in window && Notification.permission === 'granted';

async function wicketAlert(b) {
  if (!alertsOn() || !document.hidden) return; // a visible tab already shows the banner
  const reg = await navigator.serviceWorker?.getRegistration();
  const title = `Wicket! ${b.dismissal.playerOut} is out`;
  const body = `${b.score.battingTeam} ${b.score.runs}/${b.score.wickets} after ${b.score.oversText} overs`;
  if (reg) reg.showNotification(title, { body, tag: `wicket-${b.matchId}-${b.seq}`, icon: '/icon-192.png', vibrate: [120, 60, 120] });
  else new Notification(title, { body });
}

function renderAlertsButton() {
  const btn = $('#alerts');
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return;
  btn.hidden = false;
  const on = alertsOn();
  btn.setAttribute('aria-pressed', String(on));
  btn.textContent = on ? 'Wicket alerts on' : 'Wicket alerts off';
}

async function toggleAlerts() {
  if (alertsOn()) {
    safeSet('kb.alerts', '0');
  } else {
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (perm === 'granted') { safeSet('kb.alerts', '1'); toast('You will get an alert for each wicket while this tab is in the background'); }
    else toast('Notifications are blocked. Allow them in your browser settings to get wicket alerts.');
  }
  renderAlertsButton();
}

// ---------------------------------------------------------------------------------------
// tabs and wiring
// ---------------------------------------------------------------------------------------

function setTab(name) {
  if (!TABS.includes(name)) return;
  S.tab = name;
  for (const t of TABS) {
    const sel = t === name;
    const tab = $(`#tab-${t}`);
    tab.setAttribute('aria-selected', String(sel));
    tab.tabIndex = sel ? 0 : -1;
    $(`#panel-${t}`).hidden = !sel;
  }
  if (name === 'scorecard') loadScorecard();
  if (name === 'predict') { loadMine(); refreshOver(); }
  if (name === 'chat') { S.unread = 0; schedule('chat'); requestAnimationFrame(() => { const l = $('#chat-log'); l.scrollTop = l.scrollHeight; }); }
  if (name === 'ask') schedule('ask');
}

function renderAll() {
  RENDER.status();
  RENDER.board();
  RENDER.feed();
  RENDER.scorecard();
  RENDER.predict();
  RENDER.leaderboard();
  RENDER.chat();
  RENDER.ask();
  RENDER.account();
}

function bind() {
  $$('[role="tab"]').forEach((tab) => {
    tab.addEventListener('click', () => setTab(tab.dataset.tab));
    tab.addEventListener('keydown', (e) => {
      const i = TABS.indexOf(tab.dataset.tab);
      const next = { ArrowRight: (i + 1) % TABS.length, ArrowLeft: (i + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      setTab(TABS[next]);
      $(`#tab-${TABS[next]}`).focus();
    });
  });

  $('#match-select').addEventListener('change', (e) => loadMatch(e.target.value));
  $('#account').addEventListener('click', () => {
    if (session.user) { session.clear(); toast('Signed out'); } else openAuth('login');
  });
  $('#alerts').addEventListener('click', toggleAlerts);

  $('#auth-mode-login').addEventListener('click', () => setAuthMode('login'));
  $('#auth-mode-signup').addEventListener('click', () => setAuthMode('signup'));
  $('#auth-cancel').addEventListener('click', () => $('#auth').close());
  $('#auth-form').addEventListener('submit', submitAuth);

  $('#chat-form').addEventListener('submit', sendChat);

  const examples = $('#ask-examples');
  fill(examples, EXAMPLES.map((q) => h('li', {}, h('button', { type: 'button', onClick: () => ask(q) }, q))));
  $('#ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#ask-input');
    const q = input.value.trim();
    if (q.length < 3) return;
    input.value = '';
    ask(q);
  });
  setupVoice();

  session.onChange(onSessionChange);
  window.addEventListener('offline', () => { S.status = 'offline'; schedule('status'); });
}

/** Voice "Ask the match": the browser's speech recognition fills the question, then it is asked as normal. */
function setupVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const mic = $('#ask-mic');
  if (!SR) return; // not supported (e.g. Firefox): the button stays hidden
  mic.hidden = false;
  let rec = null;
  mic.addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    rec = new SR();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    mic.textContent = 'Listening…';
    mic.setAttribute('aria-pressed', 'true');
    rec.onresult = (e) => {
      const text = e.results[0][0].transcript.trim();
      if (text) ask(text);
    };
    rec.onerror = (e) => {
      const n = $('#ask-note');
      n.textContent = e.error === 'not-allowed' ? 'Microphone access is blocked. Allow it in your browser settings to ask by voice.' : 'Could not hear that. Try again or type your question.';
      n.className = 'form-note bad';
    };
    rec.onend = () => { rec = null; mic.textContent = 'Speak'; mic.setAttribute('aria-pressed', 'false'); };
    rec.start();
  });
}

async function init() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  bind();
  renderAlertsButton();
  S.matchId = safeGet('kb.match') || 'demo';
  RENDER.account();
  await loadMatches();
  await loadMatch(S.matchId);
}

init();
