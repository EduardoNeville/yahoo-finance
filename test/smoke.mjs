// Live smoke test: one real call per handler group, asserting the documented
// shape rather than just "it returned something". Run: node test/smoke.mjs
import { HANDLERS } from '../handler.mjs';

let n = 0;
const ok = (cond, label) => {
  if (!cond) throw new Error(label);
  n += 1;
};
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

// Yesterday or earlier, skipping weekends: "today" has no published close yet.
function recentWeekday() {
  const d = new Date(Date.now() - 86_400_000);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

const groups = [
  ['quote', async () => {
    const r = await HANDLERS['yahoo-finance-free--get-quote']({ symbols: 'AAPL,MSFT' });
    ok(isNum(r.count) && r.count >= 2, 'quote: count >= 2');
    ok(Array.isArray(r.quotes) && r.quotes.length >= 2, 'quote: two quotes');
    for (const q of r.quotes) {
      ok(isStr(q.symbol), 'quote: string symbol');
      ok(isNum(q.price) && q.price > 0, `quote: numeric price for ${q.symbol}`);
      ok(q.change === null || isNum(q.change), 'quote: change is number or null');
      ok(isNum(q.volume) && q.volume > 0, 'quote: numeric volume');
    }
  }],
  ['closing price', async () => {
    const date = recentWeekday();
    const r = await HANDLERS['yahoo-finance-free--get-closing-price']({ symbol: 'AAPL', date });
    ok(r.symbol === 'AAPL' && r.date === date, 'closing: symbol and date echoed');
    ok(typeof r.is_trading_day === 'boolean', 'closing: is_trading_day is a boolean');
    if (r.is_trading_day) {
      ok(isNum(r.close) && r.close > 0, 'closing: numeric close on a trading day');
      ok(isNum(r.adj_close), 'closing: numeric adjusted close on a trading day');
      ok(isNum(r.volume), 'closing: numeric volume on a trading day');
    } else {
      ok(r.close === null && r.open === null && r.high === null && r.low === null, 'closing: null prices when not trading');
    }
  }],
  ['history', async () => {
    const r = await HANDLERS['yahoo-finance-free--get-historical-data']({ symbol: 'AAPL', range: '1mo', interval: '1d' });
    ok(r.symbol === 'AAPL' && r.interval === '1d' && r.range === '1mo', 'history: symbol and window echoed');
    ok(Array.isArray(r.points) && r.points.length > 0, 'history: at least one bar');
    for (const p of r.points) {
      ok(/^\d{4}-\d{2}-\d{2}$/.test(p.date), 'history: date is YYYY-MM-DD');
      ok(isNum(p.close) && p.close > 0, 'history: numeric close');
      ok(isNum(p.high) && isNum(p.low) && p.high >= p.low, 'history: high >= low');
    }
  }],
  ['profile', async () => {
    const r = await HANDLERS['yahoo-finance-free--get-company-profile']({ symbol: 'AAPL' });
    ok(r.symbol === 'AAPL', 'profile: symbol echoed');
    ok(isStr(r.name), 'profile: company name');
    const modules = ['assetProfile', 'summaryDetail', 'defaultKeyStatistics', 'financialData'];
    ok(modules.filter((m) => isObj(r[m])).length >= 1, 'profile: at least one module object');
    ok(isStr(r.assetProfile?.sector) || isStr(r.assetProfile?.business_summary), 'profile: sector or business summary');
  }],
  ['news', async () => {
    const r = await HANDLERS['yahoo-finance-free--get-stock-news']({ symbol: 'AAPL', count: 3 });
    ok(r.symbol === 'AAPL', 'news: symbol echoed');
    ok(Array.isArray(r.news) && r.news.length > 0, 'news: non-empty article list');
    ok(r.count === r.news.length, 'news: count matches list length');
    for (const item of r.news) {
      ok(isStr(item.title), 'news: headline');
      ok(isStr(item.url) && /^https?:\/\//.test(item.url), 'news: absolute link');
      ok(item.publisher === null || isStr(item.publisher), 'news: publisher is string or null');
      ok(item.published_at === null || /^\d{4}-\d{2}-\d{2}T/.test(item.published_at), 'news: ISO publish time or null');
      ok(Array.isArray(item.related_tickers), 'news: related tickers array');
    }
  }],
  ['search', async () => {
    const r = await HANDLERS['yahoo-finance-free--search-tickers']({ query: 'apple' });
    ok(r.query === 'apple', 'search: query echoed');
    ok(Array.isArray(r.results) && r.results.length > 0, 'search: non-empty result list');
    ok(r.count === r.results.length, 'search: count matches list length');
    for (const row of r.results) {
      ok(isStr(row.symbol), 'search: string symbol');
      ok(isStr(row.name), 'search: name');
      ok('exchange' in row && 'quote_type' in row && 'sector' in row && 'industry' in row, 'search: documented fields present');
    }
  }],
];

let failed = 0;
for (const [label, fn] of groups) {
  const before = n;
  try {
    await fn();
    console.log(`ok ${label} (${n - before} assertions)`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${label}: ${err.message}`);
  }
}

if (failed) {
  console.error(`${failed} handler group(s) failed`);
  process.exit(1);
}
console.log(`${n} ok`);
