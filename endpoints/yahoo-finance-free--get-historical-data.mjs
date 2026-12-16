// Historical OHLCV, read from the chart payload Yahoo embeds in the (robots-allowed)
// /quote/<SYM>/history/ page. The walled query1 chart API itself is never called.
import { ToolError, bad, fetchText, jsonScripts, assertSymbol, ymd, callDeadline, CALL_BUDGET_MS } from './_lib.mjs';

const RANGES = ['1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'ytd', 'max'];
const INTERVALS = ['1m', '2m', '5m', '15m', '30m', '60m', '90m', '1h', '1d', '5d', '1wk', '1mo', '3mo'];

// The page only forwards these three frequencies to its embedded chart call; intraday,
// 5d and 3mo fall back to daily there, so they are reported as not supported instead.
const FREQUENCY = { '1d': '1d', '1wk': '1wk', '1mo': '1mo' };

// Bar counts that define a range better than a calendar window does.
const LAST_N = { '1d': 1, '5d': 5 };
const MONTHS = { '1mo': 1, '3mo': 3, '6mo': 6, '1y': 12, '2y': 24, '5y': 60, '10y': 120 };

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

function monthsAgo(now, months) {
  const d = new Date(now);
  const day = d.getUTCDate();
  d.setUTCDate(1); // avoid 31st-of-month overflow while shifting
  d.setUTCMonth(d.getUTCMonth() - months);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d;
}

// Window to ask for, plus the exact cutoff the returned bars are trimmed to.
function window(range, now) {
  if (range === 'max') return { startSec: 0, cutoff: null, keepLast: 0 };
  if (LAST_N[range]) return { startSec: Math.floor(now / 1000) - 14 * 86400, cutoff: null, keepLast: LAST_N[range] };
  const cutoff = range === 'ytd' ? `${new Date(now).getUTCFullYear()}-01-01` : isoDay(monthsAgo(now, MONTHS[range]).getTime());
  return { startSec: Math.floor(Date.parse(`${cutoff}T00:00:00Z`) / 1000) - 2 * 86400, cutoff, keepLast: 0 };
}

export const input = {
  type: 'object',
  additionalProperties: false,
  required: ['symbol'],
  properties: {
    symbol: { type: 'string', description: 'Stock ticker symbol (e.g., AAPL).' },
    range: {
      type: 'string',
      enum: RANGES,
      default: '1mo',
      description: 'Date range for historical data.',
    },
    interval: {
      type: 'string',
      enum: INTERVALS,
      default: '1d',
      description: 'Data interval granularity.',
    },
  },
};

export async function handler(raw) {
  const args = raw && typeof raw === 'object' ? raw : {};
  const symbol = assertSymbol(args.symbol);
  if (args.range !== undefined && typeof args.range !== 'string') throw bad('range must be a string');
  if (args.interval !== undefined && typeof args.interval !== 'string') throw bad('interval must be a string');
  const range = args.range === undefined ? '1mo' : args.range;
  const interval = args.interval === undefined ? '1d' : args.interval;
  if (!RANGES.includes(range)) throw bad(`range must be one of ${RANGES.join(', ')}`);
  if (!INTERVALS.includes(interval)) throw bad(`interval must be one of ${INTERVALS.join(', ')}`);

  const frequency = FREQUENCY[interval];
  if (!frequency) {
    throw new ToolError(
      'not_supported',
      `interval ${interval} is not available from the free source; it supports 1d, 1wk and 1mo bars`,
    );
  }

  const now = Date.now();
  const { startSec, cutoff, keepLast } = window(range, now);
  const url = 'https://finance.yahoo.com/quote/' + encodeURIComponent(symbol) + '/history/'
    + `?period1=${startSec}&period2=${Math.floor(now / 1000) + 86400}`
    + `&interval=${frequency}&frequency=${frequency}&filter=history`;

  const deadline = callDeadline();
  const page = await fetchText(url, {
    accept: 'text/html',
    timeoutMs: CALL_BUDGET_MS,
    maxBytes: 8_000_000,
    deadline,
  });
  const blob = jsonScripts(page.text).find((s) => s.url?.includes('/v8/finance/chart/'));
  let body = blob?.data;
  if (typeof body?.body === 'string') {
    try {
      body = JSON.parse(body.body);
    } catch {
      throw new ToolError('upstream_invalid', 'chart payload was not JSON');
    }
  }
  const chart = body?.chart;
  if (!chart) throw new ToolError('upstream_invalid', 'quote page carried no chart payload');

  const result = chart.result?.[0];
  if (!result) {
    const code = String(chart.error?.code || '');
    if (/not found|delisted|no data/i.test(`${code} ${chart.error?.description || ''}`)) {
      throw new ToolError('not_found', `no historical data for ${symbol}`);
    }
    throw new ToolError('upstream_error', `chart error: ${code || 'unknown'}`);
  }

  const offset = Number(result.meta?.gmtoffset) || 0;
  const stamps = result.timestamp || [];
  const bars = result.indicators?.quote?.[0] || {};
  const adj = result.indicators?.adjclose?.[0]?.adjclose || [];
  const points = [];
  for (let i = 0; i < stamps.length; i += 1) {
    const ts = stamps[i];
    const close = bars.close?.[i];
    // Yahoo pads the trailing bar with nulls when it has no trades yet.
    if (!Number.isFinite(ts) || close == null) continue;
    points.push({
      date: ymd(ts + offset),
      timestamp: ts,
      open: bars.open?.[i] ?? null,
      high: bars.high?.[i] ?? null,
      low: bars.low?.[i] ?? null,
      close,
      adj_close: adj[i] ?? null,
      volume: bars.volume?.[i] ?? null,
    });
  }

  const trimmed = keepLast ? points.slice(-keepLast) : cutoff ? points.filter((p) => p.date >= cutoff) : points;

  return {
    symbol: result.meta?.symbol || symbol,
    currency: result.meta?.currency ?? null,
    exchange: result.meta?.fullExchangeName ?? null,
    interval,
    range,
    points: trimmed,
  };
}
