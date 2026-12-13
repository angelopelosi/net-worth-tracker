import { NextRequest, NextResponse } from 'next/server';
import YahooFinance from 'yahoo-finance2';
import { requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { findTrPriceListing, type TrPriceListing } from '@/lib/server/sync/trTickerLookup';
import { findBorsaItalianaListing } from '@/lib/services/borsaItalianaListingService';

export const maxDuration = 60;

const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
/** Lookups at a time: each one is a few calls to Yahoo and up to three pages of Borsa Italiana. */
const CONCURRENCY = 6;

/**
 * GET /api/sync/trade-republic/tickers?userId=…&isins=IE00B4L5Y983,…
 *
 * For «Importa da Trade Republic»: where each ISIN's price in EURO will come from
 * (`findTrPriceListing`): a Yahoo euro listing, else Borsa Italiana's page (`borsaItaliana`, with
 * the Yahoo symbol kept as ticker), else a Yahoo euro line checked by price. Neither: `null`, and
 * the page keeps the last trade's price as a manual one. Read-only, owner-gated; the owner accepted
 * Yahoo and Borsa Italiana as the price sources of instruments without an API (2026-12-09, 2026-12-13).
 */
export async function GET(request: NextRequest) {
  try {
    await requireSyncOwner(request, request.nextUrl.searchParams.get('userId'));
    const isins = [...new Set((request.nextUrl.searchParams.get('isins') ?? '').split(',').map((s) => s.trim().toUpperCase()))]
      .filter((s) => ISIN.test(s))
      .slice(0, 60);
    const tickers: Record<string, string | null> = {};
    const borsaItaliana: Record<string, NonNullable<TrPriceListing['borsaItaliana']>> = {};
    let next = 0;
    const worker = async () => {
      while (next < isins.length) {
        const isin = isins[next++];
        try {
          const listing = await findTrPriceListing(yahooFinance, isin, findBorsaItalianaListing);
          tickers[isin] = listing.ticker;
          if (listing.borsaItaliana) borsaItaliana[isin] = listing.borsaItaliana;
        } catch (error) {
          console.warn('[sync/trade-republic] ticker search failed', isin, error instanceof Error ? error.message : error);
          tickers[isin] = null;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, isins.length) }, worker));
    return NextResponse.json({ tickers, borsaItaliana });
  } catch (error) {
    return syncErrorResponse(error, 'GET /api/sync/trade-republic/tickers');
  }
}
