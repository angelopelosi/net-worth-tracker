import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/server/apiAuth';
import { runSync } from '@/lib/server/sync/syncRunner';
import { syncOwnerUid } from '@/lib/server/sync/syncAuth';

export const maxDuration = 300;

/**
 * GET /api/cron/sync-accounts — daily, 17:00 UTC (vercel.json)
 *
 * Reads the linked bank accounts (Enable Banking) and the brokers (Trading 212, eToro) for the ONE
 * owner of this deployment (`SYNC_OWNER_UID`) and writes the bound assets. Scheduled an hour BEFORE
 * `/api/cron/monthly-snapshot` (18:00 UTC): Vercel fires a Hobby cron anywhere inside its hour, so
 * 17:00 always lands before the evening snapshot, which then records the fresh balances.
 *
 * Security: the shared CRON_SECRET, as every cron.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!verifyCronSecret(token)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const ownerId = syncOwnerUid();
  if (!ownerId) {
    return NextResponse.json({ skipped: true, reason: 'SYNC_OWNER_UID not configured' });
  }

  try {
    const report = await runSync(ownerId, 'cron');
    const counts = report.results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
    console.log('[cron/sync-accounts]', counts);
    return NextResponse.json({ ok: true, counts });
  } catch (error) {
    console.error('[cron/sync-accounts] failed', error);
    return NextResponse.json({ error: 'Sync failed' }, { status: 500 });
  }
}
