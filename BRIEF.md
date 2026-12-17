# yahoo-finance — hosted server brief

Brief v1, 2026-12-15. Hosted service `yahoo-finance` (compose project `openoid-gateway`) on phalanx, registered at `https://gateway.openoid.eduardoneville.com` as provider `yahoo-finance`.

## Identity
- canonical provider id: `yahoo-finance` (gateway registry); this repo's `PROVIDER.id` is `yahoo-finance-free` and stays unchanged — the gateway maps `yahoo-finance-free` → `yahoo-finance`
- directory: `~/projects/openoid-servers/yahoo-finance` (GitHub `EduardoNeville/yahoo-finance`)
- display name: Yahoo Finance
- replaces: the paid `yahoo-finance` catalog listing (6 endpoints, $0.05/call, x402 on eip155:8453 / eip155:143)
- category: equities

## Agent metadata
- keywords: stock quote, ticker, yahoo finance, historical stock prices, stock price history, closing price, company profile, stock news, market news, ticker search, symbol lookup, ohlcv, equity quote, market cap, dividend adjusted close
- aliases: yahoo, yahoo finance free, stock quotes, share price, ticker symbol search, stock history, market snapshot
- not_for: intraday 1m–1h bars (rejected as `not_supported`; only 1d/1wk/1mo); streaming or extended-hours quotes; key executives (upstream ships `companyOfficers: []`); closing prices older than ~5 years or non-US listings; bulk batch quote APIs (one page per symbol, max 10); raw HTML

## Endpoints
6 endpoints, canonical ids `<provider slug>--<operation>` (e.g. `yahoo_finance--get_quote`). Table generated from `handler.mjs` rows; these are the canonical ids the gateway returns in `discover`/`inspect`. Raw repo ids differ (`yahoo-finance-free--get-quote`, hyphenated operation) and are accepted by the gateway as aliases; `POST /v1/run` on this server itself expects the raw repo id because the gateway forwards `repo_id`.

| canonical id | name | description (from handler.mjs) |
|---|---|---|
| `yahoo_finance--get_closing_price` | Get closing price | Return the official daily closing price for one ticker on one calendar date, with open/high/low/volume and dividend/split-adjusted close; non-trading days return is_trading_day=false with null prices. |
| `yahoo_finance--get_company_profile` | Get company profile | Company business summary, sector, industry, key statistics and financial metrics as structured modules. |
| `yahoo_finance--get_historical_data` | Get historical prices | OHLCV history for one ticker over a configurable range and interval. |
| `yahoo_finance--get_quote` | Get quote | Real-time quote snapshot for one or more comma-separated tickers: price, change, volume, market cap and market status. |
| `yahoo_finance--get_stock_news` | Get market news | Latest news articles for a ticker with headline, publisher, link, publish time and related tickers. |
| `yahoo_finance--search_tickers` | Search tickers | Search tickers and companies by name or keyword, returning symbol, name, exchange, quote type, industry and region. |

## Runtime contract
- `PORT` env (container sets `8080`; server default `8080`; `PORT=0` binds an ephemeral port and the startup log prints the actual bound port), `HOST` env (container sets `0.0.0.0`; server default `0.0.0.0`)
- `GET /health` → `{"ok":true,"provider":"yahoo-finance-free","endpoints":6}`
- `GET /openapi.json` → OpenAPI 3.1.0 document with `/health` and `/v1/run` (a `oneOf` request schema per endpoint, documented status responses 200/400/404/405/422/429/500/502) plus `x-endpoints` rows; no `components.schemas`
- `POST /v1/run` `{"endpoint":"<repo id>","input":{…}}` → `{"ok":true,"endpoint","data"}` or `{"ok":false,"error":{"code","message"}}`
- HTTP status map: `400` `invalid_input` | `invalid_request`, `404` `unknown_endpoint` | `not_found`, `405` `method_not_allowed` (non-POST `/v1/run`), `422` `not_supported`, `429` `rate_limited`, `502` `fetch_failure` | `upstream_forbidden` | `upstream_error` | `upstream_invalid`, `500` `internal_error`
- body limit 64 KiB (65,536 bytes); per-handler-call upstream budget 20 s (safely under the gateway's 25 s ceiling), shared across every hop/symbol and across closing-price `/history` + `/info`; endpoint timeouts are ≤ 20 s (default fetch 20 s; quote/profile/history/news configured 20 s); follows up to 5 redirects and throws when the limit is exceeded
- upstream transport: IP-pinned SSRF guard — each hop resolves the hostname once via `node:dns/promises` `{all: true}`, rejects private/loopback/link-local/CGNAT/metadata/multicast/reserved addresses including IPv4-mapped IPv6 (dotted and WHATWG hex normalised forms), rejects non-http(s) URLs and embedded credentials, and connects to the validated IP through a custom lookup while preserving the original Host header and TLS SNI; every redirect hop is re-validated and re-pinned; blocked targets and too many redirects use `upstream_error`, DNS/connection/timeout use `fetch_failure` (no new error codes or statuses)
- cache: bounded in-process `fetchText` LRU (32 entries / 24 MB total) with single-flight dedupe per `method URL`; 30 s default TTL (5 min for closing-price `/info`), expired entries deleted, errors never cached; response value shape unchanged
- one upstream request per handler call, except batch quotes (one page per symbol, cap 10) and closing price (a second, 5-minute-cached `/info` call on trading days); no retries

## Upstream
- `https://finance.yahoo.com` — `/quote/<SYM>/` (embedded `quoteSummary` JSON in `<script type="application/json">` blobs), `/quote/<SYM>/history/?period1=…&interval=…` (embedded chart payload), `/quote/<SYM>/news/` (server-rendered story stream)
- `https://stockanalysis.com` — `/api/symbol/s/<sym>/history?range=10Y&period=Daily` (+ `/info` for exchange/currency), `/api/search?q=<query>`
- User-Agent: `OpenoidBot/0.1 (free Yahoo Finance stand-in; +https://openoid.eduardoneville.com)`; uses `node:http`/`node:https` with a 1 MiB header cap because Yahoo response headers exceed undici's 16 KiB limit; response cap 4 MB default (8 MB for quote/history pages)
- robots: `query1/query2.finance.yahoo.com` are `Disallow: /` and never called (`/v8/finance/chart`, `/v7/quote`); CNBC's batch quote service is also `Disallow: /` and not called; `finance.yahoo.com/quote/<SYM>/` and `/history/` are allowed; `stockanalysis.com` allows `/api/`
- quirks: quote pages are ~1.2 MB and slow (45 s timeout); quotes are public page snapshots, not streaming; batch quotes cost one page per symbol (cap 10); closing price covers US `s/` symbols only and ~1255 daily rows (5 years), older dates return `not_supported`; non-trading days return `is_trading_day: false` with null prices, and today's close returns `not_supported` until published; news timestamps are derived from relative ages ("47m ago"); `summaryProfile.companyOfficers` is empty upstream; no proxies, CAPTCHA solving or retries

## Secrets
None. Keyless; no env vars beyond `PORT`/`HOST`.

## Hosting
- compose service `yahoo-finance` in `~/projects/openoid-gateway/deploy/docker-compose.yml` (project `openoid-gateway`), internal port `8080`, command `node /srv/servers/yahoo-finance/server.mjs`
- image `ghcr.io/eduardoneville/openoid-servers:${OPENOID_GW_TAG:-latest}` (Node 24 slim, no deps); `mem_limit: 192m`, `cpus: 0.5`, `restart: unless-stopped`, `no-new-privileges`, `cap_drop: [ALL]`
- image healthcheck: `GET http://127.0.0.1:8080/health` every 15 s; backend address `http://yahoo-finance:8080` in `deploy/servers.json` on the private `openoid-gw-net`
- gateway route `https://gateway.openoid.eduardoneville.com` as provider `yahoo-finance`, keyless
- deploy: parent bumps this submodule and regenerates `registry/registry.json` via `scripts/build-registry.mjs`; CI builds the shared image and recreates the stack

## Verification
- `node test/unit.mjs` / `npm run test:unit` (offline, stubbed DNS/HTTP) → `unit ok`, exits 0
- `node test/contract.mjs` (offline, no upstream calls) → `contract ok`, exits 0
- `node test/smoke.mjs` (live, 6 handler groups) → `258 ok` on 2026-12-16, exits 0
- contract check: `GET /health` reports `provider: "yahoo-finance-free"`, `endpoints: 6`; `GET /openapi.json` has `paths["/v1/run"].post` and 6 `x-endpoints` rows; `POST /v1/run` with `{"endpoint":"yahoo-finance-free--get-quote","input":{"symbols":"AAPL"}}` returns `ok: true` and numeric `data.quotes[0].price`
- all must pass before the gateway registers the provider

## Pointers
- `UPSTREAM.md` — reverse-engineering brief for the paid listing (historical: origin probes, ODP input specs)
- `README.md` — what it replaces, how to run it, measured gaps vs the paid listing
- `AGENTS.md` — rules for editing this repo
