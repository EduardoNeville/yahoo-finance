# yahoo-finance

Free stand-in for the paid `yahoo-finance` listing in the Openoid catalog: same
endpoints and parameter names, no key, no account, no payment. The paid listing
billed $0.05 per call over x402 (`eip155:8453`, `eip155:143`); here every call is
free. See [`BRIEF.md`](BRIEF.md) for the canonical endpoint list, agent metadata
and hosting contract, [`UPSTREAM.md`](UPSTREAM.md) for the historical
reverse-engineering brief, and [`AGENTS.md`](AGENTS.md) for editing rules.

## Run it

```sh
node server.mjs            # PORT env (default 8080; PORT=0 picks a free port), HOST env (default 0.0.0.0)
npm run test:unit          # offline (node test/unit.mjs), exits 0 and prints "unit ok"
node test/contract.mjs     # offline HTTP contract test; exits 0
node test/smoke.mjs        # live upstream; exits 0 and prints "N ok"
```

```sh
curl -s -X POST localhost:8080/v1/run -H 'content-type: application/json' \
  -d '{"endpoint":"yahoo-finance-free--get-quote","input":{"symbols":"AAPL,MSFT"}}'
```

Success is `{ "ok": true, "endpoint": "...", "data": { … } }`; failure is
`{ "ok": false, "error": { "code": "...", "message": "..." } }`. The server accepts
raw repo ids (`yahoo-finance-free--get-quote`); the gateway accepts the canonical
`yahoo_finance--get_quote` and normalises aliases. Status map: `invalid_input` /
`invalid_request` 400, `not_found` / `unknown_endpoint` 404,
`method_not_allowed` 405, `not_supported` 422, `rate_limited` 429,
`internal_error` 500, upstream/fetch codes 502.

## Sources and policy

- **`finance.yahoo.com`** quote pages (`/quote/<SYM>/`, `/history/`, `/news/`):
  embedded `quoteSummary`/chart JSON and the server-rendered news stream.
- **`stockanalysis.com/api/`**: daily history for closing price and ticker search.
- **`query1/query2.finance.yahoo.com`** is `Disallow: /` in robots.txt and never
  called, even though its chart/search endpoints answer without a key; CNBC's
  batch quote service is also off limits. `stockanalysis.com` allows `/api/`.
  Details in [`BRIEF.md`](BRIEF.md) → Upstream.

No `npm` dependencies; Node 22+ built-ins only (`endpoints/_lib.mjs` uses
`node:http`/`node:https` because Yahoo's response headers exceed undici's 16 KiB
limit). One request per handler call, a descriptive User-Agent, no retries or
proxies.

Every upstream hop goes through an IP-pinned SSRF guard: hostnames resolve once
per hop (`node:dns/promises` `{ all: true }`), private/loopback/link-local/CGNAT/
metadata/multicast/reserved targets (including IPv4-mapped IPv6 dotted and WHATWG
hex forms) are rejected, non-http(s) URLs and embedded credentials are refused,
and the socket connects to the validated IP while preserving the original Host
header and TLS SNI. Redirects are re-validated and re-pinned per hop, capped at 5
(the 6th throws). Each handler call shares one 20 s deadline under the gateway's
25 s ceiling: request timeouts are capped to the remaining budget, quote batches
stop when it is exhausted, and closing price shares it across `/history` and
`/info`; per-endpoint timeouts are ≤ 20 s (quote/profile/history/news 20 s,
default fetch 20 s).

The in-process `fetchText` cache is a bounded LRU (32 entries / 24 MB total) with
single-flight dedupe per `method URL`: 30 s default TTL (5 min for closing-price
`/info`), expired entries deleted, and errors never cached.

## Missing compared with the paid version

- **No intraday bars.** `1m`…`1h` histories are rejected as `not_supported`; only
  `1d`, `1wk`, `1mo` bars work. `5d` and `3mo` intervals are unsupported.
- **Batch quotes cost one page per symbol** (cap 10): there is no allowed batch
  quote host.
- **Quotes are the delayed public page snapshot**, not streaming real-time data;
  extended-hours prices are not surfaced.
- **Closing price covers ~5 years of daily history** (~1255 rows) and US `s/`
  symbols only; older dates return `not_supported`, non-trading days return
  `is_trading_day=false` with null prices, and today's close returns
  `not_supported` until published.
- **Key executives are absent** — Yahoo ships `companyOfficers: []` upstream, so
  the profile has sector, industry, business summary, key statistics and
  financial data but no executive list.
- **Search coverage is a vendor list, not Yahoo's ranking**: `sector`, `industry`,
  `asset` and `region` are always `null`, `exchange` is `null` for US rows, and a
  query returns at most ~50 foreign rows as bare tickers.
- **News is one page of cards** (~12 stories, no pagination); `published_at` is
  derived from relative ages ("47m ago"), so minute-accurate at best.
- **No SLA.** Unofficial scraping of public pages: Yahoo can change its embedded
  JSON or markup at any time, and the 30 s cache means repeat calls may return the
  same snapshot.
