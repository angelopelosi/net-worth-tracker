import { NextRequest, NextResponse } from 'next/server';
import { assertNotDemo } from '@/lib/server/apiAuth';
import { adminDb } from '@/lib/firebase/admin';
import { readOwnerFromBody, requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { updateSyncState } from '@/lib/server/sync/syncStore';
import { canBind, sourceKindOf } from '@/lib/utils/syncPlan';
import type { AssetType } from '@/types/assets';

/**
 * POST /api/sync/bindings  { userId, sourceKey, assetId | null }
 *
 * Binds an external source to an asset of the owner (`assetId`), or unbinds it (`null`). The asset
 * must be the owner's and of the right kind — a balance on a cash account, a holding on a ledger
 * instrument — and may take ONE source: binding it elsewhere moves it. Nothing is written to the
 * asset here; the next run (cron or «Sincronizza ora») does that.
 */
export async function POST(request: NextRequest) {
  try {
    const { ownerId, body } = await readOwnerFromBody<{ userId?: unknown; sourceKey?: unknown; assetId?: unknown }>(request);
    const { decoded } = await requireSyncOwner(request, ownerId);
    assertNotDemo(decoded, ownerId);

    const sourceKey = typeof body.sourceKey === 'string' ? body.sourceKey.trim() : '';
    if (!/^(eb|t212|etoro):/.test(sourceKey) || sourceKey.length > 200) {
      return NextResponse.json({ error: 'Fonte non valida.' }, { status: 400 });
    }
    const kind = sourceKindOf(sourceKey);

    if (body.assetId === null) {
      await updateSyncState(ownerId as string, (current) => ({ bindings: current.bindings.filter((b) => b.sourceKey !== sourceKey) }));
      return NextResponse.json({ ok: true });
    }

    const assetId = typeof body.assetId === 'string' ? body.assetId : '';
    if (!assetId) return NextResponse.json({ error: 'Asset non indicato.' }, { status: 400 });

    const snap = await adminDb.collection('assets').doc(assetId).get();
    const asset = snap.exists ? snap.data() : undefined;
    if (!asset || asset.userId !== ownerId) {
      return NextResponse.json({ error: 'Asset non trovato.' }, { status: 404 });
    }
    if (!canBind(kind, asset.type as AssetType)) {
      return NextResponse.json(
        { error: kind === 'cash' ? 'Un saldo si abbina solo a un conto di liquidità.' : 'Una posizione si abbina solo a uno strumento (azione, ETF, obbligazione, cripto, materia prima).' },
        { status: 422 }
      );
    }

    await updateSyncState(ownerId as string, (current) => ({
      bindings: [
        // One source per asset, one asset per source.
        ...current.bindings.filter((b) => b.sourceKey !== sourceKey && b.assetId !== assetId),
        { sourceKey, assetId, kind, createdAt: new Date() },
      ],
    }));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return syncErrorResponse(error, 'POST /api/sync/bindings');
  }
}
