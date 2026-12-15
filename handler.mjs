// Catalog rows for the free yahoo-finance stand-in, in the shape of
// ~/projects/openoid/src/free-data.mjs. One module per endpoint keeps each
// source's quirks (and its robots decision) next to the parser.
import * as closingPrice from './endpoints/yahoo-finance-free--get-closing-price.mjs';
import * as companyProfile from './endpoints/yahoo-finance-free--get-company-profile.mjs';
import * as historicalData from './endpoints/yahoo-finance-free--get-historical-data.mjs';
import * as quote from './endpoints/yahoo-finance-free--get-quote.mjs';
import * as stockNews from './endpoints/yahoo-finance-free--get-stock-news.mjs';
import * as searchTickers from './endpoints/yahoo-finance-free--search-tickers.mjs';

export const PROVIDER = {
  id: 'yahoo-finance-free',
  name: 'Yahoo Finance',
  description: 'Free stand-in for the paid Yahoo Finance listing: quotes, OHLCV history, profiles and news from public Yahoo pages and keyless public market-data endpoints.',
  url: 'https://finance.yahoo.com',
  docs_url: 'https://finance.yahoo.com/quote/AAPL/',
};

const row = (id, name, description, mod) => ({
  id,
  provider: 'yahoo-finance-free',
  name,
  description,
  price_micros: 0,
  category: 'equities',
  tags: ['free', 'no-markup', 'equities'],
  handler: id,
  input: mod.input,
});

export const ENDPOINTS = [
  row(
    'yahoo-finance-free--get-closing-price',
    'Get closing price',
    'Return the official daily closing price for one ticker on one calendar date, with open/high/low/volume and dividend/split-adjusted close; non-trading days return is_trading_day=false with null prices.',
    closingPrice,
  ),
  row(
    'yahoo-finance-free--get-company-profile',
    'Get company profile',
    'Company business summary, sector, industry, key statistics and financial metrics as structured modules.',
    companyProfile,
  ),
  row(
    'yahoo-finance-free--get-historical-data',
    'Get historical prices',
    'OHLCV history for one ticker over a configurable range and interval.',
    historicalData,
  ),
  row(
    'yahoo-finance-free--get-quote',
    'Get quote',
    'Real-time quote snapshot for one or more comma-separated tickers: price, change, volume, market cap and market status.',
    quote,
  ),
  row(
    'yahoo-finance-free--get-stock-news',
    'Get market news',
    'Latest news articles for a ticker with headline, publisher, link, publish time and related tickers.',
    stockNews,
  ),
  row(
    'yahoo-finance-free--search-tickers',
    'Search tickers',
    'Search tickers and companies by name or keyword, returning symbol, name, exchange, quote type, industry and region.',
    searchTickers,
  ),
];

export const HANDLERS = {
  'yahoo-finance-free--get-closing-price': closingPrice.handler,
  'yahoo-finance-free--get-company-profile': companyProfile.handler,
  'yahoo-finance-free--get-historical-data': historicalData.handler,
  'yahoo-finance-free--get-quote': quote.handler,
  'yahoo-finance-free--get-stock-news': stockNews.handler,
  'yahoo-finance-free--search-tickers': searchTickers.handler,
};
