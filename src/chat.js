// Fan chat (M5).
//
// Order of checks for POST /chat, cheapest and most decisive first:
//   1. validate the text                         -> 400
//   2. local moderation rules (free, instant)    -> 422  (counts toward a generous "attempts" limit)
//   3. rate limit: 5 messages / 10 s / fan       -> 429  (sliding window, exact)
//   4. LLM moderation (can take ~1s)             -> 422  (frees the rate-limit slot again)
//   5. store, then fan out to the room           -> 201
// Abuse is therefore rejected without spending an LLM call, and a blocked
// message never uses up one of the fan's five slots.

import { HttpError, uid, cleanText } from './util.js';
import { moderateLocal } from './ai/moderation.js';

export function createChat({ db, hub, bus, moderator, cfg }) {
  const limiter = bus.limiter('chat', { max: cfg.chat.max, windowMs: cfg.chat.windowMs });
  const attempts = bus.limiter('chat-attempts', { max: cfg.chat.attemptsMax, windowMs: cfg.chat.windowMs });
  let inserted = 0;

  const q = {
    insert: db.prepare('INSERT INTO chat (id, match_id, user_id, user_name, text, ts) VALUES (?,?,?,?,?,?)'),
    recent: db.prepare('SELECT id, match_id AS matchId, user_id AS userId, user_name AS name, text, ts FROM chat WHERE match_id = ? ORDER BY rowid DESC LIMIT ?'),
    prune: db.prepare('DELETE FROM chat WHERE match_id = ? AND rowid NOT IN (SELECT rowid FROM chat WHERE match_id = ? ORDER BY rowid DESC LIMIT 500)'),
  };

  const blocked = (v) =>
    new HttpError(422, 'message_blocked', `Message blocked: ${v.reason || 'violates chat rules'}`, { category: v.category, moderation: v.source });

  async function post(matchId, user, rawText) {
    if (typeof rawText !== 'string') throw new HttpError(400, 'invalid_text', 'text must be a string');
    const text = cleanText(rawText, cfg.chat.maxLength + 1);
    if (!text) throw new HttpError(400, 'empty_text', 'Message is empty');
    if (text.length > cfg.chat.maxLength) throw new HttpError(400, 'text_too_long', `Messages are limited to ${cfg.chat.maxLength} characters`);

    const att = await attempts.hit(user.id);
    if (!att.ok) {
      throw new HttpError(429, 'rate_limited', 'Too many messages, slow down', { retryAfterSec: Math.ceil(att.retryAfterMs / 1000) });
    }

    const local = moderateLocal(text);
    if (!local.allowed) throw blocked(local);

    const slot = await limiter.hit(user.id);
    if (!slot.ok) {
      throw new HttpError(429, 'rate_limited', `You can send ${cfg.chat.max} messages every ${cfg.chat.windowMs / 1000} seconds`, {
        retryAfterSec: Math.max(1, Math.ceil(slot.retryAfterMs / 1000)),
      });
    }

    const verdict = await moderator.moderate(text);
    if (!verdict.allowed) {
      await limiter.release(user.id, slot.token);
      throw blocked(verdict);
    }

    const msg = { id: uid(), matchId, userId: user.id, name: user.name, text, ts: Date.now() };
    q.insert.run(msg.id, matchId, msg.userId, msg.name, msg.text, msg.ts);
    inserted += 1;
    if (inserted % 100 === 0) q.prune.run(matchId, matchId);
    hub.broadcast(matchId, { type: 'chat', ...msg });
    bus.publish({ t: 'chat', msg });
    return msg;
  }

  function history(matchId, limit = 50) {
    const n = Math.min(200, Math.max(1, Math.trunc(Number(limit)) || 50));
    return q.recent.all(matchId, n).reverse();
  }

  return { post, history };
}
