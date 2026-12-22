// A WebSocket that never gives up and never loses a ball.
//
// On every (re)connect it asks for `since=<last seq we applied>`; the server replays every
// ball after that seq, in order, before any live ball. The caller owns the cursor
// (getSince) so it is only advanced when a ball was actually applied.

export function connect({ matchId, getSince, onMessage, onStatus }) {
  let ws = null;
  let closed = false;
  let attempt = 0;
  let retryTimer = null;
  let pingTimer = null;
  let pongTimer = null;

  const setStatus = (s) => onStatus(s);

  function open() {
    if (closed) return;
    clearTimeout(retryTimer);
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const since = getSince();
    ws = new WebSocket(`${proto}//${location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${since}`);
    setStatus(attempt === 0 ? 'connecting' : 'reconnecting');

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'hello') {
        attempt = 0;
        setStatus('live');
      }
      if (msg.type === 'pong') clearTimeout(pongTimer);
      onMessage(msg);
    });

    ws.addEventListener('close', () => {
      stopPing();
      if (closed) return;
      setStatus(navigator.onLine ? 'reconnecting' : 'offline');
      attempt += 1;
      const delay = Math.min(8000, 500 * 2 ** Math.min(attempt, 5)) * (0.75 + Math.random() * 0.5); // backoff + jitter
      retryTimer = setTimeout(open, delay);
    });
    ws.addEventListener('error', () => ws.close());

    // Half-open sockets are common on mobile networks: the browser thinks it is connected
    // but nothing flows. An application ping every 15s must be answered within 8s.
    stopPing();
    pingTimer = setInterval(() => {
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
      clearTimeout(pongTimer);
      pongTimer = setTimeout(() => ws?.close(), 8000);
    }, 15_000);
  }

  function stopPing() {
    clearInterval(pingTimer);
    clearTimeout(pongTimer);
  }

  // Waking the phone or regaining signal: do not wait out the backoff timer.
  const nudge = () => {
    if (closed) return;
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      attempt = 0;
      open();
    }
  };
  window.addEventListener('online', nudge);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && nudge());
  window.addEventListener('offline', () => setStatus('offline'));

  open();
  return {
    close() {
      closed = true;
      stopPing();
      clearTimeout(retryTimer);
      window.removeEventListener('online', nudge);
      ws?.close();
    },
  };
}
