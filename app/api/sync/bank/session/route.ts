import { NextRequest, NextResponse } from 'next/server';
import { assertNotDemo } from '@/lib/server/apiAuth';
import { readOwnerFromBody, requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { deleteSession } from '@/lib/server/sync/enableBanking';
import { updateSyncState } from '@/lib/server/sync/syncStore';
import { bankAccountKey } from '@/lib/utils/syncPlan';

/**
 * DELETE /api/sync/bank/session  { userId, sessionId }
 *
 * «Scollega»: closes the consent at Enable Banking (and, where the bank allows, at the bank), drops
 * the session and the bindings of its accounts. The cash accounts keep their last balance: they
 * simply stop moving with the bank.
 */
export async function DELETE(request: NextRequest) {
  try {
    const { ownerId, body } = await readOwnerFromBody<{ userId?: unknown; sessionId?: unknown }>(request);
    const { decoded } = await requireSyncOwner(request, ownerId);
    assertNotDemo(decoded, ownerId);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (!sessionId) return NextResponse.json({ error: 'Sessione non indicata.' }, { status: 400 });

    let found = false;
    await updateSyncState(ownerId as string, (current) => {
      const session = current.bankSessions.find((s) => s.sessionId === sessionId);
      found = !!session;
      if (!session) return {};
      const keys = new Set(session.accounts.map((a) => bankAccountKey(a.uid)));
      return {
        bankSessions: current.bankSessions.filter((s) => s.sessionId !== sessionId),
        bindings: current.bindings.filter((b) => !keys.has(b.sourceKey)),
        externalItems: current.externalItems.filter((i) => !keys.has(i.sourceKey)),
      };
    });
    if (!found) return NextResponse.json({ error: 'Collegamento non trovato.' }, { status: 404 });

    // Closed locally first: a failure at Enable Banking (already expired, already revoked) changes nothing here.
    await deleteSession(sessionId).catch((error) => console.warn('[sync] Enable Banking session delete failed', error));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return syncErrorResponse(error, 'DELETE /api/sync/bank/session');
  }
}
