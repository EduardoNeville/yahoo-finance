# Yahoo Finance (`yahoo-finance`) — UPSTREAM — reverse-engineering brief (historical)

Generated 2026-12-14 from `~/projects/openoid/data/catalog.json` and
`data/harvest/details.jsonl`. Everything below was measured from this host; re-verify before trusting it.

## What the paid listing sells

Live quotes, OHLCV history, company profiles and market news from Yahoo Finance.

- catalog: **6 endpoints**, `access: x402`, billed x402 on eip155:8453, eip155:143
- price range: 0.05 – 0.05 USD per call
- the marketplace documents it at `https://parse.bot/marketplace/yahoofinance-com-api` — a generated scraper page, not an API

## The origin

- base URLs: `https://query1.finance.yahoo.com`, `https://finance.yahoo.com`
- wall: rate limited — 429 without a cookie/crumb

| url | measured 2026-12-14 | note |
|---|---|---|
| `https://query1.finance.yahoo.com/v8/finance/chart/AAPL` | 429 text/html 19B | "Too Many Requests" — needs bcookie + crumb, or pacing |
| `https://finance.yahoo.com/robots.txt` | 200 text/plain ATS | 56 disallows, /api/* and private paths |

## What the workspace already verified

- verdict: **keyless** — Live quotes, OHLCV history, company profiles, market news, ticker search

- `keyless` Yahoo Finance Chart API — https://query1.finance.yahoo.com/v8/finance/chart/AAPL (200, 35605B) Works with browser User-Agent; v7/quote returns 401 but v8/chart works; supports interval=1m,1h,1d, range=1d,5d,1mo,1y,max
- `keyless` Yahoo Finance Search — https://query1.finance.yahoo.com/v1/finance/search?q=apple (200, 35605B) Ticker search works with browser UA

## The specification you must reproduce

### `yahoo-finance--~get_closing_price`
- **get_closing_price** — `GET /get_closing_price`
- price: $0.0500 (fixed), category `equities`, tags `finance`
- Return the official daily closing price for a single ticker on one specific calendar date, interpreted in the listing exchange's local timezone (returned as exchange_timezone). One request per call. Alongside close the record carries adj_close (dividend/split-adjusted close), open, high, low, volume, currency, and exchange. If the date is not a trading day for that symbol (weekend, exchange holiday, or before the instrument's first trade), the call still succeeds with is_trading_day=false and every price field null; callers must treat null as 'no session', not zero. A malformed date, a future date, or an empty symbol is rejected as invalid input, and an unknown or delisted symbol returns a not-found input error.
- input spec (ODP, verbatim):
```json
{
 "queryParams": {
  "additionalProperties": false,
  "type": "object",
  "properties": {
   "date": {
    "description": "Calendar date in ISO form YYYY-MM-DD, interpreted in the exchange's local timezone. Must not be in the future.",
    "type": "string"
   },
   "symbol": {
    "description": "Stock ticker symbol (e.g., AAPL).",
    "type": "string"
   }
  },
  "required": [
   "date",
   "symbol"
  ]
 }
}
```
### `yahoo-finance--~get_company_profile`
- **Get company profile** — `GET /get_company_profile`
- price: $0.0500 (fixed), category `equities`, tags `finance`
- Obtain a detailed company profile including business summary, key executives, sector, industry, and financial metrics such as revenue, profit margins, and analyst recommendations. Returns structured modules: assetProfile, summaryDetail, defaultKeyStatistics, and financialData.
- input spec (ODP, verbatim):
```json
{
 "queryParams": {
  "additionalProperties": false,
  "type": "object",
  "properties": {
   "symbol": {
    "description": "Stock ticker symbol (e.g., AAPL).",
    "type": "string"
   }
  },
  "required": [
   "symbol"
  ]
 }
}
```
### `yahoo-finance--~get_historical_data`
- **Get historical prices** — `GET /get_historical_data`
- price: $0.0500 (fixed), category `equities`, tags `finance`
- Extract historical OHLCV price data for a single ticker over a configurable date range and interval. Returns timestamped records suitable for charting and technical analysis. Intraday intervals (1m-90m) require shorter ranges (1d-5d); daily and above work with any range.
- input spec (ODP, verbatim):
```json
{
 "queryParams": {
  "additionalProperties": false,
  "type": "object",
  "properties": {
   "symbol": {
    "description": "Stock ticker symbol (e.g., AAPL).",
    "type": "string"
   },
   "range": {
    "description": "Date range for historical data.",
    "type": "string"
   },
   "interval": {
    "description": "Data interval granularity.",
    "type": "string"
   }
  },
  "required": [
   "symbol"
  ]
 }
}
```
### `yahoo-finance--~get_quote`
- **Get quote** — `GET /get_quote`
- price: $0.0500 (fixed), category `equities`, tags `finance`
- Retrieve real-time stock quotes including current price, bid/ask, volume, market cap, and market status for one or more tickers. Supports batch lookups via comma-separated symbols. Each quote carries the full market snapshot visible on the Yahoo Finance quote page.
- input spec (ODP, verbatim):
```json
{
 "queryParams": {
  "additionalProperties": false,
  "type": "object",
  "properties": {
   "symbols": {
    "description": "Comma-separated list of stock ticker symbols (e.g., AAPL,MSFT,TSLA).",
    "type": "string"
   }
  },
  "required": [
   "symbols"
  ]
 }
}
```
### `yahoo-finance--~get_stock_news`
- **Get market news** — `GET /get_stock_news`
- price: $0.0500 (fixed), category `equities`, tags `finance`
- Gather the latest financial news articles related to a specified stock ticker. Returns headlines, publishers, links, publish timestamps, and related tickers for each article.
- input spec (ODP, verbatim):
```json
{
 "queryParams": {
  "additionalProperties": false,
  "type": "object",
  "properties": {
   "symbol": {
    "description": "Stock ticker symbol (e.g., AAPL).",
    "type": "string"
   },
   "count": {
    "description": "Number of news items to retrieve.",
    "type": "integer"
   }
  },
  "required": [
   "symbol"
  ]
 }
}
```
### `yahoo-finance--~search_tickers`
- **Search tickers** — `GET /search_tickers`
- price: $0.0500 (fixed), category `equities`, tags `finance`
- Search for stock tickers and companies by name or keyword. Returns matching equities, ETFs, and other instruments across global exchanges with symbol, name, exchange, quote type, sector, and industry.
- input spec (ODP, verbatim):
```json
{
 "queryParams": {
  "additionalProperties": false,
  "type": "object",
  "properties": {
   "query": {
    "description": "Search query string (e.g., Apple, Tesla, MSFT).",
    "type": "string"
   }
  },
  "required": [
   "query"
  ]
 }
}
```
