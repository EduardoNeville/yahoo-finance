// Shared helpers for the endpoint handlers. Node built-ins only.
//
// Why not global fetch: Yahoo sends response headers larger than undici's 16 KiB
// limit, so fetch() dies with UND_ERR_HEADERS_OVERFLOW before we see any body.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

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
const MAX_REDIRECTS = 5;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 32;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;

// Per-handler-call budget: the gateway times out at 25 s, so stay under it.
export const CALL_BUDGET_MS = 20_000;
export const callDeadline = (budgetMs = CALL_BUDGET_MS) => Date.now() + budgetMs;

// ---------------------------------------------------------------- SSRF guard
function isPrivateIp(ip) {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true; // reserved blocks
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true; // multicast + reserved
    return false;
  }
  const low = ip.toLowerCase();
  if (low === '::' || low === '::1') return true;
  // Link-local (fe80::/10), site-local/reserved (fec0::/10), ULA (fc00::/7),
  // multicast (ff00::/8).
  if (low.startsWith('fe') || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('ff')) return true;
  const mapped = low.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  // WHATWG URL normalises ::ffff:10.0.0.1 to ::ffff:a00:1.
  const mappedHex = low.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  return false;
}

// Invariant: each hop resolves the hostname once, validates every returned
// address, and pins the connection to the validated address through a custom
// lookup. Redirect hops go through the same path.
export async function resolvePublicUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw bad('not an absolute URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('only http(s) is allowed');
  if (u.username || u.password) throw bad('credentials in the URL are not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(host);
  if (literal) {
    if (isPrivateIp(host)) throw new ToolError('upstream_error', `refusing to fetch private address ${host}`);
    return { url: u, host, address: host, family: literal };
  }
  const addrs = await dns.lookup(host, { all: true }).catch((err) => {
    throw new ToolError('fetch_failure', `cannot resolve ${host}: ${err.name}: ${err.message}`);
  });
  if (!addrs.length) throw new ToolError('fetch_failure', `cannot resolve ${host}`);
  const blocked = addrs.find((a) => isPrivateIp(a.address));
  if (blocked) throw new ToolError('upstream_error', `refusing to fetch private address ${blocked.address}`);
  return { url: u, host, address: addrs[0].address, family: addrs[0].family };
}

const pinnedLookup = (address, family) => (hostname, options, callback) => {
  if (options?.all) callback(null, [{ address, family }]);
  else callback(null, address, family);
};

const fetchFailure = (err) => (
  err instanceof ToolError ? err : new ToolError('fetch_failure', `${err?.name || 'Error'}: ${err?.message || err}`)
);

function once(target, { accept, timeoutMs, maxBytes, method = 'GET', body = null, contentType = null }) {
  return new Promise((resolve, reject) => {
    const { url: u, host, address, family } = target;
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers = { 'user-agent': UA, accept, 'accept-language': 'en-US,en;q=0.9', host: u.host };
    if (contentType) headers['content-type'] = contentType;
    if (body) headers['content-length'] = Buffer.byteLength(body);
    const options = {
      protocol: u.protocol,
      hostname: host,
      port: u.port || undefined,
      path: `${u.pathname}${u.search}`,
      method,
      headers,
      maxHeaderSize: MAX_HEADER_BYTES,
      lookup: pinnedLookup(address, family),
      signal: AbortSignal.timeout(timeoutMs),
    };
    // SNI and certificate validation still match the original hostname, not the IP.
    if (isHttps && !isIP(host)) options.servername = host;
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    let req;
    try {
      req = mod.request(options, (res) => {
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
        const done = () => finish(resolve, {
          status: res.statusCode || 0,
          contentType: String(res.headers['content-type'] || ''),
          location: res.headers.location || null,
          text: Buffer.concat(chunks).toString('utf8'),
          truncated,
        });
        res.on('end', done);
        res.on('close', done);
        res.on('error', (err) => finish(reject, fetchFailure(err)));
      });
    } catch (err) {
      return reject(fetchFailure(err));
    }
    req.on('error', (err) => finish(reject, fetchFailure(err)));
    if (body) req.write(body);
    req.end();
  });
}

// Follows redirects manually so the SSRF guard stays meaningful and so every hop
// keeps our UA. Bounded LRU cache + single-flight: repeated calls hit the same
// short-lived document without an unbounded Map in the 192 MB container.
const cache = new Map();
const inFlight = new Map();
let cacheBytes = 0;

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expires <= Date.now()) {
    cache.delete(key);
    cacheBytes -= entry.bytes;
    return null;
  }
  // Refresh recency: the oldest insertion is the least recently used.
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function cacheSet(key, value, ttlMs) {
  const bytes = Buffer.byteLength(value.text || '', 'utf8') + 512;
  if (bytes > MAX_CACHE_BYTES) return;
  const old = cache.get(key);
  if (old) {
    cache.delete(key);
    cacheBytes -= old.bytes;
  }
  cache.set(key, { value, expires: Date.now() + ttlMs, bytes });
  cacheBytes += bytes;
  while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
    const oldestKey = cache.keys().next().value;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    cacheBytes -= oldest.bytes;
  }
}

export async function fetchText(url, opts = {}) {
  const {
    accept = 'application/json,text/html;q=0.9,*/*;q=0.8',
    timeoutMs = CALL_BUDGET_MS,
    maxBytes = MAX_BYTES,
    redirects = MAX_REDIRECTS,
    ttlMs = CACHE_TTL_MS,
    method = 'GET',
    body = null,
    contentType = null,
    deadline = null,
  } = opts;
  const key = `${method} ${url}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = (async () => {
    const deadlineAt = deadline ?? Date.now() + timeoutMs;
    let current = url;
    let res;
    for (let hop = 0; ; hop += 1) {
      if (deadlineAt - Date.now() <= 0) {
        throw new ToolError('fetch_failure', `request timed out after ${timeoutMs} ms`);
      }
      let target;
      try {
        target = await resolvePublicUrl(current);
      } catch (err) {
        // An upstream redirect is not caller input: a bad hop is an upstream error.
        if (hop > 0 && err instanceof ToolError && err.code === 'invalid_input') {
          throw new ToolError('upstream_error', err.message);
        }
        throw err;
      }
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) throw new ToolError('fetch_failure', `request timed out after ${timeoutMs} ms`);
      res = await once(target, {
        accept,
        timeoutMs: Math.min(timeoutMs, remaining),
        maxBytes,
        method,
        body,
        contentType,
      });
      if (REDIRECT_STATUS.has(res.status) && res.location) {
        if (hop >= redirects) throw new ToolError('upstream_error', 'too many redirects');
        try {
          current = new URL(res.location, target.url).href;
        } catch {
          throw new ToolError('upstream_error', 'upstream sent an invalid redirect location');
        }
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
    if (ttlMs > 0) cacheSet(key, value, ttlMs);
    return value;
  })();

  inFlight.set(key, request);
  try {
    return await request;
  } finally {
    if (inFlight.get(key) === request) inFlight.delete(key);
  }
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
  if (typeof symbol !== 'string') throw bad('symbol must be a string');
  const s = symbol.trim();
  if (!s) throw bad('symbol is required');
  if (!SYMBOL_RE.test(s)) throw bad('symbol must be 1-15 characters of A-Z, 0-9, . ^ = -');
  return s.toUpperCase();
}

export function assertDate(value) {
  if (typeof value !== 'string') throw bad('date must be a string');
  const s = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad('date must be YYYY-MM-DD');
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw bad('date is not a real calendar date');
  if (s > new Date().toISOString().slice(0, 10)) throw bad('date must not be in the future');
  return s;
}

export const ymd = (utcSeconds) => new Date(utcSeconds * 1000).toISOString().slice(0, 10);

export const round = (n, digits = 4) => (n == null ? null : Number(Number(n).toFixed(digits)));
