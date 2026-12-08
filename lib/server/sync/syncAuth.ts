import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { assertCanAccessAccount, getApiAuthErrorResponse, requireFirebaseAuth } from '@/lib/server/apiAuth';

/**
 * The gate of every `/api/sync/*` route (not the cron, which has its secret).
 *
 * The broker keys are the DEPLOYMENT's secrets, so they belong to one account: `SYNC_OWNER_UID`.
 * Another account on the same deployment — a co-owner's own, a registration left open — must never
 * read or write through them, so every route refuses any owner but that one. A co-owner of THAT
 * account passes `assertCanAccessAccount` like on every other page.
 *
 * The demo refusal stays in each mutating handler, as everywhere in `app/api`
 * (`__tests__/demoGuard.test.ts` reads it there): `assertNotDemo(decoded, ownerId)` after this gate.
 */
export class SyncGateError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function syncOwnerUid(): string | null {
  return process.env.SYNC_OWNER_UID?.trim() || null;
}

export async function requireSyncOwner(request: NextRequest, ownerId: string | null): Promise<{ ownerId: string; decoded: DecodedIdToken }> {
  const decoded = await requireFirebaseAuth(request);
  await assertCanAccessAccount(decoded, ownerId);

  const configured = syncOwnerUid();
  if (!configured) {
    throw new SyncGateError(503, 'Collegamenti non configurati: manca SYNC_OWNER_UID nelle variabili del server.');
  }
  if (ownerId !== configured) {
    throw new SyncGateError(403, 'I collegamenti sono attivi solo per l’account configurato su questo server.');
  }
  return { ownerId, decoded };
}

/** Auth, gate, and anything else, each with its status; an unexpected error is logged, not leaked. */
export function syncErrorResponse(error: unknown, operation: string): NextResponse {
  const auth = getApiAuthErrorResponse(error);
  if (auth) return auth;
  if (error instanceof SyncGateError) return NextResponse.json({ error: error.message }, { status: error.status });
  console.error(`[${operation}]`, error);
  const message = error instanceof Error && error.message.startsWith('Enable Banking') ? error.message : 'Errore durante la sincronizzazione.';
  return NextResponse.json({ error: message }, { status: 500 });
}

/** The `userId` of a JSON body, or null — empty or broken JSON must reach the auth checks, not throw before them. */
export async function readOwnerFromBody<T extends Record<string, unknown>>(request: NextRequest): Promise<{ ownerId: string | null; body: T }> {
  const body = (await request.json().catch(() => ({}))) as T;
  const ownerId = typeof body.userId === 'string' ? body.userId : null;
  return { ownerId, body };
}
