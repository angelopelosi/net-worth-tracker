import { NextRequest, NextResponse } from 'next/server';
import { assertNotDemo } from '@/lib/server/apiAuth';
import { readOwnerFromBody, requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { runSync } from '@/lib/server/sync/syncRunner';

export const maxDuration = 120;

/**
 * POST /api/sync/run  { userId }  →  SyncRunReport
 *
 * «Sincronizza ora»: the same pass the daily cron runs, on demand. The owner is present, but the
 * reads go out without PSU headers like the cron's: one manual run a day stays well inside a bank's
 * allowance of four unattended reads.
 */
export async function POST(request: NextRequest) {
  try {
    const { ownerId } = await readOwnerFromBody<{ userId?: unknown }>(request);
    const { decoded } = await requireSyncOwner(request, ownerId);
    assertNotDemo(decoded, ownerId);
    const report = await runSync(ownerId as string, 'manual');
    return NextResponse.json(report);
  } catch (error) {
    return syncErrorResponse(error, 'POST /api/sync/run');
  }
}
