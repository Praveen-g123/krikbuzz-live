// G1: horizontal scale. A Redis-backed implementation of the bus (see bus.js).
//
// What it gives you when several instances share one database and one Redis:
//   * fan-out     every ball / commentary / chat / summary is PUBLISHed once; every instance
//                 relays it to ITS OWN connected sockets. A fan on instance B sees a ball
//                 produced by instance A.
//   * one writer  a leader lease (SET NX PX + atomic renew) decides which instance runs the
//                 ball simulator, so seq numbers have a single source. If the leader dies the
//                 lease expires and another instance takes over; the database (INSERT OR
//                 IGNORE on (match, seq)) makes even a brief double-leader harmless.
//   * commands    admin /simulate hitting a follower is forwarded to the leader over pub/sub.
//   * rate limits chat / auth / ask limits are shared across instances (sorted-set sliding
//                 window in Lua), so 5 messages per 10 s means 5, not 5 per instance.
//
// If Redis is unreachable the bus degrades instead of crashing: each instance acts as its
// own leader, limits fall back to per-instance, and live fan-out stays per-instance until
// Redis returns. Clients that notice a gap simply reconnect with `since=` and replay.
//
// No npm dependency: a small RESP2 client over node:net (and node:tls for rediss://).

import net from 'node:net';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { SlidingWindow } from './ratelimit.js';

// ---- RESP2 protocol -------------------------------------------------------------------

export class RedisError extends Error {}

function encode(args) {
  const parts = [`*${args.length}\r\n`];
  for (const a of args) {
    const s = String(a);
    parts.push(`$${Buffer.byteLength(s)}\r\n${s}\r\n`);
  }
  return parts.join('');
}

/** Parse one reply starting at `off`. Returns [value, nextOffset] or null if incomplete. */
function parse(buf, off) {
  if (off >= buf.length) return null;
  const type = buf[off];
  const eol = buf.indexOf('\r\n', off);
  if (eol < 0) return null;
  const line = buf.toString('utf8', off + 1, eol);
  const next = eol + 2;
  switch (type) {
    case 0x2b: return [line, next]; // +
    case 0x2d: return [new RedisError(line), next]; // -
    case 0x3a: return [Number(line), next]; // :
    case 0x24: { // $
      const len = Number(line);
      if (len < 0) return [null, next];
      if (buf.length < next + len + 2) return null;
      return [buf.toString('utf8', next, next + len), next + len + 2];
    }
    case 0x2a: { // *
      const n = Number(line);
      if (n < 0) return [null, next];
      const arr = [];
      let p = next;
      for (let i = 0; i < n; i += 1) {
        const r = parse(buf, p);
        if (!r) return null;
        arr.push(r[0]);
        p = r[1];
      }
      return [arr, p];
    }
    default:
      throw new Error(`bad RESP type byte ${type}`);
  }
}

class RedisConn extends EventEmitter {
  constructor(url, { name, log }) {
    super();
    this.u = new URL(url);
    this.name = name;
    this.log = log;
    this.queue = []; // FIFO of { resolve, reject } for replies
    this.buf = Buffer.alloc(0);
    this.ready = false;
    this.closed = false;
    this.attempt = 0;
    this.socket = null;
  }

  connect() {
    return new Promise((resolve) => {
      if (this.closed) return resolve(false);
      const port = Number(this.u.port) || 6379;
      const host = this.u.hostname || '127.0.0.1';
      const sock = this.u.protocol === 'rediss:' ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
      this.socket = sock;
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 15_000);
      let settled = false;
      const settle = (ok) => { if (!settled) { settled = true; resolve(ok); } };

      sock.on(this.u.protocol === 'rediss:' ? 'secureConnect' : 'connect', async () => {
        try {
          if (this.u.password) await this._raw(this.u.username ? ['AUTH', decodeURIComponent(this.u.username), decodeURIComponent(this.u.password)] : ['AUTH', decodeURIComponent(this.u.password)]);
          const db = Number(this.u.pathname.slice(1));
          if (db) await this._raw(['SELECT', db]);
          this.ready = true;
          this.attempt = 0;
          this.emit('ready');
          settle(true);
        } catch (err) {
          this.log?.error(`redis ${this.name} handshake failed`, { error: err.message });
          sock.destroy();
          settle(false);
        }
      });
      sock.on('data', (d) => this._onData(d));
      sock.on('error', (err) => { if (this.attempt === 0) this.log?.warn(`redis ${this.name} error`, { error: err.message }); });
      sock.on('close', () => {
        const wasReady = this.ready;
        this.ready = false;
        for (const q of this.queue.splice(0)) q.reject(new RedisError('connection closed'));
        this.buf = Buffer.alloc(0);
        settle(false);
        if (wasReady) this.emit('down');
        if (this.closed) return;
        this.attempt += 1;
        setTimeout(() => this.connect(), Math.min(5000, 250 * 2 ** Math.min(this.attempt, 5))).unref?.();
      });
    });
  }

  // used during the handshake, before `ready` is set
  _raw(args) {
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.socket.write(encode(args));
    });
  }

  command(...args) {
    if (!this.ready) return Promise.reject(new RedisError('redis not connected'));
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.socket.write(encode(args));
    });
  }

  /** Subscriber connections receive pushes, not replies. */
  send(...args) {
    this.socket?.write(encode(args));
  }

  _onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let off = 0;
    for (;;) {
      let r;
      try {
        r = parse(this.buf, off);
      } catch (err) {
        this.log?.error('redis protocol error', { error: err.message });
        this.socket.destroy();
        return;
      }
      if (!r) break;
      off = r[1];
      const [value] = r;
      if (this.subscriber) {
        if (Array.isArray(value) && value[0] === 'message') this.emit('message', value[1], value[2]);
      } else {
        const waiter = this.queue.shift();
        if (waiter) (value instanceof RedisError ? waiter.reject(value) : waiter.resolve(value));
      }
    }
    this.buf = off ? this.buf.subarray(off) : this.buf;
  }

  close() {
    this.closed = true;
    this.socket?.destroy();
  }
}

// ---- Lua scripts ------------------------------------------------------------------------

const RENEW_LEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE_LEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
// sliding window: drop old hits, refuse if full (and say when the oldest expires), else record
const SLIDING_WINDOW = `
redis.call('zremrangebyscore', KEYS[1], 0, tonumber(ARGV[1]) - tonumber(ARGV[2]))
if redis.call('zcard', KEYS[1]) >= tonumber(ARGV[3]) then
  local oldest = redis.call('zrange', KEYS[1], 0, 0, 'withscores')
  return {0, oldest[2]}
end
redis.call('zadd', KEYS[1], ARGV[1], ARGV[4])
redis.call('pexpire', KEYS[1], ARGV[2])
return {1, 0}`;

const EVENTS = 'kb:events';
const RPC = 'kb:rpc';
const LEADER_KEY = 'kb:leader';

export class RedisBus {
  constructor({ url, instanceId, leaseMs = 6000, log }) {
    this.kind = 'redis';
    this.url = url;
    this.id = instanceId;
    this.leaseMs = leaseMs;
    this.log = log;
    this.cmd = new RedisConn(url, { name: 'cmd', log });
    this.sub = new RedisConn(url, { name: 'sub', log });
    this.sub.subscriber = true;
    this._handler = null;
    this.leader = false;
    this.pending = new Map(); // rpc id -> { resolve, reject, timer }
    this._timer = null;
    this._limiters = [];
  }

  onEvent(fn) {
    this._handler = fn;
  }

  async start() {
    this.sub.on('ready', () => this.sub.send('SUBSCRIBE', EVENTS, RPC, `kb:reply:${this.id}`)); // also re-subscribes after a reconnect
    this.sub.on('message', (channel, payload) => this._onMessage(channel, payload));
    this.cmd.on('ready', () => this._elect());
    this.cmd.on('down', () => this.log?.warn('redis connection lost: running degraded until it returns'));
    // do not hold the whole app hostage to Redis: wait briefly, keep retrying in the background
    await Promise.race([Promise.all([this.cmd.connect(), this.sub.connect()]), new Promise((r) => setTimeout(r, 3000))]);
    this._timer = setInterval(() => this._elect(), Math.max(250, Math.floor(this.leaseMs / 3)));
    this._timer.unref?.();
    await this._elect();
  }

  async _elect() {
    try {
      if (this.leader) {
        const renewed = await this.cmd.command('EVAL', RENEW_LEASE, 1, LEADER_KEY, this.id, this.leaseMs);
        if (renewed !== 1) {
          this.leader = false;
          this.log?.warn('lost leadership', { instance: this.id });
        }
      }
      if (!this.leader) {
        const got = await this.cmd.command('SET', LEADER_KEY, this.id, 'NX', 'PX', this.leaseMs);
        if (got === 'OK') {
          this.leader = true;
          this.log?.info('became leader: this instance now runs the match simulator', { instance: this.id });
          this._handler?.({ t: 'leader' }); // caches may be stale: the engine rebuilds them from the database
        }
      }
    } catch {
      /* Redis down: isLeader() falls back to "me" */
    }
  }

  /** While Redis is unreachable every instance acts alone (duplicates are rejected by the database). */
  isLeader() {
    return this.cmd.ready ? this.leader : true;
  }

  async claim(key, ttlSec) {
    try {
      return (await this.cmd.command('SET', `kb:claim:${key}`, this.id, 'NX', 'EX', ttlSec)) === 'OK';
    } catch {
      return true;
    }
  }

  publish(event) {
    this.cmd.command('PUBLISH', EVENTS, JSON.stringify({ from: this.id, event })).catch(() => {});
  }

  async _onMessage(channel, payload) {
    let msg;
    try {
      msg = JSON.parse(payload);
    } catch {
      return;
    }
    if (channel === EVENTS) {
      if (msg.from !== this.id) this._handler?.(msg.event);
    } else if (channel === RPC) {
      if (!this.isLeader() || msg.from === this.id) return; // only the leader executes commands
      let reply;
      try {
        reply = { id: msg.id, result: await this._handler?.({ t: msg.name, args: msg.args }) };
      } catch (err) {
        reply = { id: msg.id, error: err.message, status: err.status };
      }
      this.cmd.command('PUBLISH', `kb:reply:${msg.from}`, JSON.stringify(reply)).catch(() => {});
    } else if (channel === `kb:reply:${this.id}`) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const e = new Error(msg.error);
        e.status = msg.status;
        p.reject(e);
      } else {
        p.resolve(msg.result);
      }
    }
  }

  /** Run a command on the leader. On the leader itself (or without Redis) it simply runs locally. */
  async runOnLeader(name, args, localFn) {
    if (this.isLeader()) return localFn();
    const id = randomBytes(6).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error('The leader instance did not respond'), { status: 503 }));
      }, 5000);
      this.pending.set(id, { resolve, reject, timer });
      this.cmd.command('PUBLISH', RPC, JSON.stringify({ id, from: this.id, name, args })).catch((err) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  /** Same interface as SlidingWindow, but the counters live in Redis so every instance shares them. */
  limiter(name, { max, windowMs }) {
    const local = new SlidingWindow({ max, windowMs });
    const bus = this;
    const redisKey = (key) => `kb:rl:${name}:${key}`;
    const lim = {
      async hit(key) {
        try {
          const now = Date.now();
          const member = `${now}-${randomBytes(4).toString('hex')}`;
          const [ok, oldest] = await bus.cmd.command('EVAL', SLIDING_WINDOW, 1, redisKey(key), now, windowMs, max, member);
          if (ok === 1) return { ok: true, remaining: 0, retryAfterMs: 0, token: member };
          return { ok: false, remaining: 0, retryAfterMs: Math.max(1, Number(oldest) + windowMs - now), token: null };
        } catch {
          return local.hit(key); // Redis unavailable: per-instance limit beats no limit
        }
      },
      async release(key, token) {
        try {
          await bus.cmd.command('ZREM', redisKey(key), token);
        } catch {
          await local.release(key, token);
        }
      },
      close() { local.close(); },
    };
    this._limiters.push(lim);
    return lim;
  }

  info() {
    return { kind: 'redis', connected: this.cmd.ready && this.sub.ready, leader: this.isLeader(), instance: this.id };
  }

  async close() {
    clearInterval(this._timer);
    for (const l of this._limiters) l.close();
    try {
      if (this.leader && this.cmd.ready) await this.cmd.command('EVAL', RELEASE_LEASE, 1, LEADER_KEY, this.id);
    } catch {
      /* best effort: the lease expires on its own */
    }
    this.leader = false;
    this.cmd.close();
    this.sub.close();
  }
}

export async function createRedisBus({ cfg, log, instanceId }) {
  return new RedisBus({ url: cfg.redisUrl, instanceId, leaseMs: cfg.leaseMs || 6000, log });
}
