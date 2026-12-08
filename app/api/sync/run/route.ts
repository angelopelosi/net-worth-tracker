import { NextRequest, NextResponse } from 'next/server';
import { assertNotDemo } from '@/lib/server/apiAuth';
import { readOwnerFromBody, requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { runSync } from '@/lib/server/sync/syncRunner';

export const maxDuration = 120;

/**
 * The owner's own request, as the PSU headers Enable Banking accepts: the IP Vercel saw first
 * (`x-forwarded-for`), the browser's user agent and accept headers. With them a bank treats the read
 * as made by the owner, outside PSD2's four unattended reads a day (`psuHeadersFor` sends them only
 * when they cover everything the bank requires).
 */
function psuHeadersOf(request: NextRequest): Record<string, string | undefined> {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return {
    'Psu-Ip-Address': forwarded || request.headers.get('x-real-ip') || undefined,
    'Psu-User-Agent': request.headers.get('user-agent') ?? undefined,
    'Psu-Referer': request.headers.get('referer') ?? undefined,
    'Psu-Accept': request.headers.get('accept') ?? undefined,
    'Psu-Accept-Charset': request.headers.get('accept-charset') ?? undefined,
    'Psu-Accept-Encoding': request.headers.get('accept-encoding') ?? undefined,
    'Psu-Accept-language': request.headers.get('accept-language') ?? undefined,
  };
}

/**
 * POST /api/sync/run  { userId }  →  SyncRunReport
 *
 * «Sincronizza ora»: the same pass the daily cron runs, on demand — with the owner present, so the
 * bank reads carry the owner's PSU headers and do not spend the day's unattended allowance, which
 * stays whole for the cron.
 */
export async function POST(request: NextRequest) {
  try {
    const { ownerId } = await readOwnerFromBody<{ userId?: unknown }>(request);
    const { decoded } = await requireSyncOwner(request, ownerId);
    assertNotDemo(decoded, ownerId);
    const report = await runSync(ownerId as string, 'manual', { psu: psuHeadersOf(request) });
    return NextResponse.json(report);
  } catch (error) {
    return syncErrorResponse(error, 'POST /api/sync/run');
  }
}
