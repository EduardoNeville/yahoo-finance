// Company profile from the quoteSummary blob Yahoo embeds in /quote/<SYMBOL>/.
// query1/query2.finance.yahoo.com is robots-disallowed and 429s without a crumb;
// the quote page is allowed and carries the same modules. One request per call.
import { ToolError, assertSymbol, fetchText, quoteSummary, callDeadline, CALL_BUDGET_MS } from './_lib.mjs';

export const input = {
  type: 'object',
  properties: {
    symbol: {
      description: 'Stock ticker symbol (e.g., AAPL).',
      type: 'string',
    },
  },
  required: ['symbol'],
  additionalProperties: false,
};

const quoteUrl = (symbol) => `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/`;

const isWrapper = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
  && ('raw' in v || 'fmt' in v || 'longFmt' in v);

// Dates read better as Yahoo's own formatted string than as epoch seconds.
const DATE_KEY = /(Date|Quarter|End)$/;

function wrapperValue(v, key) {
  if (DATE_KEY.test(key) && typeof v.fmt === 'string' && v.fmt) return v.fmt;
  if (typeof v.raw === 'number' && Number.isFinite(v.raw)) return v.raw;
  return typeof v.fmt === 'string' && v.fmt ? v.fmt : null;
}

// {raw,fmt} -> number (or fmt string), recursing into modules. null means "absent",
// so callers can prune instead of shipping empties.
function normalize(v, key = '') {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v.trim() ? v : null;
  if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) {
    const items = v.map((item) => normalize(item)).filter((item) => item !== null);
    return items.length ? items : null;
  }
  if (typeof v !== 'object') return null;
  if (isWrapper(v)) return wrapperValue(v, key);
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === 'maxAge') continue;
    const normalized = normalize(val, k);
    if (normalized !== null) out[k] = normalized;
  }
  return Object.keys(out).length ? out : null;
}

function companyOfficers(value) {
  if (!Array.isArray(value)) return null;
  const officers = value
    .filter((officer) => officer && typeof officer.name === 'string' && officer.name)
    .map((officer) => {
      const out = { name: officer.name };
      if (officer.title) out.title = officer.title;
      if (Number.isFinite(officer.age)) out.age = officer.age;
      if (Number.isFinite(officer.yearBorn)) out.year_born = officer.yearBorn;
      if (Number.isFinite(officer.totalPay)) out.total_pay = officer.totalPay;
      if (Number.isFinite(officer.fiscalYear)) out.fiscal_year = officer.fiscalYear;
      return out;
    });
  return officers.length ? officers : null;
}

function assetProfile(profile) {
  if (!profile) return null;
  const out = {
    sector: profile.sector ?? null,
    industry: profile.industry ?? null,
    business_summary: profile.longBusinessSummary ?? null,
    website: profile.website ?? null,
    fullTimeEmployees: Number.isFinite(profile.fullTimeEmployees) ? profile.fullTimeEmployees : null,
    country: profile.country ?? null,
    city: profile.city ?? null,
  };
  // Yahoo's embedded quoteSummary currently ships companyOfficers: [] for every symbol.
  const officers = companyOfficers(profile.companyOfficers);
  if (officers) out.companyOfficers = officers;
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null && v !== ''));
}

export async function handler(input = {}) {
  const symbol = assertSymbol(input?.symbol);

  // The quote page is ~1.2 MB and the origin can be slow; the shared call budget caps it at 20 s.
  const deadline = callDeadline();
  const doc = await fetchText(quoteUrl(symbol), {
    accept: 'text/html,application/xhtml+xml',
    timeoutMs: CALL_BUDGET_MS,
    deadline,
  });
  const modules = quoteSummary(doc.text)?.modules;
  if (!modules) throw new ToolError('not_found', `no quote summary published for ${symbol}`);

  const price = modules.price ?? {};
  // ETFs, indices and crypto have a page but no company behind it.
  if (price.quoteType && price.quoteType !== 'EQUITY') {
    throw new ToolError('not_supported', `${symbol} is ${price.quoteType}, which has no company profile`);
  }

  const out = {
    symbol: normalize(price.symbol) ?? symbol,
    name: normalize(price.longName) ?? normalize(price.shortName),
    currency: normalize(price.currency),
    exchange: normalize(price.exchangeName) ?? normalize(price.exchange),
    assetProfile: assetProfile(modules.summaryProfile),
    summaryDetail: normalize(modules.summaryDetail),
    defaultKeyStatistics: normalize(modules.defaultKeyStatistics),
    financialData: normalize(modules.financialData),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v != null));
}
