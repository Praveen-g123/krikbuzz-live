// A small, dependency-free RFC 6455 WebSocket server implementation.
//
// Why hand-written: the app has to run with zero npm installs, and the parts of
// the protocol we need are small - handshake, masked client frames,
// fragmentation, ping/pong, close. Server -> client frames are never masked and
// are built ONCE per broadcast, then the same Buffer is written to every socket.

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

export const acceptKey = (key) => createHash('sha1').update(key + GUID).digest('base64');

export function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, payload]);
}
export const textFrame = (str) => encodeFrame(OP.TEXT, Buffer.from(str, 'utf8'));

/** Incremental frame parser. Calls back with whole messages and control frames. */
export class FrameParser {
  constructor({ maxPayload = 65536, onMessage, onControl, onError }) {
    this.maxPayload = maxPayload;
    this.onMessage = onMessage;
    this.onControl = onControl;
    this.onError = onError;
    this.buf = Buffer.alloc(0);
    this.frag = null; // { opcode, chunks, size }
    this.failed = false;
  }

  fail(code, reason) {
    this.failed = true;
    this.onError(code, reason);
  }

  push(chunk) {
    if (this.failed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const buf = this.buf;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      let len = b1 & 0x7f;
      let off = 2;
      if (b0 & 0x70) return this.fail(1002, 'reserved bits set');
      if ((b1 & 0x80) === 0) return this.fail(1002, 'client frames must be masked');
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) return this.fail(1009, 'message too big');
        len = Number(big);
        off = 10;
      }
      if (len > this.maxPayload) return this.fail(1009, 'message too big');
      if (opcode >= 0x8 && (len > 125 || !fin)) return this.fail(1002, 'bad control frame');
      if (buf.length < off + 4 + len) return; // wait for the rest of the frame

      const mask = buf.subarray(off, off + 4);
      off += 4;
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i += 1) payload[i] = buf[off + i] ^ mask[i & 3];
      this.buf = buf.subarray(off + len);

      if (opcode >= 0x8) {
        this.onControl(opcode, payload);
        continue;
      }
      if (opcode === OP.CONT) {
        if (!this.frag) return this.fail(1002, 'unexpected continuation');
        this.frag.size += len;
        if (this.frag.size > this.maxPayload) return this.fail(1009, 'message too big');
        this.frag.chunks.push(payload);
        if (fin) {
          const { opcode: op, chunks } = this.frag;
          this.frag = null;
          this.onMessage(op, Buffer.concat(chunks));
        }
      } else if (opcode === OP.TEXT || opcode === OP.BINARY) {
        if (this.frag) return this.fail(1002, 'new message inside fragmented message');
        if (fin) this.onMessage(opcode, payload);
        else this.frag = { opcode, chunks: [payload], size: len };
      } else {
        return this.fail(1002, 'unknown opcode');
      }
    }
  }
}

export class WsConnection extends EventEmitter {
  constructor(socket, { maxPayload = 65536, maxBuffered = 1 << 20, ip = '' } = {}) {
    super();
    this.socket = socket;
    this.ip = ip;
    this.maxBuffered = maxBuffered;
    this.closed = false;
    this.closing = false;
    this.alive = true;
    this.meta = {};
    this.parser = new FrameParser({
      maxPayload,
      onMessage: (op, data) => this.emit('message', op === OP.TEXT ? data.toString('utf8') : data),
      onControl: (op, data) => this._control(op, data),
      onError: (code, reason) => this.close(code, reason),
    });
    socket.on('data', (d) => this.parser.push(d));
    socket.on('error', () => {});
    socket.on('close', () => this._finish());
    socket.on('end', () => socket.end());
  }

  _control(op, data) {
    if (op === OP.PING) this._write(encodeFrame(OP.PONG, data));
    else if (op === OP.PONG) this.alive = true;
    else if (op === OP.CLOSE) {
      const code = data.length >= 2 ? data.readUInt16BE(0) : 1005;
      if (!this.closing) this.close(code === 1005 ? 1000 : code);
      this.socket.end();
    }
  }

  _write(buf) {
    if (this.closed || this.socket.destroyed) return false;
    this.socket.write(buf);
    return true;
  }

  /**
   * Write a pre-encoded frame. A client that cannot keep up (buffered output
   * over the cap) is dropped instead of letting memory grow: it will reconnect
   * with its last `seq` and replay what it missed.
   */
  send(frame) {
    if (this.closed || this.closing) return false;
    if (this.socket.writableLength > this.maxBuffered) {
      this.terminate();
      return false;
    }
    return this._write(frame);
  }
  sendText(str) {
    return this.send(textFrame(str));
  }
  ping() {
    return this._write(encodeFrame(OP.PING, Buffer.alloc(0)));
  }

  close(code = 1000, reason = '') {
    if (this.closed || this.closing) return;
    this.closing = true;
    const r = Buffer.from(reason.slice(0, 100), 'utf8');
    const payload = Buffer.allocUnsafe(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this._write(encodeFrame(OP.CLOSE, payload));
    const t = setTimeout(() => this.terminate(), 2000);
    t.unref?.();
  }

  terminate() {
    this.closing = true;
    this.socket.destroy();
    this._finish();
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

/** Reject an upgrade request with a plain HTTP response. */
export function rejectUpgrade(socket, status, message) {
  const body = JSON.stringify({ error: message });
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

/** Complete the handshake and return a WsConnection, or null if the request was invalid. */
export function acceptUpgrade(req, socket, head, opts) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (req.method !== 'GET' || upgrade !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    rejectUpgrade(socket, 400, 'Bad WebSocket handshake');
    return null;
  }
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      '',
      '',
    ].join('\r\n'),
  );
  socket.setNoDelay(true); // ball updates are tiny: do not let Nagle batch them
  socket.setKeepAlive(true, 30_000);
  socket.setTimeout(0);
  const conn = new WsConnection(socket, opts);
  if (head && head.length) conn.parser.push(head);
  return conn;
}
