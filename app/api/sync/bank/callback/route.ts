import { NextRequest, NextResponse } from 'next/server';
import { collegamentiPageUrl, createSession, deleteSession } from '@/lib/server/sync/enableBanking';
import { consumePendingAuth, updateSyncState } from '@/lib/server/sync/syncStore';
import { syncOwnerUid } from '@/lib/server/sync/syncAuth';
import { bankAccountKey, isPendingAuthExpired, maskIban } from '@/lib/utils/syncPlan';
import type { BankSession } from '@/types/sync';

/**
 * GET /api/sync/bank/callback?code=…&state=…   (or ?error=…&state=…)
 *
 * The bank's redirect after the owner authorised (or refused). No Firebase token arrives here: the
 * owner is the one who stored this `state`, read and DELETED in one transaction (single use, 30
 * minutes). The code becomes a session; its accounts are stored with the IBAN masked. A renewal at
 * a bank already linked REPLACES the older session there (Italian banks often allow one consent per
 * provider anyway); each binding follows its account to the new uid (same uid, or same masked IBAN
 * and currency), and an account the new consent no longer covers loses its binding.
 *
 * Always answers with a redirect to «Collegamenti», the outcome in `?esito=`.
 */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const state = params.get('state');
  const pending = state ? await consumePendingAuth(state).catch(() => null) : null;

  if (!pending || isPendingAuthExpired(pending.createdAt) || pending.ownerId !== syncOwnerUid()) {
    return NextResponse.redirect(collegamentiPageUrl({ esito: 'errore', motivo: 'Richiesta scaduta o non riconosciuta: riprova da Collegamenti.' }));
  }

  const bankError = params.get('error');
  const code = params.get('code');
  if (bankError || !code) {
    const description = params.get('error_description') ?? bankError ?? 'autorizzazione non completata';
    return NextResponse.redirect(collegamentiPageUrl({ esito: 'errore', motivo: `La banca ha risposto: ${description}.` }));
  }

  try {
    const session = await createSession(code);
    const stored: BankSession = {
      sessionId: session.session_id,
      aspspName: session.aspsp?.name ?? pending.aspspName,
      aspspCountry: session.aspsp?.country ?? pending.aspspCountry,
      validUntil: session.access?.valid_until ?? '',
      accounts: (session.accounts ?? []).map((a) => ({
        uid: a.uid,
        name: a.name?.trim() || a.product?.trim() || a.details?.trim() || 'Conto',
        currency: (a.currency ?? 'EUR').toUpperCase(),
        ibanMasked: maskIban(a.account_id?.iban),
        product: a.product,
      })),
      createdAt: new Date(),
    };

    let replaced: string[] = [];
    await updateSyncState(pending.ownerId, (current) => {
      const sameBank = current.bankSessions.filter((s) => s.aspspName === stored.aspspName && s.aspspCountry === stored.aspspCountry);
      replaced = sameBank.map((s) => s.sessionId);
      // A renewal may hand out new account uids: a binding follows its account when the masked IBAN
      // and the currency match; the binding of an account the new consent no longer covers goes.
      const keyMoves = new Map<string, string | null>();
      for (const old of sameBank.flatMap((s) => s.accounts)) {
        const twin = stored.accounts.find((a) => a.uid === old.uid) ?? stored.accounts.find((a) => !!old.ibanMasked && a.ibanMasked === old.ibanMasked && a.currency === old.currency);
        keyMoves.set(bankAccountKey(old.uid), twin ? bankAccountKey(twin.uid) : null);
      }
      const bindings = current.bindings.flatMap((b) => {
        if (!keyMoves.has(b.sourceKey)) return [b];
        const next = keyMoves.get(b.sourceKey);
        return next ? [{ ...b, sourceKey: next }] : [];
      });
      return { bankSessions: [...current.bankSessions.filter((s) => !replaced.includes(s.sessionId)), stored], bindings };
    });
    // The old consent at the same bank is closed at Enable Banking too; a failure there is harmless.
    await Promise.all(replaced.map((id) => deleteSession(id).catch(() => undefined)));

    return NextResponse.redirect(collegamentiPageUrl({ esito: 'ok', banca: stored.aspspName, conti: String(stored.accounts.length) }));
  } catch (error) {
    console.error('[GET /api/sync/bank/callback]', error);
    const reason = error instanceof Error ? error.message : 'errore sconosciuto';
    return NextResponse.redirect(collegamentiPageUrl({ esito: 'errore', motivo: reason }));
  }
}
