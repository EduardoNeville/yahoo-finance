// Live quotes for one or more tickers, read from the quoteSummary blob Yahoo
// embeds in the (robots-allowed) /quote/<SYM>/ page.
//
// Why not a batch API: Yahoo's own v7 quote endpoint lives on
// query1.finance.yahoo.com, whose robots.txt is Disallow: /, and CNBC's batch
// quote service is Disallow: / too. A batch therefore costs one small page per
// symbol (capped at 10, 30 s cache), which is the price of staying inside robots.
import { ToolError, fetchText, quoteSummary, raw, round, assertSymbol, callDeadline, CALL_BUDGET_MS } from './_lib.mjs';

export const input = {
  type: 'object',
  additionalProperties: false,
  required: ['symbols'],
  properties: {
    symbols: {
      type: 'string',
      description: 'Comma-separated list of stock ticker symbols (e.g., AAPL,MSFT,TSLA).',
    },
  },
};

const MAX_SYMBOLS = 10;
const quoteUrl = (symbol) => `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/`;

function parseSymbols(value) {
  if (typeof value !== 'string') throw new ToolError('invalid_input', 'symbols must be a comma-separated string');
  const seen = new Set();
  const out = [];
  for (const part of value.split(',')) {
    if (!part.trim()) continue;
    const symbol = assertSymbol(part);
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    out.push(symbol);
  }
  if (!out.length) throw new ToolError('invalid_input', 'symbols is required');
  if (out.length > MAX_SYMBOLS) {
    throw new ToolError('invalid_input', `at most ${MAX_SYMBOLS} symbols per call, got ${out.length}`);
  }
  return out;
}

function toQuote(modules) {
  const p = modules?.price;
  const price = raw(p?.regularMarketPrice);
  if (price == null) return null;
  const pct = raw(p.regularMarketChangePercent);
  const bid = raw(modules?.summaryDetail?.bid);
  const ask = raw(modules?.summaryDetail?.ask);
  return {
    symbol: String(p.symbol || '').toUpperCase() || null,
    name: p.longName || p.shortName || null,
    price,
    change: round(raw(p.regularMarketChange), 4),
    change_percent: pct == null ? null : round(pct * 100, 4),
    bid: round(bid, 4),
    ask: round(ask, 4),
    volume: raw(p.regularMarketVolume),
    market_cap: raw(p.marketCap),
    currency: p.currency || null,
    exchange: p.exchangeName || null,
    market_status: p.marketState || null,
    updated_at: Number.isFinite(p.regularMarketTime) ? new Date(p.regularMarketTime * 1000).toISOString() : null,
  };
}

export async function handler(input) {
  const symbols = parseSymbols(input?.symbols);
  const deadline = callDeadline();
  const quotes = [];
  let firstError = null;

  for (const symbol of symbols) {
    if (Date.now() >= deadline) {
      firstError ??= new ToolError('fetch_failure', `call budget of ${CALL_BUDGET_MS} ms exhausted`);
      break;
    }
    try {
      const doc = await fetchText(quoteUrl(symbol), {
        accept: 'text/html,application/xhtml+xml',
        timeoutMs: CALL_BUDGET_MS,
        maxBytes: 8_000_000,
        deadline,
      });
      const quote = toQuote(quoteSummary(doc.text)?.modules);
      if (quote) quotes.push(quote);
      else firstError ??= new ToolError('not_found', `no quote published for ${symbol}`);
    } catch (err) {
      // A rate limit must stop the batch, not be skipped symbol by symbol.
      if (err instanceof ToolError && err.code === 'rate_limited') throw err;
      if (err instanceof ToolError && err.code === 'fetch_failure' && Date.now() >= deadline) {
        firstError ??= err;
        break;
      }
      if (err instanceof ToolError && err.code === 'not_found') {
        firstError ??= new ToolError('not_found', `no quote found for ${symbol}`);
      } else {
        firstError ??= err;
      }
    }
  }

  if (!quotes.length) {
    throw firstError ?? new ToolError('not_found', `no quote found for ${symbols.join(', ')}`);
  }
  return { count: quotes.length, quotes };
}
