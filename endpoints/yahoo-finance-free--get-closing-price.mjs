// Closing price for one calendar date. Yahoo's chart API lives on
// query1.finance.yahoo.com, which its robots.txt disallows, so the free stand-in
// reads stockanalysis.com's public JSON instead (robots.txt allows /api/).
import { ToolError, getJson, assertSymbol, assertDate, callDeadline } from './_lib.mjs';

const API = 'https://stockanalysis.com/api/symbol/s';

// shortcut: stockanalysis caps daily history at ~1255 rows (five years); dates
// older than the oldest row are reported as not_supported instead of guessed.
const DAILY_CAP = 1255;

// The only exchange -> timezone mappings verified against this source.
const EXCHANGE_TZ = { NASDAQ: 'America/New_York', NYSE: 'America/New_York', AMEX: 'America/New_York' };

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const noSession = (symbol, date) => ({
  symbol,
  date,
  exchange: null,
  exchange_timezone: null,
  currency: null,
  is_trading_day: false,
  open: null,
  high: null,
  low: null,
  close: null,
  adj_close: null,
  volume: null,
});

export const input = {
  type: 'object',
  additionalProperties: false,
  required: ['date', 'symbol'],
  properties: {
    date: {
      type: 'string',
      description: "Calendar date in ISO form YYYY-MM-DD, interpreted in the exchange's local timezone. Must not be in the future.",
    },
    symbol: {
      type: 'string',
      description: 'Stock ticker symbol (e.g., AAPL).',
    },
  },
};

export async function handler({ date, symbol } = {}) {
  const sym = assertSymbol(symbol);
  const day = assertDate(date);
  const deadline = callDeadline();
  const path = `${API}/${encodeURIComponent(sym.toLowerCase())}`;

  let rows;
  try {
    ({ data: rows } = await getJson(`${path}/history?range=10Y&period=Daily`, { deadline }));
  } catch (err) {
    // 404 unknown page, 400 unknown symbol body.
    if (err instanceof ToolError && /upstream responded (400|404)/.test(err.message)) {
      throw new ToolError('not_found', `no daily history for ${sym}`);
    }
    throw err;
  }
  if (!Array.isArray(rows) || rows.length === 0) throw new ToolError('not_found', `no daily history for ${sym}`);

  const row = rows.find((r) => r?.t === day);
  if (!row) {
    // Today is a session without a published close yet; is_trading_day=false would be a wrong field.
    if (day === new Date().toISOString().slice(0, 10)) {
      throw new ToolError('not_supported', `today's close for ${sym} is not published yet`);
    }
    const oldest = rows.reduce((a, r) => (r?.t < a ? r.t : a), rows[0]?.t);
    if (day < oldest && rows.length >= DAILY_CAP) {
      throw new ToolError('not_supported', `daily history for ${sym} only reaches back to ${oldest}`);
    }
    // Weekend, exchange holiday, or before the first trade.
    return noSession(sym, day);
  }

  // Only a real session needs listing metadata, so non-trading days cost one request.
  const info = await getJson(`${path}/info`, { ttlMs: 300_000, deadline }).catch(() => null);
  const exchange = info?.data?.exchange ?? null;

  return {
    symbol: sym,
    date: day,
    exchange,
    exchange_timezone: EXCHANGE_TZ[String(exchange).toUpperCase()] ?? null,
    currency: info?.data?.curr?.price ?? null,
    is_trading_day: true,
    open: finite(row.o),
    high: finite(row.h),
    low: finite(row.l),
    close: finite(row.c),
    adj_close: finite(row.a),
    volume: Number.isFinite(row.v) ? Math.round(row.v) : null,
  };
}
