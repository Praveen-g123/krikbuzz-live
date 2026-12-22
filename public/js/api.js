// Fetch wrapper + session (bearer token). The token lives in localStorage so a refresh keeps
// the fan signed in. Trade-off: any XSS could read it - which is why the page sends a strict
// Content-Security-Policy (no inline or third-party script) and never uses innerHTML.

import { safeGet, safeSet } from './util.js';

const KEY = 'kb.session';

export class ApiError extends Error {
  constructor(status, data) {
    super(data?.error || `Request failed (${status})`);
    this.status = status;
    this.code = data?.code || 'error';
    this.data = data || {};
    this.retryAfterSec = data?.retryAfterSec || 0;
  }
}

let current = null;
try {
  current = JSON.parse(safeGet(KEY) || 'null');
} catch {
  current = null;
}
const listeners = new Set();

export const session = {
  get user() { return current?.user || null; },
  get token() { return current?.token || null; },
  set(token, user) {
    current = { token, user };
    safeSet(KEY, JSON.stringify(current));
    listeners.forEach((fn) => fn());
  },
  clear() {
    current = null;
    safeSet(KEY, null);
    listeners.forEach((fn) => fn());
  },
  onChange(fn) { listeners.add(fn); },
};

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(session.token ? { authorization: `Bearer ${session.token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, { error: 'Cannot reach the server. Check your connection.', code: 'network' });
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty or non-JSON body */
  }
  if (!res.ok) {
    if (res.status === 401 && session.token && !path.startsWith('/api/auth/')) session.clear(); // expired token
    throw new ApiError(res.status, data);
  }
  return data;
}
