# AGENTS.md — editing this hosted server

This repo is a **hosted free server** behind the Openoid gateway
(`https://gateway.openoid.eduardoneville.com`), not a from-scratch build
project. Facts live in `BRIEF.md` (hosting contract, canonical ids, runtime),
`UPSTREAM.md` (historical reverse-engineering brief for the paid listing), and
`README.md` (how to run, measured gaps).

## Commands

```sh
node --check handler.mjs server.mjs endpoints/_lib.mjs endpoints/*.mjs
node test/contract.mjs                       # offline; exits 0, prints "contract ok"
node test/smoke.mjs                          # live upstream; exits 0, prints "N ok"
PORT=18081 HOST=127.0.0.1 node server.mjs    # local contract check
```

Contract check: `GET /health` reports `provider: "yahoo-finance-free"`,
`endpoints: 6`; `GET /openapi.json`; `POST /v1/run` with a raw repo id such as
`yahoo-finance-free--get-quote` and `{"symbols":"AAPL"}`.

## Never change

- Endpoint ids (`yahoo-finance-free--<operation>`) and `PROVIDER.id`
  (`yahoo-finance-free`). The gateway canonicalises them to
  `yahoo_finance--<operation>`; renaming breaks the catalog and `/v1/run` mapping.
- Input field names in each endpoint's `input` schema (`symbol`, `symbols`,
  `date`, `range`, `interval`, `count`, `query`); the gateway validates against them.
- The response envelope: `{ ok: true, endpoint, data }` /
  `{ ok: false, error: { code, message } }`, and the status map in `server.mjs`
  (`invalid_input` 400, `not_found` 404, `not_supported` 422, `rate_limited` 429,
  upstream/fetch 502).
- The free, keyless, no-dependency contract: Node 22+ built-ins only, no `npm`
  packages, no credentials, no proxies, CAPTCHA solving or robots bypassing.
- Existing error codes and their HTTP statuses.

## Rules

- Keep one upstream request per handler call (documented exceptions: batch quote
  pages capped at 10; closing-price `/info` on trading days).
- Keep `HANDLERS` keys equal to `ENDPOINTS[].id`, `price_micros: 0`, and each input
  schema in sync with what the handler actually validates.
- Respect robots: never call `query1/query2.finance.yahoo.com` or other
  `Disallow: /` hosts (see `BRIEF.md` → Upstream).
- Return typed data, never raw HTML; drop unverifiable fields instead of guessing.

## Done

`node --check` passes, `node test/contract.mjs` exits 0, `node test/smoke.mjs`
exits 0, the contract check passes, and the change is one clean commit on `master`.
