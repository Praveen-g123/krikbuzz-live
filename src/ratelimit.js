// Sliding-window rate limiter.
//
// A fixed window ("5 per 10s, reset on the clock") lets a client burst 10
// requests across a window boundary. A sliding log is exact: at most `max`
// events in ANY `windowMs` span. Memory is O(max) per key.
//
// The API is async so a Redis-backed implementation (see bus.js) is a drop-in
// replacement when several instances must share counters.

export class SlidingWindow {
  constructor({ max, windowMs }) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map(); // key -> ascending array of timestamps
    this._sweeper = setInterval(() => this.sweep(), Math.max(windowMs, 5000));
    this._sweeper.unref?.();
  }

  _live(key, t) {
    const arr = this.hits.get(key);
    if (!arr) return [];
    let i = 0;
    while (i < arr.length && arr[i] <= t - this.windowMs) i += 1;
    if (i > 0) arr.splice(0, i);
    if (arr.length === 0) this.hits.delete(key);
    return arr;
  }

  /** Reserve one slot. ok=false means rate limited; retryAfterMs says when a slot frees up. */
  async hit(key, t = Date.now()) {
    const arr = this._live(key, t);
    if (arr.length >= this.max) {
      return { ok: false, remaining: 0, retryAfterMs: Math.max(1, arr[0] + this.windowMs - t), token: null };
    }
    const list = this.hits.get(key) || [];
    list.push(t);
    this.hits.set(key, list);
    return { ok: true, remaining: this.max - list.length, retryAfterMs: 0, token: t };
  }

  /** How many events are currently inside the window (does not record anything). */
  async peek(key, t = Date.now()) {
    return this._live(key, t).length;
  }

  /** Give a reserved slot back (e.g. the message turned out to be blocked). */
  async release(key, token) {
    const arr = this.hits.get(key);
    if (!arr || token == null) return;
    const i = arr.lastIndexOf(token);
    if (i >= 0) arr.splice(i, 1);
    if (arr.length === 0) this.hits.delete(key);
  }

  sweep(t = Date.now()) {
    for (const key of this.hits.keys()) this._live(key, t);
  }

  close() {
    clearInterval(this._sweeper);
  }
}
