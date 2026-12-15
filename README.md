# yahoo-finance

A free stand-in for the paid `yahoo-finance` listing in the Openoid catalog.
Same six endpoints, same parameter names, `price_micros: 0`, no key, no account.

The paid listing bills $0.05 per call over x402 (`eip155:8453`, `eip155:143`),
so a full sweep of all six costs $0.30. Here it costs nothing but a few
upstream requests.

## What it replaces

| Endpoint id | Paid name | What you get |
|---|---|---|
| `yahoo-finance-free--get-quote` | Get quote ($0.05) | price, change, %, volume, market cap, currency, exchange, market status, one or more tickers |
| `yahoo-finance-free--get-historical-data` | Get historical prices ($0.05) | OHLCV + adj close for `1d`/`1wk`/`1mo` bars over the supported ranges |
| `yahoo-finance-free--get-closing-price` | Get closing price ($0.05) | one date: open/high/low/close/adj_close/volume, `is_trading_day` |
| `yahoo-finance-free--get-company-profile` | Get company profile ($0.05) | `assetProfile`, `summaryDetail`, `defaultKeyStatistics`, `financialData` |
| `yahoo-finance-free--get-stock-news` | Get market news ($0.05) | headline, publisher, link, publish time, related tickers |
| `yahoo-finance-free--search-tickers` | Search tickers ($0.05) | symbol, name, exchange, quote type, sector, industry, region |

## Sources actually used

| Group | Request |
|---|---|
| quote | `https://finance.yahoo.com/quote/<SYM>/` — the embedded `quoteSummary`; one page per symbol, capped at 10 |
| history | `https://finance.yahoo.com/quote/<SYM>/history/?period1=…&interval=1d` — the chart JSON Yahoo embeds in the page |
| closing price | `https://stockanalysis.com/api/symbol/s/<sym>/history?range=10Y&period=Daily` (+ `/info` only on a trading day) |
| company profile | `https://finance.yahoo.com/quote/<SYM>/` — the embedded `quoteSummary` blob |
| news | `https://finance.yahoo.com/quote/<SYM>/news/` — the server-rendered story stream |
| search | `https://stockanalysis.com/api/search?q=<query>` |

No `npm` dependencies. Helpers live in `endpoints/_lib.mjs` (Node `http`/`https`
rather than global `fetch`, because Yahoo's response headers exceed undici's
16 KiB limit).

## Robots decisions

- **`query1.finance.yahoo.com` is off limits.** Its `robots.txt` is
  `User-agent: * / Disallow: /`, so neither `/v8/finance/chart` nor
  `/v1/finance/search` is called — even though both answer without a key. The
  workspace note that they "work" describes a browser UA; it is not permission.
- **`finance.yahoo.com` quote pages are allowed.** Its `User-agent: *` section
  disallows `/xhr`, `/lookup`, `/p/`, `/r/`, `/quotes/*`, `/compare/`,
  `/screener/insider/` and the internal `_ms`/`_remote` paths — none of which we
  call. `/quote/<SYM>/` and `/quote/<SYM>/history/` are not disallowed, and they
  ship the same JSON the walled API would have returned.
- **Nasdaq is not used.** `api.nasdaq.com` does not answer requests from this
  host at all (IPv4 hangs 15–30 s, IPv6 `HTTP/2 INTERNAL_ERROR`), with our UA and
  with a browser UA alike.
- **CNBC's batch quote service is off limits.** `quote.cnbc.com/robots.txt` is
  `Disallow: /` for `*`, so it is not called even though one request would cover
  many symbols.
- **`stockanalysis.com`** disallows `/e/` and `/p/` under `User-agent: *`; its
  `/api/` paths are allowed and are what we call.
- One request per handler call, except batch quotes (one page per symbol, cap 10)
  and closing price (a second, 5-minute-cached `/info` call on trading days).
  Descriptive User-Agent
  (`OpenoidBot/0.1 (free Yahoo Finance stand-in; …)`), 30 s in-process cache,
  no retries, no proxies, no CAPTCHA solving.

## Missing compared with the paid version

- **No intraday bars.** `1m`…`1h` histories are rejected as `not_supported`. Only
  the robots-disallowed chart API serves them, and the public history page falls
  back to daily. `5d` and `3mo` *intervals* are also unsupported (Yahoo has no
  such frequency); `1d`, `1wk`, `1mo` work.
- **Batch quotes cost one page per symbol.** There is no batch quote endpoint on
  an allowed host (Yahoo's v7 batch API and CNBC's batch service are both
  `Disallow: /`), so a 10-symbol call fetches 10 quote pages. The cap is 10.
- **Quotes are the public page snapshot, not streaming.** Price, change, %,
  bid/ask, volume, market cap, currency, exchange and market status come from the
  embedded `quoteSummary`; it is the delayed public feed, and the paid listing's
  streaming "real-time" data is not reproduced. Extended-hours prices are not
  surfaced.
- **Closing price covers ~5 years of daily history.** The source returns at most
  ~1255 rows; older dates raise `not_supported` with the oldest available date
  instead of inventing a close. Adjusted close *is* available (`adj_close`), so
  that field is never guessed. Today's close returns `not_supported` until it is
  published.
- **US listings only for closing price.** Only the `s/` (US) symbol space works;
  `SHOP.TO` and friends return `not_found`. ETFs/funds have prices but no
  `exchange`/`currency` metadata there. History and news accept Yahoo's global
  symbols (`^GSPC`, `BRK-B`, `0700.HK`); profiles cover equities only, so an ETF
  or an index raises `not_supported`.
- **Key executives are absent.** Yahoo's embedded `summaryProfile` ships
  `companyOfficers: []` for every symbol tested, so the profile has no executive
  list. Sector, industry, business summary, key statistics and financial data are
  present.
- **Search coverage is a vendor list, not Yahoo's ranking.** `sector`,
  `industry`, `asset` and `region` are always `null` (not in the payload), and
  `exchange` is `null` for US listings. Foreign rows come back as bare tickers
  without `.SS`-style suffixes; at most ~50 rows per query.
- **News is one page of cards.** At most ~12 stories, no pagination (the "more"
  link is `/xhr`, disallowed). `published_at` is derived from the card's relative
  age ("47m ago"), so it is minute-accurate at best and `null` when unparseable.
- **No SLA.** Unofficial scraping of public pages: Yahoo can change its embedded
  JSON or its card markup at any time, and the 30 s cache means repeated calls may
  return the same snapshot.

## Run it

```sh
node server.mjs            # or: npm start   (PORT, default 8080)
node test/smoke.mjs        # or: npm test    — live, exits 0 and prints "N ok"
```

```sh
curl localhost:8080/health
curl localhost:8080/openapi.json

curl -s -XPOST localhost:8080/v1/run -H 'content-type: application/json' \
  -d '{"endpoint":"yahoo-finance-free--get-quote","input":{"symbols":"AAPL,MSFT"}}'

curl -s -XPOST localhost:8080/v1/run -H 'content-type: application/json' \
  -d '{"endpoint":"yahoo-finance-free--get-historical-data","input":{"symbol":"AAPL","range":"1mo","interval":"1d"}}'

curl -s -XPOST localhost:8080/v1/run -H 'content-type: application/json' \
  -d '{"endpoint":"yahoo-finance-free--get-closing-price","input":{"symbol":"AAPL","date":"2025-11-14"}}'

curl -s -XPOST localhost:8080/v1/run -H 'content-type: application/json' \
  -d '{"endpoint":"yahoo-finance-free--get-company-profile","input":{"symbol":"AAPL"}}'

curl -s -XPOST localhost:8080/v1/run -H 'content-type: application/json' \
  -d '{"endpoint":"yahoo-finance-free--get-stock-news","input":{"symbol":"AAPL","count":3}}'

curl -s -XPOST localhost:8080/v1/run -H 'content-type: application/json' \
  -d '{"endpoint":"yahoo-finance-free--search-tickers","input":{"query":"apple"}}'
```

Success is `{ "ok": true, "endpoint": "...", "data": { … } }`. Failure is
`{ "ok": false, "error": { "code": "...", "message": "..." } }` with
`invalid_input` 400, `not_found` 404, `not_supported` 422, `rate_limited` 429 and
the `upstream_*`/`fetch_failure` codes as 502.
