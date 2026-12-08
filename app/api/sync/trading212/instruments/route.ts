import { NextRequest, NextResponse } from 'next/server';
import { requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { isTrading212Configured, readTrading212InstrumentTypes } from '@/lib/server/sync/brokers';

/**
 * GET /api/sync/trading212/instruments?userId=…&tickers=AAPL_US_EQ,VWCEd_EQ
 *
 * The Trading 212 type (`STOCK`, `ETF`…) of the given tickers, from the broker's own catalogue — for
 * «Crea e abbina tutti», which types each new instrument with it. `available: false` when the key may
 * not read the catalogue: the page then types by name. Read-only; one catalogue call (1 req / 50 s).
 */
export async function GET(request: NextRequest) {
  try {
    await requireSyncOwner(request, request.nextUrl.searchParams.get('userId'));
    if (!isTrading212Configured()) {
      return NextResponse.json({ error: 'Trading 212 non configurato su questo server.' }, { status: 503 });
    }
    const tickers = (request.nextUrl.searchParams.get('tickers') ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '' && t.length <= 40)
      .slice(0, 500);
    if (tickers.length === 0) return NextResponse.json({ available: true, types: {} });
    return NextResponse.json(await readTrading212InstrumentTypes(tickers));
  } catch (error) {
    return syncErrorResponse(error, 'GET /api/sync/trading212/instruments');
  }
}
