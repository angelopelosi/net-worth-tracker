import 'server-only';
import type { DocumentData } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { toDate } from '@/lib/utils/dateHelpers';
import { removeUndefinedDeep } from '@/lib/utils/firestoreData';
import { isPendingAuthExpired } from '@/lib/utils/syncPlan';
import {
  SYNC_AUTH_STATES_COLLECTION,
  SYNC_CONNECTIONS_COLLECTION,
  type PendingBankAuth,
  type SyncRunReport,
  type SyncState,
} from '@/types/sync';

/**
 * `syncConnections/{ownerId}` and `syncAuthStates/{state}` — Admin SDK only (the rules' final
 * deny-all covers both). The Timestamp → Date conversion happens here, at the boundary.
 */

function emptyState(ownerId: string): SyncState {
  return { userId: ownerId, bankSessions: [], bindings: [], externalItems: [], updatedAt: new Date(0) };
}

function mapRun(raw: DocumentData | undefined): SyncRunReport | undefined {
  if (!raw) return undefined;
  return { at: toDate(raw.at), trigger: raw.trigger, results: Array.isArray(raw.results) ? raw.results : [] };
}

export async function readSyncState(ownerId: string): Promise<SyncState> {
  const snap = await adminDb.collection(SYNC_CONNECTIONS_COLLECTION).doc(ownerId).get();
  return snap.exists ? mapStateDoc(ownerId, snap.data() ?? {}) : emptyState(ownerId);
}

function mapStateDoc(ownerId: string, data: DocumentData): SyncState {
  return {
    userId: ownerId,
    bankSessions: (data.bankSessions ?? []).map((s: DocumentData) => ({ ...s, createdAt: toDate(s.createdAt) })),
    bindings: (data.bindings ?? []).map((b: DocumentData) => ({ ...b, createdAt: toDate(b.createdAt) })),
    externalItems: data.externalItems ?? [],
    lastRun: mapRun(data.lastRun),
    updatedAt: toDate(data.updatedAt),
  } as SyncState;
}

/** Merge-writes the given fields; arrays are replaced whole (the caller read and rebuilt them). */
export async function writeSyncState(ownerId: string, patch: Partial<Omit<SyncState, 'userId' | 'updatedAt'>>): Promise<void> {
  await adminDb
    .collection(SYNC_CONNECTIONS_COLLECTION)
    .doc(ownerId)
    .set(removeUndefinedDeep({ ...patch, userId: ownerId, updatedAt: new Date() }) as DocumentData, { merge: true });
}

/**
 * Applies `mutate` to the stored state inside a transaction, so two tabs binding at once, or a
 * binding saved while the cron runs, cannot overwrite each other's arrays.
 */
export async function updateSyncState(ownerId: string, mutate: (state: SyncState) => Partial<Omit<SyncState, 'userId' | 'updatedAt'>>): Promise<SyncState> {
  const ref = adminDb.collection(SYNC_CONNECTIONS_COLLECTION).doc(ownerId);
  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const current = snap.exists ? mapStateDoc(ownerId, snap.data() ?? {}) : emptyState(ownerId);
    const patch = mutate(current);
    tx.set(ref, removeUndefinedDeep({ ...patch, userId: ownerId, updatedAt: new Date() }) as DocumentData, { merge: true });
    return { ...current, ...patch, updatedAt: new Date() };
  });
}

// ─── Pending bank authorisations ────────────────────────────────────────────────────────────────

/**
 * Stores a new pending authorisation and, on the way, deletes the owner's abandoned ones (a consent
 * started and never completed leaves its `state` behind). One equality, no composite index.
 */
export async function savePendingAuth(state: string, pending: PendingBankAuth): Promise<void> {
  const collection = adminDb.collection(SYNC_AUTH_STATES_COLLECTION);
  try {
    const stale = await collection.where('ownerId', '==', pending.ownerId).get();
    await Promise.all(stale.docs.filter((d) => isPendingAuthExpired(toDate(d.data().createdAt))).map((d) => d.ref.delete()));
  } catch (error) {
    console.warn('[sync] pending-auth cleanup skipped', error);
  }
  await collection.doc(state).set(pending);
}

/** Reads AND deletes: a `state` is good for one callback only. */
export async function consumePendingAuth(state: string): Promise<PendingBankAuth | null> {
  const ref = adminDb.collection(SYNC_AUTH_STATES_COLLECTION).doc(state);
  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    tx.delete(ref);
    const data = snap.data() ?? {};
    return { ownerId: data.ownerId, aspspName: data.aspspName, aspspCountry: data.aspspCountry, createdAt: toDate(data.createdAt) };
  });
}
