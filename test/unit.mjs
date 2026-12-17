// Offline unit checks for the upstream transport, cache, deadline and input
// validation. No network: dns.lookup and http(s).request are stubbed. Run:
// node test/unit.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import {
  fetchText,
  resolvePublicUrl,
  assertSymbol,
  assertDate,
  CALL_BUDGET_MS,
  callDeadline,
} from '../endpoints/_lib.mjs';
import { HANDLERS } from '../handler.mjs';

const realHttpRequest = http.request;
const realHttpsRequest = https.request;
const realLookup = dns.lookup;
const realNow = Date.now;

// Minimal stand-in for http(s).request so transport tests stay offline.
function stubRequest(handler) {
  return (options, onResponse) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => true;
    req.destroy = (err) => {
      if (err) queueMicrotask(() => req.emit('error', err));
    };
    req.end = () => {
      queueMicrotask(async () => {
        try {
          const out = await handler(options);
          if (out.hang) {
            // AbortSignal.timeout is unref'd; keep the test loop alive until abort.
            const keepAlive = setTimeout(() => {}, 1000);
            const abort = () => {
              clearTimeout(keepAlive);
              const err = new Error('The operation was aborted due to timeout');
              err.name = 'TimeoutError';
              req.emit('error', err);
            };
            if (options.signal?.aborted) abort();
            else options.signal?.addEventListener('abort', abort, { once: true });
            return;
          }
          const res = Readable.from([Buffer.from(out.body ?? '')]);
          res.statusCode = out.status ?? 200;
          res.headers = out.headers ?? {};
          onResponse(res);
        } catch (err) {
          req.emit('error', err);
        }
      });
    };
    return req;
  };
}

try {
  // Per-call budget constant/helper: 20 s sits under the gateway's 25 s ceiling.
  assert.equal(CALL_BUDGET_MS, 20_000);
  {
    const before = Date.now();
    const deadline = callDeadline();
    assert.ok(deadline >= before + CALL_BUDGET_MS && deadline <= Date.now() + CALL_BUDGET_MS);
  }

  // SSRF guard: private/loopback/link-local/CGNAT/metadata/multicast/reserved
  // addresses are blocked, including IPv4-mapped IPv6 in dotted and WHATWG hex
  // form. Literal IPs are blocked without touching DNS.
  let requestCount = 0;
  http.request = stubRequest(() => {
    requestCount += 1;
    return { body: 'ok' };
  });
  https.request = stubRequest(() => {
    requestCount += 1;
    return { body: 'ok' };
  });
  dns.lookup = async () => {
    throw new Error('dns.lookup must not run for IP literals');
  };

  const literalBlocked = [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.0.1', '169.254.169.254',
    '100.64.0.1', '224.0.0.1', '240.0.0.1', '255.255.255.255', '0.0.0.0',
    '198.18.0.1', '198.51.100.1', '203.0.113.1', '192.0.2.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12::34', 'ff02::1',
    '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:a00:1', '::ffff:7f00:1',
  ];
  for (const ip of literalBlocked) {
    const host = ip.includes(':') ? `[${ip}]` : ip;
    await assert.rejects(
      fetchText(`http://${host}/ssrf-literal`, { ttlMs: 0 }),
      (err) => err.code === 'upstream_error',
      `expected literal ${ip} to be blocked`,
    );
  }
  assert.equal(requestCount, 0, 'blocked literals never made a request');

  const allowedLiteral = await resolvePublicUrl('http://93.184.216.34/');
  assert.equal(allowedLiteral.address, '93.184.216.34');
  assert.equal(allowedLiteral.family, 4);

  // DNS answers are validated too: any private address blocks the hop.
  const dnsBlocked = [
    '10.1.2.3', '127.0.0.1', '169.254.169.254', '100.64.0.1',
    '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.5', '::ffff:a00:5',
  ];
  for (const [i, address] of dnsBlocked.entries()) {
    dns.lookup = async () => [{ address, family: address.includes(':') ? 6 : 4 }];
    await assert.rejects(
      fetchText(`https://private-${i}.test/ssrf-dns`, { ttlMs: 0 }),
      (err) => err.code === 'upstream_error',
      `expected DNS address ${address} to be blocked`,
    );
  }
  assert.equal(requestCount, 0, 'blocked DNS results never made a request');

  // Only http(s) URLs without embedded credentials are accepted.
  await assert.rejects(resolvePublicUrl('ftp://example.test/'), (err) => err.code === 'invalid_input');
  await assert.rejects(fetchText('ftp://example.test/file', { ttlMs: 0 }), (err) => err.code === 'invalid_input');
  await assert.rejects(resolvePublicUrl('http://user:pass@example.test/'), (err) => err.code === 'invalid_input');
  await assert.rejects(fetchText('http://user@example.test/', { ttlMs: 0 }), (err) => err.code === 'invalid_input');
  assert.equal(requestCount, 0);

  // DNS failures map to fetch_failure, not an internal error.
  dns.lookup = async () => {
    throw Object.assign(new Error('getaddrinfo ENOTFOUND nx.test'), { name: 'Error' });
  };
  await assert.rejects(fetchText('https://nx.test/', { ttlMs: 0 }), (err) => err.code === 'fetch_failure');
  dns.lookup = async () => [];
  await assert.rejects(fetchText('https://empty.test/', { ttlMs: 0 }), (err) => err.code === 'fetch_failure');

  // Rebinding resolves the hostname exactly once and pins the connection to the
  // validated address, keeping Host and SNI on the original hostname.
  {
    let lookups = 0;
    dns.lookup = async () => {
      lookups += 1;
      return [{ address: lookups === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    };
    let captured;
    https.request = stubRequest((options) => {
      captured = options;
      return { body: 'rebound', headers: { 'content-type': 'text/plain' } };
    });
    const doc = await fetchText('https://rebind.test/start', { ttlMs: 0 });
    assert.equal(doc.text, 'rebound');
    assert.equal(lookups, 1, 'hostname resolved exactly once');
    assert.equal(captured.hostname, 'rebind.test');
    assert.equal(captured.headers.host, 'rebind.test');
    assert.equal(captured.servername, 'rebind.test');
    assert.equal(captured.path, '/start');
    const pinnedAll = await new Promise((resolve, reject) => {
      captured.lookup('rebind.test', { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)));
    });
    assert.deepEqual(pinnedAll, [{ address: '93.184.216.34', family: 4 }]);
    const pinnedOne = await new Promise((resolve, reject) => {
      captured.lookup('rebind.test', {}, (err, address, family) => (
        err ? reject(err) : resolve({ address, family })
      ));
    });
    assert.deepEqual(pinnedOne, { address: '93.184.216.34', family: 4 });

    let httpCaptured;
    http.request = stubRequest((options) => {
      httpCaptured = options;
      return { body: 'plain-ok' };
    });
    dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const plain = await fetchText('http://plain.test:8080/a?b=1', { ttlMs: 0 });
    assert.equal(plain.text, 'plain-ok');
    assert.equal(httpCaptured.hostname, 'plain.test');
    assert.equal(httpCaptured.port, '8080');
    assert.equal(httpCaptured.headers.host, 'plain.test:8080');
    assert.equal(httpCaptured.path, '/a?b=1');
    assert.equal(httpCaptured.servername, undefined);
  }

  // Redirects: public hops are re-resolved and followed; private hops are blocked
  // before a request; exceeding five redirects throws instead of returning 3xx.
  {
    const lookups = [];
    dns.lookup = async (hostname) => {
      lookups.push(hostname);
      return [{ address: hostname === 'a.test' ? '93.184.216.34' : '93.184.216.35', family: 4 }];
    };
    const seen = [];
    http.request = stubRequest((options) => {
      seen.push(`${options.hostname}${options.path}`);
      if (options.hostname === 'a.test') return { status: 302, headers: { location: 'http://b.test/next' } };
      return { body: 'final' };
    });
    const doc = await fetchText('http://a.test/start', { ttlMs: 0 });
    assert.equal(doc.status, 200);
    assert.equal(doc.text, 'final');
    assert.equal(doc.finalUrl, 'http://b.test/next');
    assert.deepEqual(seen, ['a.test/start', 'b.test/next']);
    assert.deepEqual(lookups, ['a.test', 'b.test']);

    const asked = [];
    dns.lookup = async (hostname) => {
      asked.push(hostname);
      return hostname === 'public.test'
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    };
    let redirectRequests = 0;
    http.request = stubRequest(() => {
      redirectRequests += 1;
      return { status: 302, headers: { location: 'http://private.test/secret' } };
    });
    await assert.rejects(fetchText('http://public.test/start', { ttlMs: 0 }), (err) => err.code === 'upstream_error');
    assert.equal(redirectRequests, 1, 'private redirect target was never requested');
    assert.deepEqual(asked, ['public.test', 'private.test']);

    let hops = 0;
    dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    http.request = stubRequest(() => {
      hops += 1;
      return { status: 302, headers: { location: `http://93.184.216.34/loop${hops}` } };
    });
    await assert.rejects(
      fetchText('http://93.184.216.34/loop-start', { ttlMs: 0 }),
      (err) => err.code === 'upstream_error' && /too many redirects/.test(err.message),
    );
    assert.equal(hops, 6, 'five redirects followed, sixth redirect throws');

    // A redirect to a non-http scheme or with credentials is an upstream error,
    // not caller invalid_input, and never reaches another request.
    let badHops = 0;
    http.request = stubRequest(() => {
      badHops += 1;
      return { status: 302, headers: { location: badHops === 1 ? 'ftp://example.test/x' : 'http://u:p@example.test/x' } };
    });
    await assert.rejects(fetchText('http://93.184.216.34/bad-hop-1', { ttlMs: 0 }), (err) => err.code === 'upstream_error');
    await assert.rejects(fetchText('http://93.184.216.34/bad-hop-2', { ttlMs: 0 }), (err) => err.code === 'upstream_error');
    assert.equal(badHops, 2, 'invalid redirect targets were never requested');
  }

  // Bounded LRU cache: entry cap and recency touch.
  {
    const savedNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      let calls = 0;
      dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
      http.request = stubRequest((options) => {
        calls += 1;
        return { body: `doc:${options.path}` };
      });
      const base = 'http://93.184.216.34/lru-';
      for (let i = 1; i <= 32; i += 1) await fetchText(`${base}${i}`);
      assert.equal(calls, 32);
      await fetchText(`${base}1`); // touch: URL 1 becomes most recently used
      await fetchText(`${base}33`); // evicts URL 2
      assert.equal(calls, 33);
      await fetchText(`${base}1`);
      await fetchText(`${base}33`);
      assert.equal(calls, 33, 'recently used entries stay cached');
      await fetchText(`${base}2`);
      assert.equal(calls, 34, 'least recently used entry was evicted');

      const ttlUrl = `${base}ttl`;
      const before = calls;
      await fetchText(ttlUrl, { ttlMs: 1000 });
      await fetchText(ttlUrl, { ttlMs: 1000 });
      assert.equal(calls, before + 1);
      fakeNow += 1001;
      await fetchText(ttlUrl, { ttlMs: 1000 });
      assert.equal(calls, before + 2, 'expired entry was deleted and refetched');
    } finally {
      Date.now = savedNow;
    }
  }

  // Bounded LRU cache: total-bytes cap evicts the least recently used entry.
  {
    const savedNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      let calls = 0;
      dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
      const body = 'x'.repeat(7_000_000);
      http.request = stubRequest(() => {
        calls += 1;
        return { body };
      });
      const base = 'http://93.184.216.34/big-';
      for (let i = 1; i <= 4; i += 1) {
        await fetchText(`${base}${i}`, { maxBytes: 8_000_000 });
      }
      assert.equal(calls, 4);
      await fetchText(`${base}4`);
      assert.equal(calls, 4, 'newest large entry stays cached');
      await fetchText(`${base}1`);
      assert.equal(calls, 5, 'oldest large entry was evicted by the byte cap');
    } finally {
      Date.now = savedNow;
    }
  }

  // Single-flight dedupes concurrent identical fetches and clears in-flight on
  // both success and failure; errors are never cached.
  {
    let calls = 0;
    dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    http.request = stubRequest(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { body: 'shared' };
    });
    const url = 'http://93.184.216.34/single-flight';
    const docs = await Promise.all([
      fetchText(url, { ttlMs: 0 }),
      fetchText(url, { ttlMs: 0 }),
      fetchText(url, { ttlMs: 0 }),
    ]);
    assert.equal(calls, 1);
    assert.equal(docs[0], docs[1]);
    assert.equal(docs[1], docs[2]);
    assert.equal(docs[0].text, 'shared');

    let failCalls = 0;
    http.request = stubRequest(() => {
      failCalls += 1;
      return { status: 500, body: 'boom' };
    });
    await assert.rejects(fetchText(`${url}-fail`, { ttlMs: 0 }), (err) => err.code === 'upstream_error');
    await assert.rejects(fetchText(`${url}-fail`, { ttlMs: 0 }), (err) => err.code === 'upstream_error');
    assert.equal(failCalls, 2, 'errors are never cached');
  }

  // Per-call deadline: an exhausted budget throws fetch_failure before a request.
  {
    let calls = 0;
    dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    http.request = stubRequest(() => {
      calls += 1;
      return { body: 'nope' };
    });
    await assert.rejects(
      fetchText('http://93.184.216.34/expired-deadline', { deadline: Date.now() - 1, ttlMs: 0 }),
      (err) => err.code === 'fetch_failure',
    );
    assert.equal(calls, 0, 'expired deadline never made a request');

    // A long per-request timeout is capped to the remaining call budget.
    let captured;
    http.request = stubRequest((options) => {
      captured = options;
      return { hang: true };
    });
    const started = performance.now();
    await assert.rejects(
      fetchText('http://93.184.216.34/capped-timeout', {
        timeoutMs: 500,
        deadline: Date.now() + 30,
        ttlMs: 0,
      }),
      (err) => err.code === 'fetch_failure',
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 250, `request timeout was capped to the call budget (elapsed ${Math.round(elapsed)} ms)`);
    assert.ok(captured?.signal instanceof AbortSignal);
  }

  // Closing price shares one 20 s deadline across /history and /info.
  {
    const savedNow = Date.now;
    let now = Date.UTC(2020, 0, 15);
    Date.now = () => now;
    try {
      dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
      const paths = [];
      const body = JSON.stringify({
        data: [{ t: '2020-01-02', o: 1, h: 2, l: 0.5, c: 1.5, a: 1.5, v: 100 }],
      });
      https.request = stubRequest((options) => {
        paths.push(options.path);
        now += 25_000; // first response consumes the whole call budget
        return { body, headers: { 'content-type': 'application/json' } };
      });
      const result = await HANDLERS['yahoo-finance-free--get-closing-price']({
        symbol: 'ZZZTEST',
        date: '2020-01-02',
      });
      assert.equal(result.is_trading_day, true);
      assert.equal(result.close, 1.5);
      assert.equal(result.exchange, null);
      assert.equal(paths.length, 1, 'shared budget stopped the /info call');
      assert.match(paths[0], /\/history\?/);
    } finally {
      Date.now = savedNow;
    }
  }

  // Quote batches share one deadline across symbols and stop when it is exhausted.
  {
    const savedNow = Date.now;
    let now = Date.UTC(2025, 0, 15);
    Date.now = () => now;
    try {
      dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
      const payload = {
        quoteSummary: {
          result: [{
            price: {
              symbol: 'Q1',
              regularMarketPrice: { raw: 101.5 },
              regularMarketChange: { raw: 1.5 },
              regularMarketChangePercent: { raw: 0.015 },
              regularMarketVolume: { raw: 1000 },
              marketCap: { raw: 5000 },
              currency: 'USD',
              exchangeName: 'NMS',
              marketState: 'REGULAR',
              regularMarketTime: 1700000000,
            },
          }],
        },
      };
      const html = `<script type="application/json">${JSON.stringify(payload)}</script>`;
      const paths = [];
      https.request = stubRequest((options) => {
        paths.push(options.path);
        now += 25_000; // first symbol consumes the whole call budget
        return { body: html, headers: { 'content-type': 'text/html' } };
      });
      const result = await HANDLERS['yahoo-finance-free--get-quote']({ symbols: 'Q1,Q2' });
      assert.equal(paths.length, 1, 'quote batch stopped when the shared budget was exhausted');
      assert.equal(result.count, 1);
      assert.equal(result.quotes[0].symbol, 'Q1');
    } finally {
      Date.now = savedNow;
    }
  }

  // Input contract: symbols/dates/counts/ranges reject wrong types and bounds
  // before any upstream request is made.
  let unexpected = 0;
  dns.lookup = async () => {
    unexpected += 1;
    return [{ address: '93.184.216.34', family: 4 }];
  };
  http.request = stubRequest(() => {
    unexpected += 1;
    return { body: 'unexpected' };
  });
  https.request = stubRequest(() => {
    unexpected += 1;
    return { body: 'unexpected' };
  });

  assert.throws(() => assertSymbol(123), (err) => err.code === 'invalid_input');
  assert.throws(() => assertSymbol(null), (err) => err.code === 'invalid_input');
  assert.equal(assertSymbol(' aapl '), 'AAPL');
  assert.throws(() => assertDate(20240102), (err) => err.code === 'invalid_input');
  assert.throws(() => assertDate('2024-02-30'), (err) => err.code === 'invalid_input');
  const future = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  assert.throws(() => assertDate(future), (err) => err.code === 'invalid_input');

  const invalid = async (endpoint, input, code = 'invalid_input') => {
    await assert.rejects(
      HANDLERS[endpoint](input),
      (err) => err.code === code,
      `${endpoint} ${JSON.stringify(input)} should reject with ${code}`,
    );
  };

  await invalid('yahoo-finance-free--get-closing-price', { symbol: 123, date: '2024-01-02' });
  await invalid('yahoo-finance-free--get-closing-price', { symbol: 'AAPL', date: 20240102 });
  await invalid('yahoo-finance-free--get-closing-price', { symbol: 'AAPL', date: '2024-02-30' });
  await invalid('yahoo-finance-free--get-closing-price', { symbol: 'AAPL', date: future });
  await invalid('yahoo-finance-free--get-company-profile', { symbol: 42 });
  await invalid('yahoo-finance-free--get-company-profile', {});
  await invalid('yahoo-finance-free--get-historical-data', { symbol: 'AAPL', range: 5 });
  await invalid('yahoo-finance-free--get-historical-data', { symbol: 'AAPL', interval: 60 });
  await invalid('yahoo-finance-free--get-historical-data', { symbol: 'AAPL', range: null });
  await invalid('yahoo-finance-free--get-historical-data', { symbol: 'AAPL', range: '' });
  await invalid('yahoo-finance-free--get-historical-data', { symbol: 'AAPL', interval: '' });
  await invalid('yahoo-finance-free--get-historical-data', { symbol: 5 });
  await invalid('yahoo-finance-free--get-historical-data', { symbol: 'AAPL', interval: '1m' }, 'not_supported');
  await invalid('yahoo-finance-free--get-historical-data', { symbol: 'AAPL', interval: '1h' }, 'not_supported');
  await invalid('yahoo-finance-free--get-stock-news', { symbol: 'AAPL', count: '5' });
  await invalid('yahoo-finance-free--get-stock-news', { symbol: 'AAPL', count: 0 });
  await invalid('yahoo-finance-free--get-stock-news', { symbol: 'AAPL', count: 51 });
  await invalid('yahoo-finance-free--get-stock-news', { symbol: 'AAPL', count: 2.5 });
  await invalid('yahoo-finance-free--get-stock-news', { symbol: 'AAPL', count: null });
  await invalid('yahoo-finance-free--get-stock-news', { symbol: 5 });
  await invalid('yahoo-finance-free--get-quote', { symbols: 'A,B,C,D,E,F,G,H,I,J,K' });
  await invalid('yahoo-finance-free--get-quote', { symbols: 123 });
  await invalid('yahoo-finance-free--get-quote', { symbols: ' , ' });
  await invalid('yahoo-finance-free--search-tickers', { query: '' });
  await invalid('yahoo-finance-free--search-tickers', { query: '   ' });
  await invalid('yahoo-finance-free--search-tickers', { query: 5 });
  assert.equal(unexpected, 0, 'invalid input never reached the network');
} finally {
  http.request = realHttpRequest;
  https.request = realHttpsRequest;
  dns.lookup = realLookup;
  Date.now = realNow;
}

console.log('unit ok');
