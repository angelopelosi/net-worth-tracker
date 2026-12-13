import { NextRequest, NextResponse } from 'next/server';
import YahooFinance from 'yahoo-finance2';
import { requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { eurListingCandidates, type YahooSearchQuote } from '@/lib/utils/tradeRepublicImport';

export const maxDuration = 60;

const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;

/**
 * GET /api/sync/trade-republic/tickers?userId=…&isins=IE00B4L5Y983,…
 *
 * For «Importa da Trade Republic»: the Yahoo ticker of each ISIN's listing in EURO (Xetra first,
 * then Milano and the other euro markets — `eurListingCandidates`), so the evening price job can
 * price the instrument in the money Trade Republic trades it in. `null` when Yahoo has no euro
 * listing: the page then keeps the last trade's price as a manual one. Read-only, owner-gated; the
 * owner accepted Yahoo as the price source of instruments without an API (decision of 2026-12-09).
 */
export async function GET(request: NextRequest) {
  try {
    await requireSyncOwner(request, request.nextUrl.searchParams.get('userId'));
    const isins = [...new Set((request.nextUrl.searchParams.get('isins') ?? '').split(',').map((s) => s.trim().toUpperCase()))]
      .filter((s) => ISIN.test(s))
      .slice(0, 60);
    const tickers: Record<string, string | null> = {};
    for (const isin of isins) {
      try {
        const result = (await yahooFinance.search(isin, { quotesCount: 10, newsCount: 0 })) as { quotes?: YahooSearchQuote[] };
        tickers[isin] = eurListingCandidates(result.quotes ?? [])[0] ?? null;
      } catch (error) {
        console.warn('[sync/trade-republic] ticker search failed', isin, error);
        tickers[isin] = null;
      }
    }
    return NextResponse.json({ tickers });
  } catch (error) {
    return syncErrorResponse(error, 'GET /api/sync/trade-republic/tickers');
  }
}
