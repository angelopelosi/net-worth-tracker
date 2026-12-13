import 'server-only';
import type YahooFinance from 'yahoo-finance2';
import {
  bestEurListing,
  eurListingCandidates,
  fxSymbolToEur,
  isMainEurListing,
  listingSearchNames,
  verifiedEurListings,
  type ListingQuote,
  type YahooSearchQuote,
} from '@/lib/utils/tradeRepublicImport';
import type { BorsaItalianaSegment } from '@/lib/utils/borsaItalianaListing';

type Yahoo = InstanceType<typeof YahooFinance>;

/**
 * Yahoo's answers are read WITHOUT the library's schema check: on 2026-12-13 every search failed it
 * (`typeDisp: "Equity"` where yahoo-finance2 3.14 wants `"equity"`), so no ISIN found a ticker. The
 * fields read here are few and each one is checked where it is used.
 */
const NO_VALIDATION = { validateResult: false } as const;

async function search(yahoo: Yahoo, query: string): Promise<YahooSearchQuote[]> {
  const result = (await yahoo.search(query, { quotesCount: 20, newsCount: 0 }, NO_VALIDATION)) as { quotes?: YahooSearchQuote[] };
  return (result.quotes ?? []).filter((q) => typeof q.symbol === 'string' && q.symbol.length > 0);
}

async function quotes(yahoo: Yahoo, symbols: string[]): Promise<ListingQuote[]> {
  if (symbols.length === 0) return [];
  const result = (await yahoo.quote(symbols, {}, NO_VALIDATION)) as unknown;
  const list = Array.isArray(result) ? result : [result];
  return list
    .filter((q): q is Record<string, unknown> => !!q && typeof q === 'object' && typeof (q as { symbol?: unknown }).symbol === 'string')
    .map((q) => ({
      symbol: q.symbol as string,
      exchange: typeof q.exchange === 'string' ? q.exchange : undefined,
      currency: typeof q.currency === 'string' ? q.currency : undefined,
      price: typeof q.regularMarketPrice === 'number' ? q.regularMarketPrice : undefined,
    }));
}

/** Where an imported instrument's price will come from. */
export interface TrPriceListing {
  /** The Yahoo symbol: the price's source when `borsaItaliana` is null, else the Esposizione's key. */
  ticker: string | null;
  /** Borsa Italiana's page that prices it in euro, with the price read now; null = Yahoo prices it. */
  borsaItaliana: { segment: BorsaItalianaSegment; price: number } | null;
}

/** Borsa Italiana's lookup by ISIN, injected so the tests need no network. */
export type FindBorsaItalianaListing = (isin: string) => Promise<{ segment: BorsaItalianaSegment; price: number | null } | null>;

/** The primary listing's price and its rate to euro (one quote, one rate): null when Yahoo has neither. */
async function primaryInEur(yahoo: Yahoo, symbol: string, extra: string[] = []) {
  const quoted = await quotes(yahoo, [symbol, ...extra]);
  const primary = quoted.find((q) => q.symbol === symbol);
  if (!primary || !(primary.price && primary.price > 0)) return { quoted, primary: null, rate: null };
  const fxSymbol = fxSymbolToEur(primary.currency);
  const rate = fxSymbol ? (await quotes(yahoo, [fxSymbol]))[0]?.price ?? null : 1;
  return { quoted, primary, rate };
}

/**
 * The source of an ISIN's price in euro.
 *
 * 1. Yahoo's search by ISIN: a euro listing on a main market there is the instrument itself
 *    (`STLAM.MI`, `VJPA.DE`), quoted in euro (`EXCH.AS` quotes in dollars on a euro market: dropped).
 * 2. Otherwise Borsa Italiana's own page, by ISIN (the owner's choice of 2026-12-13): an ETF, an
 *    ETC or a share on MTA/GEM, in euro — for what Yahoo finds only in dollars (`IWDA.L`, `TSLA`)
 *    or not at all. When Yahoo has the primary listing, the page's price must match it turned into
 *    euro, as a guard on a line quoted in another currency; the Yahoo symbol stays the ticker.
 * 3. Otherwise a regional euro line of the ISIN (`….SG`) or one found by the primary's NAME, which
 *    counts only when its price matches the primary's in euro — never another class or company.
 */
export async function findTrPriceListing(
  yahoo: Yahoo,
  isin: string,
  findBorsaItaliana: FindBorsaItalianaListing
): Promise<TrPriceListing> {
  const byIsin = await search(yahoo, isin);
  const direct = eurListingCandidates(byIsin);
  const directQuotes = await quotes(yahoo, direct.slice(0, 8));
  const directEur = direct.filter((symbol) => directQuotes.some((q) => q.symbol === symbol && q.currency === 'EUR' && (q.price ?? 0) > 0));
  if (directEur.length > 0 && isMainEurListing(byIsin, directEur[0])) return { ticker: directEur[0], borsaItaliana: null };

  const found = byIsin.filter((q) => directEur.includes(q.symbol!)).map((q) => ({ symbol: q.symbol!, exchange: q.exchange }));
  const primary = byIsin.find((q) => !direct.includes(q.symbol!) && q.quoteType !== 'OPTION' && q.quoteType !== 'FUTURE');
  const yahooTicker = primary?.symbol ?? bestEurListing(found);
  let reference: Awaited<ReturnType<typeof primaryInEur>> | null = null;

  const page = await findBorsaItaliana(isin).catch(() => null);
  if (page && page.price !== null && page.price > 0) {
    if (primary) reference = await primaryInEur(yahoo, primary.symbol!);
    const matches =
      !reference?.primary || !reference.rate || verifiedEurListings(reference.primary, [{ symbol: 'BI', exchange: 'MIL', currency: 'EUR', price: page.price }], reference.rate, 0.06).length > 0;
    if (matches) return { ticker: yahooTicker, borsaItaliana: { segment: page.segment, price: page.price } };
  }

  if (!primary) return { ticker: bestEurListing(found), borsaItaliana: null };
  const byName = new Map<string, YahooSearchQuote>();
  for (const name of listingSearchNames(primary)) {
    for (const q of await search(yahoo, name)) {
      if (eurListingCandidates([q]).length > 0 && !direct.includes(q.symbol!)) byName.set(q.symbol!, q);
    }
    if (byName.size >= 8) break;
  }
  if (byName.size === 0) return { ticker: bestEurListing(found), borsaItaliana: null };

  const { quoted, primary: primaryQuote, rate } = await primaryInEur(yahoo, primary.symbol!, [...byName.keys()].slice(0, 8));
  if (!primaryQuote || !rate) return { ticker: bestEurListing(found), borsaItaliana: null };
  const candidates = quoted
    .filter((q) => q.symbol !== primary.symbol)
    .map((q) => ({ ...q, exchange: q.exchange ?? byName.get(q.symbol)?.exchange }));
  const verified = verifiedEurListings(primaryQuote, candidates, rate);
  return {
    ticker: bestEurListing([...found, ...verified.map((symbol) => ({ symbol, exchange: byName.get(symbol)?.exchange }))]),
    borsaItaliana: null,
  };
}
