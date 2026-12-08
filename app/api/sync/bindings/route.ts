import { NextRequest, NextResponse } from 'next/server';
import { assertNotDemo } from '@/lib/server/apiAuth';
import { adminDb } from '@/lib/firebase/admin';
import { readOwnerFromBody, requireSyncOwner, syncErrorResponse } from '@/lib/server/sync/syncAuth';
import { updateSyncState } from '@/lib/server/sync/syncStore';
import { canBind, sourceKindOf } from '@/lib/utils/syncPlan';
import type { AssetType } from '@/types/assets';
import type { SyncBinding } from '@/types/sync';

/** At most this many bindings in one request («Crea e abbina tutti» on a large portfolio). */
const MAX_BULK = 300;

function validSourceKey(value: unknown): string | null {
  const key = typeof value === 'string' ? value.trim() : '';
  return /^(eb|t212|etoro):/.test(key) && key.length <= 200 ? key : null;
}

/**
 * POST /api/sync/bindings
 *   { userId, sourceKey, assetId | null }                    one binding, or an unbinding (`null`)
 *   { userId, bindings: [{ sourceKey, assetId }, …] }         several at once («Crea e abbina tutti»)
 *
 * Binds external sources to assets of the owner. Each asset must be the owner's and of the right
 * kind — a balance on a cash account, a holding on a ledger instrument — and takes ONE source:
 * binding it elsewhere moves it. All or nothing: one invalid pair refuses the whole request. Nothing
 * is written to the assets here; the next run (cron or «Sincronizza ora») does that.
 */
export async function POST(request: NextRequest) {
  try {
    const { ownerId, body } = await readOwnerFromBody<{ userId?: unknown; sourceKey?: unknown; assetId?: unknown; bindings?: unknown }>(request);
    const { decoded } = await requireSyncOwner(request, ownerId);
    assertNotDemo(decoded, ownerId);

    // One unbinding.
    if (body.bindings === undefined && body.assetId === null) {
      const sourceKey = validSourceKey(body.sourceKey);
      if (!sourceKey) return NextResponse.json({ error: 'Fonte non valida.' }, { status: 400 });
      await updateSyncState(ownerId as string, (current) => ({ bindings: current.bindings.filter((b) => b.sourceKey !== sourceKey) }));
      return NextResponse.json({ ok: true });
    }

    const raw = body.bindings === undefined ? [{ sourceKey: body.sourceKey, assetId: body.assetId }] : body.bindings;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BULK) {
      return NextResponse.json({ error: 'Elenco di abbinamenti non valido.' }, { status: 400 });
    }

    const pairs: Array<{ sourceKey: string; assetId: string }> = [];
    for (const entry of raw as Array<{ sourceKey?: unknown; assetId?: unknown }>) {
      const sourceKey = validSourceKey(entry?.sourceKey);
      const assetId = typeof entry?.assetId === 'string' ? entry.assetId : '';
      if (!sourceKey || !assetId) return NextResponse.json({ error: 'Fonte o asset non validi.' }, { status: 400 });
      pairs.push({ sourceKey, assetId });
    }
    if (new Set(pairs.map((p) => p.sourceKey)).size !== pairs.length || new Set(pairs.map((p) => p.assetId)).size !== pairs.length) {
      return NextResponse.json({ error: 'Una fonte o un asset compare due volte.' }, { status: 400 });
    }

    const snaps = await adminDb.getAll(...pairs.map((p) => adminDb.collection('assets').doc(p.assetId)));
    const now = new Date();
    const next: SyncBinding[] = [];
    for (const [index, pair] of pairs.entries()) {
      const asset = snaps[index].exists ? snaps[index].data() : undefined;
      if (!asset || asset.userId !== ownerId) {
        return NextResponse.json({ error: 'Asset non trovato.' }, { status: 404 });
      }
      const kind = sourceKindOf(pair.sourceKey);
      if (!canBind(kind, asset.type as AssetType)) {
        return NextResponse.json(
          { error: kind === 'cash' ? 'Un saldo si abbina solo a un conto di liquidità.' : 'Una posizione si abbina solo a uno strumento (azione, ETF, obbligazione, cripto, materia prima).' },
          { status: 422 }
        );
      }
      next.push({ sourceKey: pair.sourceKey, assetId: pair.assetId, kind, createdAt: now });
    }

    const keys = new Set(next.map((b) => b.sourceKey));
    const assetIds = new Set(next.map((b) => b.assetId));
    await updateSyncState(ownerId as string, (current) => ({
      // One source per asset, one asset per source.
      bindings: [...current.bindings.filter((b) => !keys.has(b.sourceKey) && !assetIds.has(b.assetId)), ...next],
    }));
    return NextResponse.json({ ok: true, bound: next.length });
  } catch (error) {
    return syncErrorResponse(error, 'POST /api/sync/bindings');
  }
}
