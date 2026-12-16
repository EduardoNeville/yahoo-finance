// Market news for one ticker: the server-rendered stream on /quote/<SYM>/news/.
// The page embeds no news JSON (only config/quote blobs), so the story cards are
// parsed out of the markup. Sold fields: title, publisher, link, published_at,
// related_tickers, type. Yahoo only prints relative ages ("47m ago") on the card,
// so published_at is derived from that label; day-or-older labels are minute-accurate
// at best. shortcut: relative-only timestamps, upgrade if a page exposes real pubDates.
import { ToolError, bad, fetchText, htmlToText, assertSymbol, callDeadline, CALL_BUDGET_MS } from './_lib.mjs';

export const input = {
  type: 'object',
  additionalProperties: false,
  properties: {
    symbol: { type: 'string', description: 'Stock ticker symbol (e.g., AAPL).' },
    count: { type: 'integer', description: 'Number of news items to retrieve.', default: 10, minimum: 1, maximum: 50 },
  },
  required: ['symbol'],
};

const parseCount = (v) => {
  if (v === undefined) return 10;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw bad('count must be an integer');
  if (v < 1 || v > 50) throw bad('count must be between 1 and 50');
  return v;
};

// "40m ago" / "2h ago" / "3d ago" / "just now" -> ISO. Unparseable -> null.
function ageToIso(label, now = Date.now()) {
  const s = String(label || '').trim().toLowerCase();
  if (/^just now$|^\d+s ago$/.test(s)) return new Date(now).toISOString();
  const m = s.match(/^(\d+)\s*(m|h|d|w|mo|y)\s*ago$/);
  if (!m) return null;
  const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3, mo: 30 * 86400e3, y: 365 * 86400e3 }[m[2]];
  return new Date(now - Number(m[1]) * unit).toISOString();
}

const firstMatch = (re, s) => (s.match(re) || [])[1];

function parseItem(chunk) {
  const titleAttr = firstMatch(/<a[^>]*class="[^"]*\btitles\b[^"]*"[^>]*>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/, chunk)
    ?? firstMatch(/<a[^>]*class="[^"]*\btitles\b[^"]*"[^>]*title="([^"]*)"/, chunk)
    ?? firstMatch(/<a[^>]*aria-label="([^"]*)"[^>]*href="[^"]*articles/, chunk);
  const title = titleAttr ? htmlToText(titleAttr) : null;
  if (!title) return null;

  const url = firstMatch(/<a[^>]*class="[^"]*\btitles\b[^"]*"[^>]*href="([^"]+)"/, chunk)
    ?? firstMatch(/href="(https?:\/\/[^"]*\/articles\/[^"]+)"/, chunk)
    ?? null;

  const publishing = firstMatch(/<div class="publishing[^"]*">([\s\S]*?)<\/div>/, chunk);
  const publisherLine = publishing ? htmlToText(publishing) : null;
  const [publisher, age] = publisherLine
    ? (publisherLine.split('•').map((p) => p.trim()))
    : [null, null];
  const publishedAt = ageToIso(age);

  const related = [...chunk.matchAll(/data-testid="ticker-container"[^>]*aria-label="([^"]+)"/g)].map((m) => m[1].trim().toUpperCase());

  const type = firstMatch(/class="stream-item\s+([a-z]+)-item/, chunk) || 'story';

  return {
    title: title.replace(/\s+/g, ' ').trim(),
    publisher: publisher ? publisher.replace(/\s+/g, ' ').trim() || null : null,
    url: url ? htmlToText(url) : null,
    published_at: publishedAt,
    related_tickers: [...new Set(related.filter(Boolean))],
    type,
  };
}

export async function handler(input) {
  const symbol = assertSymbol(input?.symbol);
  const count = parseCount(input?.count);
  const deadline = callDeadline();

  const doc = await fetchText(`https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/news/`, {
    accept: 'text/html,application/xhtml+xml',
    timeoutMs: CALL_BUDGET_MS,
    deadline,
  });
  const html = doc.text;

  const news = html
    .split(/<li class="stream-item\s/)
    .slice(1)
    .map((chunk) => parseItem(chunk.slice(0, Math.max(0, chunk.indexOf('</li>')))))
    .filter(Boolean)
    .slice(0, count);

  if (news.length === 0 && !html.includes('data-testid="news-stream"')) {
    throw new ToolError('not_found', `no news stream for symbol ${symbol}`);
  }

  return { symbol, count: news.length, news };
}
