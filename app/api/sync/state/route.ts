import { NextRequest, NextResponse } from 'next/server';
import { requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { readSyncState } from '@/lib/server/sync/syncStore';
import { syncProvidersConfigured } from '@/lib/server/sync/syncRunner';
import type { SyncStateResponse } from '@/types/sync';

/**
 * GET /api/sync/state?userId=…
 *
 * What «Collegamenti» draws: the bank consents (accounts with the IBAN masked), the bindings, what
 * the last read of every source saw, the last run's report, and which providers have keys here.
 */
export async function GET(request: NextRequest) {
  try {
    const { ownerId } = await requireSyncOwner(request, request.nextUrl.searchParams.get('userId'));
    const response: SyncStateResponse = { state: await readSyncState(ownerId), providers: syncProvidersConfigured() };
    return NextResponse.json(response);
  } catch (error) {
    return syncErrorResponse(error, 'GET /api/sync/state');
  }
}
