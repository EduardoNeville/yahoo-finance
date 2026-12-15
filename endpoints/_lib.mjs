// Shared helpers for the endpoint handlers. Node built-ins only.
//
// Why not global fetch: Yahoo sends response headers larger than undici's 16 KiB
// limit, so fetch() dies with UND_ERR_HEADERS_OVERFLOW before we see any body.
import http from 'node:http';
import https from 'node:https';

export class ToolError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const bad = (message) => new ToolError('invalid_input', message);

// Descriptive UA, per the contract. Identify ourselves; do not impersonate a browser.
const UA = 'OpenoidBot/0.1 (free Yahoo Finance stand-in; +https://openoid.eduardoneville.com)';

const MAX_HEADER_BYTES = 1 << 20;
const MAX_BYTES = 4_000_000;

function once(url, { accept, timeoutMs, maxBytes, method = 'GET', body = null, contentType = null }) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(bad('not an absolute URL'));
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(bad('only http(s) is allowed'));
    const mod = u.protocol === 'https:' ? https : http;
    const headers = { 'user-agent': UA, accept, 'accept-language': 'en-US,en;q=0.9' };
    if (contentType) headers['content-type'] = contentType;
    if (body) headers['content-length'] = Buffer.byteLength(body);
    const req = mod.request(u, { method, headers, maxHeaderSize: MAX_HEADER_BYTES, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
      const chunks = [];
      let bytes = 0;
      let truncated = false;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          truncated = true;
          chunks.push(chunk.subarray(0, Math.max(0, chunk.length - (bytes - maxBytes))));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      const done = () => resolve({
        status: res.statusCode || 0,
        contentType: String(res.headers['content-type'] || ''),
        location: res.headers.location || null,
        text: Buffer.concat(chunks).toString('utf8'),
        truncated,
      });
      res.on('end', done);
      res.on('close', done);
      res.on('error', reject);
    });
    req.on('error', (err) => reject(new ToolError('fetch_failure', `${err.name}: ${err.message}`)));
    if (body) req.write(body);
    req.end();
  });
}

// Follows redirects manually so the SSRF guard stays meaningful and so every hop
// keeps our UA. Cached briefly: the smoke test and repeat callers hit the same pages.
const cache = new Map();

export async function fetchText(url, opts = {}) {
  const {
    accept = 'application/json,text/html;q=0.9,*/*;q=0.8',
    timeoutMs = 20_000,
    maxBytes = MAX_BYTES,
    redirects = 5,
    ttlMs = 30_000,
    method = 'GET',
    body = null,
    contentType = null,
  } = opts;
  const key = `${method} ${url}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  let current = url;
  let res;
  for (let i = 0; i <= redirects; i += 1) {
    res = await once(current, { accept, timeoutMs, maxBytes, method, body, contentType });
    if (res.status >= 300 && res.status < 400 && res.location) {
      current = new URL(res.location, current).href;
      continue;
    }
    break;
  }

  if (res.status >= 400) {
    // Never put raw HTML into an error message; the client asked for typed data.
    const head = htmlToText(res.text).slice(0, 200);
    const code = res.status === 404 ? 'not_found'
      : res.status === 429 ? 'rate_limited'
      : res.status === 401 || res.status === 403 ? 'upstream_forbidden'
      : 'upstream_error';
    throw new ToolError(code, `upstream responded ${res.status}${head ? `: ${head}` : ''}`);
  }
  const value = { ...res, finalUrl: current };
  if (ttlMs > 0) cache.set(key, { value, expires: Date.now() + ttlMs });
  return value;
}

export async function getJson(url, opts = {}) {
  const doc = await fetchText(url, {
    accept: 'application/json,text/plain;q=0.9,*/*;q=0.8',
    ...opts,
  });
  try {
    return JSON.parse(doc.text);
  } catch {
    throw new ToolError('upstream_invalid', 'upstream returned a non-JSON body');
  }
}

// Every `<script type="application/json">` blob on a SvelteKit page. Yahoo embeds
// the same quoteSummary the page would otherwise fetch from the walled API here.
export function jsonScripts(html) {
  const out = [];
  const re = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    const attrs = m[0].slice(0, m[0].indexOf('>'));
    const url = (attrs.match(/data-url=["']([^"']+)["']/) || [])[1] || null;
    let data;
    try {
      data = JSON.parse(m[1].replaceAll('&amp;', '&').replaceAll('&quot;', '"'));
    } catch {
      continue;
    }
    out.push({ url, data });
  }
  return out;
}

const unwrap = (data) => {
  if (data && typeof data.body === 'string') {
    try { return JSON.parse(data.body); } catch { return null; }
  }
  return data;
};

// The quoteSummary payload embedded on /quote/<symbol>/ pages.
export function quoteSummary(html) {
  for (const { url, data } of jsonScripts(html)) {
    const body = unwrap(data);
    const qs = body?.quoteSummary?.result?.[0];
    if (qs) return { url, modules: qs };
  }
  return null;
}

// Yahoo wraps most numbers as { raw, fmt, longFmt }; sometimes they are plain.
export const raw = (v) => {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'object' && 'raw' in v) return raw(v.raw);
  return null;
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'", '#x2F': '/', '#x3D': '=' };
export function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x?[0-9a-f]+;|&[a-z]+;/gi, (e) => ENTITIES[e.toLowerCase()] ?? ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SYMBOL_RE = /^[A-Za-z0-9.^=-]{1,15}$/;
export function assertSymbol(symbol) {
  const s = String(symbol ?? '').trim();
  if (!s) throw bad('symbol is required');
  if (!SYMBOL_RE.test(s)) throw bad('symbol must be 1-15 characters of A-Z, 0-9, . ^ = -');
  return s.toUpperCase();
}

export function assertDate(value) {
  const s = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad('date must be YYYY-MM-DD');
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw bad('date is not a real calendar date');
  if (s > new Date().toISOString().slice(0, 10)) throw bad('date must not be in the future');
  return s;
}

export const ymd = (utcSeconds) => new Date(utcSeconds * 1000).toISOString().slice(0, 10);

export const round = (n, digits = 4) => (n == null ? null : Number(Number(n).toFixed(digits)));
