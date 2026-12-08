import 'server-only';
import { adminDb } from '@/lib/firebase/admin';
import { getUserAssetsAdmin } from '@/lib/server/assetAdminRepository';
import { createAssetTransaction, TradeUseCaseError } from '@/lib/server/assetTransactionUseCase';
import { LedgerValidationError } from '@/lib/utils/assetTransactionUtils';
import { invalidateDashboardOverviewSummaryServer } from '@/lib/services/dashboardOverviewInvalidation.server';
import { getBalances, EnableBankingError, isEnableBankingConfigured, listAspsps } from '@/lib/server/sync/enableBanking';
import { isEtoroConfigured, isTrading212Configured, readEtoro, readTrading212 } from '@/lib/server/sync/brokers';
import { readSyncState, updateSyncState } from '@/lib/server/sync/syncStore';
import {
  bankAccountKey,
  consentStatus,
  pickBalance,
  planCashUpdate,
  planPositionUpdate,
  planPriceUpdate,
  psuHeadersFor,
  t212Reconciliation,
  t212TotalCheck,
} from '@/lib/utils/syncPlan';
import type { Asset } from '@/types/assets';
import type { BankSession, ExternalItem, SyncProvider, SyncRunReport, SyncSourceResult } from '@/types/sync';

/**
 * One synchronisation pass for one owner: READ every source, then WRITE only the bound assets.
 *
 * Reads never write: an account or a position nobody bound is listed on the page as «da abbinare»
 * and nothing else happens. A source whose read failed writes nothing either — above all a broker
 * read that failed never takes a holding to zero; only a COMPLETE read that no longer lists a bound
 * position does (the position was sold out).
 *
 * Writes:
 *  - a cash account takes the balance as its quantity (price 1, the app's convention) — the next run
 *    corrects any cashflow row linked to the account meanwhile, so the bank stays the figure of record;
 *  - a ledger instrument takes an `adjustment` trade through the ledger's own use case
 *    (`createAssetTransaction`), so the replay, the PMC in euro and the overview stay consistent;
 *    an instrument the app does not price itself (`autoUpdatePrice: false`) also takes the broker's
 *    value per unit as its price.
 *
 * Nothing comes from outside the APIs (the owner's rule, 2026-12-08): no exchange rate, no price
 * feed. A cash account outside the euro is refused, not converted; a Trading 212 position arrives
 * already valued in the account currency by the broker, an eToro one in euro at eToro's EUR/USD.
 */

const PROVIDER_NAME: Record<SyncProvider, string> = {
  enablebanking: 'Enable Banking',
  trading212: 'Trading 212',
  etoro: 'eToro',
};

function providerOfKey(sourceKey: string): SyncProvider {
  if (sourceKey.startsWith('t212:')) return 'trading212';
  if (sourceKey.startsWith('etoro:')) return 'etoro';
  return 'enablebanking';
}

function formatAmount(value: number, currency: string): string {
  return `${value.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function formatQuantity(value: number): string {
  return value.toLocaleString('it-IT', { maximumFractionDigits: 8 });
}

function describeWriteError(error: unknown): string {
  if (error instanceof LedgerValidationError) return error.userMessage;
  if (error instanceof TradeUseCaseError) {
    return error.status === 409 ? 'Registro operazioni non ancora inizializzato: apri Patrimonio una volta, poi risincronizza.' : error.userMessage;
  }
  return error instanceof Error ? error.message : 'Errore sconosciuto';
}

export function syncProvidersConfigured(): Record<SyncProvider, boolean> {
  return {
    enablebanking: isEnableBankingConfigured(),
    trading212: isTrading212Configured(),
    etoro: isEtoroConfigured(),
  };
}

/**
 * Per bank, the PSU headers it requires (`GET /aspsps`, one call per country), or null when that
 * could not be read — then nothing is sent and the read counts as unattended, which is never wrong.
 */
async function requiredPsuHeadersBySession(sessions: BankSession[]): Promise<Map<string, string[] | null>> {
  const byKey = new Map<string, string[] | null>();
  for (const country of new Set(sessions.map((s) => s.aspspCountry))) {
    const banks = await listAspsps(country).catch(() => null);
    for (const session of sessions.filter((s) => s.aspspCountry === country)) {
      const bank = banks?.find((b) => b.name === session.aspspName);
      byKey.set(session.sessionId, bank ? bank.required_psu_headers ?? [] : null);
    }
  }
  return byKey;
}

export interface RunSyncOptions {
  /**
   * The owner's own request headers, as PSU headers («Sincronizza ora»): the banks then count the
   * read as made by the owner, outside PSD2's four unattended reads a day. Absent for the cron.
   */
  psu?: Record<string, string | undefined>;
}

export async function runSync(ownerId: string, trigger: 'cron' | 'manual', options: RunSyncOptions = {}): Promise<SyncRunReport> {
  const state = await readSyncState(ownerId);
  const results: SyncSourceResult[] = [];
  const items: ExternalItem[] = [];
  const readOk: Record<SyncProvider, boolean> = { enablebanking: false, trading212: false, etoro: false };
  const now = new Date();

  // ── 1. Banks ──────────────────────────────────────────────────────────────────────────────────
  if (isEnableBankingConfigured()) {
    readOk.enablebanking = true;
    const required = options.psu && state.bankSessions.length > 0 ? await requiredPsuHeadersBySession(state.bankSessions) : null;
    for (const session of state.bankSessions) {
      const status = consentStatus(session.validUntil, now);
      const requiredHere = required?.get(session.sessionId);
      const psuHeaders = options.psu && requiredHere !== undefined && requiredHere !== null ? psuHeadersFor(requiredHere, options.psu) : {};
      for (const account of session.accounts) {
        const sourceKey = bankAccountKey(account.uid);
        const label = `${session.aspspName} — ${account.name}${account.ibanMasked ? ` ${account.ibanMasked}` : ''}`;
        if (status === 'expired') {
          results.push({ sourceKey, label, status: 'expired', detail: 'Consenso scaduto: rinnova il collegamento con la banca.' });
          continue;
        }
        try {
          const picked = pickBalance((await getBalances(account.uid, psuHeaders)).balances);
          if (!picked) {
            results.push({ sourceKey, label, status: 'error', detail: 'La banca non ha restituito un saldo leggibile.' });
            continue;
          }
          items.push({ sourceKey, provider: 'enablebanking', kind: 'cash', label, currency: picked.currency, amount: picked.amount });
        } catch (error) {
          const revoked = error instanceof EnableBankingError && (error.status === 401 || error.status === 403);
          results.push({
            sourceKey,
            label,
            status: revoked ? 'expired' : 'error',
            detail: revoked ? 'La banca ha rifiutato l’accesso: il consenso è scaduto o revocato, rinnovalo.' : describeWriteError(error),
          });
        }
      }
    }
  }

  // ── 2. Brokers ────────────────────────────────────────────────────────────────────────────────
  if (isTrading212Configured()) {
    try {
      const read = await readTrading212();
      items.push(...read.items);
      readOk.trading212 = true;
      // The broker's own cross-check: its positions, summed, against its own total.
      const check = t212Reconciliation(read.investmentsValue, read.items);
      if (check) {
        results.push({
          sourceKey: 't212:riscontro',
          label: 'Trading 212 — riscontro',
          status: check.agrees ? 'info' : 'error',
          detail: check.agrees
            ? `Somma delle posizioni ${formatAmount(check.sum, read.accountCurrency)} = valore investito dichiarato dal broker.`
            : `Somma delle posizioni ${formatAmount(check.sum, read.accountCurrency)}, ma il broker dichiara ${formatAmount(check.reported, read.accountCurrency)}: controlla.`,
        });
      }
      // What the broker declares the whole account is worth, against cash + investments: the gap is
      // the card plus a price drift between the two figures — shown, never written (the owner keeps
      // the card by hand).
      const total = t212TotalCheck(read.totalValue, read.cash, read.investmentsValue);
      if (total) {
        results.push({
          sourceKey: 't212:totale',
          label: 'Trading 212 — totale dichiarato',
          status: 'info',
          detail:
            Math.abs(total.gap) < 0.01
              ? `Totale dichiarato ${formatAmount(total.declared, read.accountCurrency)} = liquidità + investimenti.`
              : `Totale dichiarato ${formatAmount(total.declared, read.accountCurrency)}; liquidità + investimenti ${formatAmount(total.ours, read.accountCurrency)}; differenza ${formatAmount(total.gap, read.accountCurrency)} (la carta, più lo scarto tra i prezzi delle due cifre): non scritta.`,
        });
      }
    } catch (error) {
      results.push({ sourceKey: 't212', label: 'Trading 212', status: 'error', detail: describeWriteError(error) });
    }
  }
  if (isEtoroConfigured()) {
    try {
      const { items: etoroItems, skippedLabels, eurUsd, costAtTodayRate } = await readEtoro();
      items.push(...etoroItems);
      readOk.etoro = true;
      results.push({
        sourceKey: 'etoro:cambio',
        label: 'eToro — cambio',
        status: 'info',
        detail:
          `Valori in euro al cambio EUR/USD di eToro, ${eurUsd.toLocaleString('it-IT', { minimumFractionDigits: 4, maximumFractionDigits: 4 })}; i costi al cambio del giorno d’apertura` +
          (costAtTodayRate > 0 ? ` (${costAtTodayRate} ${costAtTodayRate === 1 ? 'apertura' : 'aperture'} fuori dallo storico: al cambio di oggi).` : '.'),
      });
      for (const label of skippedLabels) {
        results.push({ sourceKey: `etoro:skipped:${label}`, label, status: 'skipped', detail: 'Posizione a leva o allo scoperto (CFD): non è un possesso, non viene scritta.' });
      }
    } catch (error) {
      results.push({ sourceKey: 'etoro', label: 'eToro', status: 'error', detail: describeWriteError(error) });
    }
  }

  // ── 3. Writes, bound sources only ─────────────────────────────────────────────────────────────
  const assets = await getUserAssetsAdmin(ownerId);
  const assetsById = new Map<string, Asset>(assets.map((a) => [a.id, a]));
  const itemsByKey = new Map(items.map((i) => [i.sourceKey, i]));
  const boundKeys = new Set<string>();
  let assetWritten = false;

  for (const binding of state.bindings) {
    boundKeys.add(binding.sourceKey);
    const provider = providerOfKey(binding.sourceKey);
    const item = itemsByKey.get(binding.sourceKey);
    const asset = assetsById.get(binding.assetId);
    const label = item?.label ?? asset?.name ?? binding.sourceKey;

    if (!asset) {
      results.push({ sourceKey: binding.sourceKey, label, status: 'error', detail: 'L’asset abbinato non esiste più: abbinane un altro.' });
      continue;
    }
    // A source that was not read (its error is already reported) writes nothing.
    if (!readOk[provider] || (binding.kind === 'cash' && !item)) {
      if (!results.some((r) => r.sourceKey === binding.sourceKey)) {
        results.push({ sourceKey: binding.sourceKey, label, status: 'error', detail: `${PROVIDER_NAME[provider]} non letto in questo passaggio: nessuna modifica.` });
      }
      continue;
    }

    try {
      if (binding.kind === 'cash') {
        const plan = planCashUpdate(asset, item!);
        if (plan.action === 'refuse') {
          results.push({ sourceKey: binding.sourceKey, label, status: 'error', detail: plan.reason });
        } else if (plan.action === 'unchanged') {
          results.push({ sourceKey: binding.sourceKey, label, status: 'unchanged', detail: `«${asset.name}»: ${formatAmount(asset.quantity, asset.currency)}, già allineato.` });
        } else {
          await adminDb.collection('assets').doc(asset.id).update({ quantity: plan.quantity, updatedAt: new Date() });
          assetWritten = true;
          results.push({
            sourceKey: binding.sourceKey,
            label,
            status: 'updated',
            detail: `«${asset.name}»: ${formatAmount(asset.quantity, asset.currency)} → ${formatAmount(plan.quantity, asset.currency)}.`,
          });
        }
        continue;
      }

      const plan = planPositionUpdate(asset, item);
      if (plan.action === 'refuse') {
        results.push({ sourceKey: binding.sourceKey, label, status: 'error', detail: plan.reason });
        continue;
      }
      const notes: string[] = [];
      if (plan.action === 'adjust') {
        await createAssetTransaction(ownerId, {
          assetId: asset.id,
          type: 'adjustment',
          date: new Date(),
          quantity: plan.quantity,
          pricePerUnit: plan.pricePerUnit,
          note: `Sincronizzazione ${PROVIDER_NAME[provider]}`,
        });
        notes.push(
          item
            ? `${formatQuantity(asset.quantity)} → ${formatQuantity(plan.quantity)} quote (rettifica nel Registro)`
            : `non più tra le posizioni di ${PROVIDER_NAME[provider]}, portato a zero (rettifica nel Registro)`
        );
      }
      // The broker's value per unit as the price of an instrument the app does not price itself.
      const price = planPriceUpdate(asset, item);
      if (price.action === 'write') {
        await adminDb.collection('assets').doc(asset.id).update({ currentPrice: price.currentPrice, lastPriceUpdate: new Date(), updatedAt: new Date() });
        notes.push(`prezzo ${formatAmount(asset.currentPrice ?? 0, asset.currency)} → ${formatAmount(price.currentPrice, asset.currency)}`);
      }
      if (notes.length > 0) assetWritten = true;
      results.push({
        sourceKey: binding.sourceKey,
        label,
        status: notes.length > 0 ? 'updated' : 'unchanged',
        detail: notes.length > 0 ? `«${asset.name}»: ${notes.join('; ')}.` : `«${asset.name}»: ${formatQuantity(asset.quantity)} quote, già allineato.`,
      });
    } catch (error) {
      results.push({ sourceKey: binding.sourceKey, label, status: 'error', detail: describeWriteError(error) });
    }
  }

  for (const item of items) {
    if (!boundKeys.has(item.sourceKey)) {
      results.push({ sourceKey: item.sourceKey, label: item.label, status: 'unbound', detail: 'Letto ma non abbinato a nessun asset: abbinalo in Collegamenti.' });
    }
  }

  if (assetWritten) {
    await invalidateDashboardOverviewSummaryServer(ownerId, 'sync_accounts').catch((error) => console.error('[sync] overview invalidation failed', error));
  }

  const report: SyncRunReport = { at: now, trigger, results };

  // Keep what a failed provider showed last time: the page still lists its sources to bind.
  await updateSyncState(ownerId, (current) => {
    const kept = current.externalItems.filter((i) => !readOk[i.provider]);
    return { externalItems: [...kept, ...items], lastRun: report };
  });

  return report;
}
