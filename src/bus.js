// The "bus" is how one instance tells the others what happened.
//
// LocalBus is the single-instance implementation: everything is a no-op and
// this instance is always the leader. RedisBus (redis-bus.js) has the same
// surface and replicates every state change over Redis pub/sub, so a second
// instance can serve the same room of fans.
//
// Surface:
//   start()                    connect / catch up
//   publish(event)             tell the other instances
//   onEvent(fn)                receive events published by OTHER instances
//   isLeader()                 only the leader runs the ball simulator
//   claim(key, ttlSec)         atomic "first caller wins" (cluster-wide)
//   runOnLeader(name, args)    execute a command on the leader instance
//   limiter(name, opts)        rate limiter shared across instances
//   close()

import { SlidingWindow } from './ratelimit.js';

export class LocalBus {
  constructor() {
    this.kind = 'local';
    this._handler = null;
  }
  async start() {}
  publish() {}
  onEvent(fn) {
    this._handler = fn;
  }
  isLeader() {
    return true;
  }
  async claim() {
    return true;
  }
  async runOnLeader(_name, _args, localFn) {
    return localFn();
  }
  limiter(_name, opts) {
    return new SlidingWindow(opts);
  }
  info() {
    return { kind: this.kind, leader: true };
  }
  async close() {}
}
