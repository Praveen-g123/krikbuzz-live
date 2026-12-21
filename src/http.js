// Minimal HTTP toolkit: router, JSON body parsing, error mapping, static files.

import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, extname, sep } from 'node:path';
import { HttpError } from './util.js';

export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, path, ...handlers) {
    const keys = [];
    const pattern = path.replace(/:([A-Za-z]+)/g, (_, k) => {
      keys.push(k);
      return '([^/]+)';
    });
    this.routes.push({ method, regex: new RegExp(`^${pattern}/?$`), keys, handlers });
    return this;
  }
  get(p, ...h) { return this.add('GET', p, ...h); }
  post(p, ...h) { return this.add('POST', p, ...h); }

  match(method, pathname) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.regex.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.keys.forEach((k, i) => {
        try {
          params[k] = decodeURIComponent(m[i + 1]);
        } catch {
          params[k] = m[i + 1];
        }
      });
      return { route: r, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
}

export async function readJson(req, limit = 16 * 1024) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > limit) throw new HttpError(413, 'payload_too_large', 'Request body too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'payload_too_large', 'Request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Body must be a JSON object');
  }
}

export function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

export function errorBody(err) {
  return { error: err.message || err.code, code: err.code, ...(err.extra || {}) };
}

// ---- static files -------------------------------------------------------------

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function securityHeaders(isHtml) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), geolocation=(), payment=()',
  };
  if (isHtml) h['Content-Security-Policy'] = CSP;
  return h;
}

export function createStaticHandler(root) {
  const base = resolve(root);
  const cache = new Map(); // path -> { etag, body, type, mtimeMs }

  return async function serveStatic(req, res, pathname) {
    let rel = pathname === '/' ? '/index.html' : pathname;
    let file;
    try {
      file = resolve(base, `.${decodeURIComponent(rel)}`);
    } catch {
      return false;
    }
    if (file !== base && !file.startsWith(base + sep)) return false; // path traversal guard
    let st;
    try {
      st = await stat(file);
      if (st.isDirectory()) {
        rel = `${rel.replace(/\/$/, '')}/index.html`;
        file = resolve(base, `.${rel}`);
        st = await stat(file);
      }
    } catch {
      return false;
    }
    let entry = cache.get(file);
    if (!entry || entry.mtimeMs !== st.mtimeMs) {
      const body = await readFile(file);
      entry = {
        body,
        mtimeMs: st.mtimeMs,
        etag: `"${createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`,
        type: TYPES[extname(file)] || 'application/octet-stream',
      };
      cache.set(file, entry);
    }
    const headers = {
      'Content-Type': entry.type,
      ETag: entry.etag,
      'Cache-Control': 'no-cache', // always revalidate; the ETag makes that a cheap 304
      ...securityHeaders(entry.type.startsWith('text/html')),
    };
    if (file.endsWith('sw.js')) headers['Service-Worker-Allowed'] = '/';
    if (req.headers['if-none-match'] === entry.etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    res.writeHead(200, { ...headers, 'Content-Length': entry.body.length });
    res.end(req.method === 'HEAD' ? undefined : entry.body);
    return true;
  };
}
