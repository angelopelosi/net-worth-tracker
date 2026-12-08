import 'server-only';
import { adminDb } from '@/lib/firebase/admin';
import { getUserAssetsAdmin } from '@/lib/server/assetAdminRepository';
import { createAssetTransaction, TradeUseCaseError } from '@/lib/server/assetTransactionUseCase';
import { LedgerValidationError } from '@/lib/utils/assetTransactionUtils';
import { invalidateDashboardOverviewSummaryServer } from '@/lib/services/dashboardOverviewInvalidation.server';
import { getBalances, EnableBankingError, isEnableBankingConfigured } from '@/lib/server/sync/enableBanking';
import { isEtoroConfigured, isTrading212Configured, readEtoro, readTrading212 } from '@/lib/server/sync/brokers';
import { readSyncState, updateSyncState } from '@/lib/server/sync/syncStore';
import { resolveEcbRateToEur } from '@/lib/server/tradeFxService';
import { bankAccountKey, consentStatus, normalizeCurrencyCode, pickBalance, planCashUpdate, planPositionUpdate } from '@/lib/utils/syncPlan';
import type { Asset } from '@/types/assets';
import type { ExternalItem, SyncProvider, SyncRunReport, SyncSourceResult } from '@/types/sync';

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
 *    (`createAssetTransaction`), so the replay, the PMC in euro and the overview stay consistent.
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

/**
 * `currentPriceEur` (euro per ONE unit, price 1) and its stamp for a cash account outside the euro;
 * nothing for a euro account, nor when the rate cannot be read (the old one stays, a stale rate
 * beats a dollar counted as a euro).
 */
async function cashFxPatch(asset: Asset): Promise<Record<string, unknown>> {
  const currency = normalizeCurrencyCode(asset.currency ?? 'EUR');
  if (currency === 'EUR') return {};
  const fx = await resolveEcbRateToEur(asset.currency, new Date()).catch(() => null);
  if (!fx || !(fx.rate > 0)) return {};
  // The FX service answers per POUND for pence: a pence-denominated account is a hundredth of it.
  const rate = Math.round((currency === 'GBX' ? fx.rate / 100 : fx.rate) * 1e8) / 1e8;
  if (asset.currentPriceEur !== undefined && Math.abs(asset.currentPriceEur - rate) < 1e-6) return {};
  return { currentPriceEur: rate, lastPriceUpdate: new Date() };
}

export function syncProvidersConfigured(): Record<SyncProvider, boolean> {
  return {
    enablebanking: isEnableBankingConfigured(),
    trading212: isTrading212Configured(),
    etoro: isEtoroConfigured(),
  };
}

export async function runSync(ownerId: string, trigger: 'cron' | 'manual'): Promise<SyncRunReport> {
  const state = await readSyncState(ownerId);
  const results: SyncSourceResult[] = [];
  const items: ExternalItem[] = [];
  const readOk: Record<SyncProvider, boolean> = { enablebanking: false, trading212: false, etoro: false };
  const now = new Date();

  // ── 1. Banks ──────────────────────────────────────────────────────────────────────────────────
  if (isEnableBankingConfigured()) {
    readOk.enablebanking = true;
    for (const session of state.bankSessions) {
      const status = consentStatus(session.validUntil, now);
      for (const account of session.accounts) {
        const sourceKey = bankAccountKey(account.uid);
        const label = `${session.aspspName} — ${account.name}${account.ibanMasked ? ` ${account.ibanMasked}` : ''}`;
        if (status === 'expired') {
          results.push({ sourceKey, label, status: 'expired', detail: 'Consenso scaduto: rinnova il collegamento con la banca.' });
          continue;
        }
        try {
          const picked = pickBalance((await getBalances(account.uid)).balances);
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
      items.push(...(await readTrading212()));
      readOk.trading212 = true;
    } catch (error) {
      results.push({ sourceKey: 't212', label: 'Trading 212', status: 'error', detail: describeWriteError(error) });
    }
  }
  if (isEtoroConfigured()) {
    try {
      const { items: etoroItems, skippedLabels } = await readEtoro();
      items.push(...etoroItems);
      readOk.etoro = true;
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
  let cashWritten = false;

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
        // A cash account outside the euro (eToro's credit is in USD) is valued through
        // `currentPriceEur` (costBasisEur.ts → unitPriceEur), which the price updater never writes on
        // a cash asset: the sync refreshes it with the day's rate, or the dollars would count as euro.
        const fx = plan.action !== 'refuse' ? await cashFxPatch(asset) : {};
        if (plan.action === 'refuse') {
          results.push({ sourceKey: binding.sourceKey, label, status: 'error', detail: plan.reason });
        } else if (plan.action === 'unchanged') {
          if (Object.keys(fx).length > 0) {
            await adminDb.collection('assets').doc(asset.id).update({ ...fx, updatedAt: new Date() });
            cashWritten = true;
          }
          results.push({ sourceKey: binding.sourceKey, label, status: 'unchanged', detail: `«${asset.name}»: ${formatAmount(asset.quantity, asset.currency)}, già allineato.` });
        } else {
          await adminDb.collection('assets').doc(asset.id).update({ quantity: plan.quantity, ...fx, updatedAt: new Date() });
          cashWritten = true;
          results.push({
            sourceKey: binding.sourceKey,
            label,
            status: 'updated',
            detail: `«${asset.name}»: ${formatAmount(asset.quantity, asset.currency)} → ${formatAmount(plan.quantity, asset.currency)}.`,
          });
        }
        continue;
      }

      // A position: eToro does not name the quote currency, the bound instrument's is the one.
      const positionItem = item && item.provider === 'etoro' ? { ...item, currency: asset.currency } : item;
      const plan = planPositionUpdate(asset, positionItem);
      if (plan.action === 'refuse') {
        results.push({ sourceKey: binding.sourceKey, label, status: 'error', detail: plan.reason });
      } else if (plan.action === 'unchanged') {
        results.push({ sourceKey: binding.sourceKey, label, status: 'unchanged', detail: `«${asset.name}»: ${formatQuantity(asset.quantity)} quote, già allineato.` });
      } else {
        await createAssetTransaction(ownerId, {
          assetId: asset.id,
          type: 'adjustment',
          date: new Date(),
          quantity: plan.quantity,
          pricePerUnit: plan.pricePerUnit,
          note: `Sincronizzazione ${PROVIDER_NAME[provider]}`,
        });
        results.push({
          sourceKey: binding.sourceKey,
          label,
          status: 'updated',
          detail: item
            ? `«${asset.name}»: ${formatQuantity(asset.quantity)} → ${formatQuantity(plan.quantity)} quote (rettifica nel Registro).`
            : `«${asset.name}»: non più tra le posizioni di ${PROVIDER_NAME[provider]}, portato a zero (rettifica nel Registro).`,
        });
      }
    } catch (error) {
      results.push({ sourceKey: binding.sourceKey, label, status: 'error', detail: describeWriteError(error) });
    }
  }

  for (const item of items) {
    if (!boundKeys.has(item.sourceKey)) {
      results.push({ sourceKey: item.sourceKey, label: item.label, status: 'unbound', detail: 'Letto ma non abbinato a nessun asset: abbinalo in Collegamenti.' });
    }
  }

  if (cashWritten) {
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
