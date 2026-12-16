// Search tickers — free stand-in for yahoo-finance--~search_tickers.
//
// Source: stockanalysis.com's own site search. Nasdaq's autocomplete API was the
// first choice but is unreachable from our hosts (request sent, no response).
// Its robots.txt allows /api/ for `*`; one request per call.
import { bad, getJson, callDeadline } from './_lib.mjs';

// Exchange codes this source prefixes onto non-US ids (`TSX-APLE`, `s: "tsx/APLE"`).
// Listed so that a stray dash in an id is not mistaken for an exchange.
// shortcut: only codes observed in live payloads are listed; add new ones as they appear.
const EXCHANGES = new Set([
  'AMS', 'BCBA', 'BELEX', 'BIT', 'BKK', 'BMV', 'BOM', 'BRVM', 'BUL', 'BVMF', 'BVC', 'BVL',
  'ELI', 'ETR', 'FRA', 'HKG', 'IDX', 'IST', 'KASE', 'KLSE', 'KRX', 'LON', 'MUTF', 'NEO', 'NGX',
  'NSE', 'OTC', 'PSX', 'SHA', 'SNSE', 'SWX', 'TSX', 'TYO', 'VIE', 'WSE', 'ZSE',
]);

// `st` refines `t` on non-US rows: t="sy" (symbol) plus st="s"|"e"|"m".
const QUOTE_TYPES = { s: 'EQUITY', e: 'ETF', m: 'MUTUALFUND' };

export const input = {
  type: 'object',
  additionalProperties: false,
  required: ['query'],
  properties: {
    query: {
      type: 'string',
      description: 'Search query string (e.g., Apple, Tesla, MSFT).',
    },
  },
};

function toResult(row) {
  const id = String(row?.id ?? '');
  const symbol = String(row?.s ?? '').split('/').pop().trim();
  const name = String(row?.n ?? '').trim();
  if (!symbol || !name) return null;
  const prefix = id.includes('-') ? id.split('-')[0].toUpperCase() : null;
  const typeCode = row.st ?? row.t;
  return {
    symbol,
    name,
    exchange: prefix && EXCHANGES.has(prefix) ? prefix : null,
    quote_type: QUOTE_TYPES[typeCode] ?? null,
    sector: null,
    industry: null,
    asset: null,
    region: null,
  };
}

export async function handler(input) {
  if (typeof input?.query !== 'string') throw bad('query must be a string');
  const query = input.query.trim();
  if (!query) throw bad('query is required');

  const deadline = callDeadline();
  const doc = await getJson(`https://stockanalysis.com/api/search?q=${encodeURIComponent(query)}`, { deadline });
  const rows = Array.isArray(doc?.data) ? doc.data : [];
  const results = rows.map(toResult).filter(Boolean);
  return { query, count: results.length, results };
}
