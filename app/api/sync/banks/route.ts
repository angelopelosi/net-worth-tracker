import { NextRequest, NextResponse } from 'next/server';
import { requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { isEnableBankingConfigured, listAspsps } from '@/lib/server/sync/enableBanking';

/**
 * GET /api/sync/banks?userId=…&country=IT
 *
 * The banks Enable Banking reaches in a country, for the «Collega una banca» picker: name, logo and
 * the longest consent each grants, in days.
 */
export async function GET(request: NextRequest) {
  try {
    await requireSyncOwner(request, request.nextUrl.searchParams.get('userId'));
    if (!isEnableBankingConfigured()) {
      return NextResponse.json({ error: 'Enable Banking non configurato su questo server.' }, { status: 503 });
    }
    const country = (request.nextUrl.searchParams.get('country') ?? 'IT').slice(0, 2).toUpperCase();
    const aspsps = await listAspsps(country);
    return NextResponse.json({
      banks: aspsps
        .map((a) => ({
          name: a.name,
          country: a.country,
          logo: a.logo,
          beta: a.beta === true,
          maxConsentDays: a.maximum_consent_validity ? Math.floor(a.maximum_consent_validity / 86_400) : undefined,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, 'it')),
    });
  } catch (error) {
    return syncErrorResponse(error, 'GET /api/sync/banks');
  }
}
