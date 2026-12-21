// The WebSocket hub: rooms keyed by matchId, fan-out of pre-encoded frames,
// heartbeats to evict dead sockets, and a viewers counter.
//
// A broadcast serialises the message once and writes the SAME Buffer to every
// socket in the room. Per-ball cost is O(fans) socket writes and O(1) JSON.

import { textFrame } from './ws.js';

export class Hub {
  constructor({ heartbeatMs = 25_000, viewersMs = 10_000, log } = {}) {
    this.rooms = new Map(); // matchId -> Set<WsConnection>
    this.log = log;
    this.sent = 0;
    this._timers = [];
    if (heartbeatMs > 0) {
      this._timers.push(setInterval(() => this._heartbeat(), heartbeatMs));
    }
    if (viewersMs > 0) {
      this._timers.push(
        setInterval(() => {
          for (const matchId of this.rooms.keys()) this.broadcast(matchId, { type: 'viewers', matchId, count: this.count(matchId) });
        }, viewersMs),
      );
    }
    for (const t of this._timers) t.unref?.();
  }

  join(matchId, conn) {
    let room = this.rooms.get(matchId);
    if (!room) this.rooms.set(matchId, (room = new Set()));
    room.add(conn);
    conn.meta.matchId = matchId;
    conn.once('close', () => this.leave(matchId, conn));
  }

  leave(matchId, conn) {
    const room = this.rooms.get(matchId);
    if (!room) return;
    room.delete(conn);
    if (room.size === 0) this.rooms.delete(matchId);
  }

  count(matchId) {
    if (matchId) return this.rooms.get(matchId)?.size ?? 0;
    let n = 0;
    for (const room of this.rooms.values()) n += room.size;
    return n;
  }

  countByIp(ip) {
    let n = 0;
    for (const room of this.rooms.values()) for (const c of room) if (c.ip === ip) n += 1;
    return n;
  }

  /** Send one JSON message (object or pre-serialised string) to everyone watching a match. */
  broadcast(matchId, message) {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return 0;
    const frame = textFrame(typeof message === 'string' ? message : JSON.stringify(message));
    let delivered = 0;
    for (const conn of room) if (conn.send(frame)) delivered += 1;
    this.sent += delivered;
    return delivered;
  }

  _heartbeat() {
    for (const room of this.rooms.values()) {
      for (const conn of room) {
        if (!conn.alive) {
          conn.terminate(); // missed a full interval: half-open socket (common on mobile networks)
          continue;
        }
        conn.alive = false;
        conn.ping();
      }
    }
  }

  closeAll(code = 1001, reason = 'server shutting down') {
    for (const t of this._timers) clearInterval(t);
    for (const room of this.rooms.values()) for (const conn of room) conn.close(code, reason);
    this.rooms.clear();
  }
}
