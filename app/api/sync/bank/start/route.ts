import { randomBytes } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { assertNotDemo } from '@/lib/server/apiAuth';
import { readOwnerFromBody, requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { bankRedirectUrl, isEnableBankingConfigured, listAspsps, startAuthorization } from '@/lib/server/sync/enableBanking';
import { savePendingAuth } from '@/lib/server/sync/syncStore';
import { consentValidUntil } from '@/lib/utils/syncPlan';

/**
 * POST /api/sync/bank/start  { userId, aspspName, aspspCountry }  →  { url }
 *
 * Opens a consent at one bank: a random single-use `state` is stored with the owner (30 minutes),
 * Enable Banking answers the bank's authorisation URL, the page sends the browser there. The bank
 * comes back to `/api/sync/bank/callback`, which finds the owner by that `state` — the callback
 * carries no Firebase token, it is a plain browser redirect.
 */
export async function POST(request: NextRequest) {
  try {
    const { ownerId, body } = await readOwnerFromBody<{ userId?: unknown; aspspName?: unknown; aspspCountry?: unknown }>(request);
    const { decoded } = await requireSyncOwner(request, ownerId);
    assertNotDemo(decoded, ownerId);

    if (!isEnableBankingConfigured()) {
      return NextResponse.json({ error: 'Enable Banking non configurato su questo server.' }, { status: 503 });
    }
    const redirectUrl = bankRedirectUrl();
    if (!redirectUrl) {
      return NextResponse.json({ error: 'Manca NEXT_PUBLIC_APP_URL (o ENABLE_BANKING_REDIRECT_URL): la banca non saprebbe dove riportarti.' }, { status: 503 });
    }
    const aspspName = typeof body.aspspName === 'string' ? body.aspspName.trim() : '';
    const aspspCountry = typeof body.aspspCountry === 'string' ? body.aspspCountry.trim().toUpperCase().slice(0, 2) : '';
    if (!aspspName || !aspspCountry) {
      return NextResponse.json({ error: 'Indica la banca e il paese.' }, { status: 400 });
    }

    const bank = (await listAspsps(aspspCountry)).find((a) => a.name === aspspName);
    if (!bank) {
      return NextResponse.json({ error: `«${aspspName}» non è tra le banche raggiungibili in ${aspspCountry}.` }, { status: 404 });
    }

    const state = randomBytes(32).toString('base64url');
    await savePendingAuth(state, { ownerId: ownerId as string, aspspName, aspspCountry, createdAt: new Date() });
    const { url } = await startAuthorization({
      aspspName,
      aspspCountry,
      state,
      redirectUrl,
      validUntil: consentValidUntil(bank.maximum_consent_validity),
    });
    return NextResponse.json({ url });
  } catch (error) {
    return syncErrorResponse(error, 'POST /api/sync/bank/start');
  }
}
