/**
 * «Importa da Trade Republic» (Collegamenti, 2026-12-13): reads the owner's export in the browser,
 * plans with the pure layer (lib/utils/tradeRepublicImport.ts) and writes through the services the
 * rest of the app uses — createAsset, the ledger's own API (one row at a time, so the server's
 * replay checks each), the expense CSV import's commit. Nothing is sent anywhere but the owner's
 * own Firestore; the file itself is never stored.
 */
import { createAsset, setAssetPriceSource } from '@/lib/services/assetService';
import { createAssetTransaction, getAssetTransactions } from '@/lib/services/assetTransactionService';
import { getExpensesByDateRange } from '@/lib/services/expenseService';
import { getAllCategories } from '@/lib/services/expenseCategoryService';
import { commitImportPlan } from '@/lib/services/expenseImportService';
import { buildImportPlan } from '@/lib/utils/expenseImport';
import { authenticatedFetch } from '@/lib/utils/authFetch';
import {
  parseTradeRepublicCsv,
  planTrCashflow,
  planTrInvestments,
  trIdsInNotes,
  trInstrumentFormData,
  trNote,
  type TrCashflowPlan,
  type TrInstrumentPlan,
  type TrInvestmentPlan,
} from '@/lib/utils/tradeRepublicImport';
import type { Asset, AssetFormData } from '@/types/assets';
import type { BorsaItalianaSegment } from '@/lib/utils/borsaItalianaListing';
import type { ExpenseCategory } from '@/types/expenses';
import type { ImportPlan } from '@/types/expenseImport';

/** Where a held instrument goes: a new one, the one an earlier import created, or nowhere (an ISIN another broker holds). */
export type TrTarget =
  | { status: 'new' }
  /** `reprice`: an earlier import created it with no price source (its price stands still): this one links it. */
  | { status: 'existing'; assetId: string; reprice: boolean }
  | { status: 'conflict'; assetName: string };

export interface TrPreview {
  investments: TrInvestmentPlan;
  targets: Record<string, TrTarget>;
  tickers: Record<string, string | null>;
  /** The holdings priced by Borsa Italiana's page (2026-12-13), with the price read for the preview. */
  borsaItaliana: Record<string, { segment: BorsaItalianaSegment; price: number }>;
  cashflow: TrCashflowPlan;
  expensePlan: ImportPlan;
  categories: ExpenseCategory[];
  dateFrom: string;
  dateTo: string;
}

function dayAtNoon(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

/** A new instrument, or one an earlier import created with no price source. */
export function needsPriceSource(target: TrTarget): boolean {
  return target.status === 'new' || (target.status === 'existing' && target.reprice);
}

/** The instruments an earlier import left without a price source, which this one links. */
export function trRepriceCount(preview: TrPreview): number {
  return preview.investments.instruments.filter((i) => {
    const target = preview.targets[i.isin];
    return target.status === 'existing' && target.reprice;
  }).length;
}

/** Reads the file, what earlier imports wrote, and the euro tickers: everything the preview shows. */
export async function prepareTrImport(ownerId: string, text: string, assets: Asset[]): Promise<TrPreview> {
  const rows = parseTradeRepublicCsv(text);
  if (rows.length === 0) throw new Error('Il file non contiene operazioni.');
  const dateFrom = rows[0].date;
  const dateTo = rows[rows.length - 1].date;

  const ledger = await getAssetTransactions(ownerId);
  const investments = planTrInvestments(rows, trIdsInNotes(ledger.map((t) => t.note)));

  const targets: Record<string, TrTarget> = {};
  for (const instrument of investments.instruments) {
    const existing = assets.find((a) => a.isin?.toUpperCase() === instrument.isin.toUpperCase());
    if (!existing) {
      targets[instrument.isin] = { status: 'new' };
      continue;
    }
    const own = ledger.filter((t) => t.assetId === existing.id);
    const ours = own.length === 0 || own.some((t) => trIdsInNotes([t.note]).size > 0);
    const reprice = !instrument.zeroValue && existing.autoUpdatePrice === false && !existing.priceSource;
    targets[instrument.isin] = ours ? { status: 'existing', assetId: existing.id, reprice } : { status: 'conflict', assetName: existing.name };
  }

  const toPrice = investments.instruments.filter((i) => !i.zeroValue && needsPriceSource(targets[i.isin])).map((i) => i.isin);
  let tickers: Record<string, string | null> = {};
  let borsaItaliana: TrPreview['borsaItaliana'] = {};
  if (toPrice.length > 0) {
    const query = new URLSearchParams({ userId: ownerId, isins: toPrice.join(',') });
    const response = await authenticatedFetch(`/api/sync/trade-republic/tickers?${query}`);
    if (response.ok) {
      const body = (await response.json()) as { tickers: Record<string, string | null>; borsaItaliana?: TrPreview['borsaItaliana'] };
      tickers = body.tickers;
      borsaItaliana = body.borsaItaliana ?? {};
    }
  }

  const expenses = await getExpensesByDateRange(ownerId, dayAtNoon(dateFrom), new Date(dayAtNoon(dateTo).getTime() + 86_400_000));
  const cashflow = planTrCashflow(rows, trIdsInNotes(expenses.map((e) => e.notes)));
  const categories = await getAllCategories(ownerId);
  const expensePlan = buildImportPlan(cashflow.rows, categories);

  return { investments, targets, tickers, borsaItaliana, cashflow, expensePlan, categories, dateFrom, dateTo };
}

export interface TrImportProgress {
  done: number;
  total: number;
  step: string;
}

export interface TrImportResult {
  instrumentsCreated: number;
  /** Instruments of an earlier import given their price source now. */
  instrumentsRepriced: number;
  opsWritten: number;
  cashflowRows: number;
  importBatchId?: string;
  failures: string[];
}

function opsToWrite(preview: TrPreview): TrInstrumentPlan[] {
  return preview.investments.instruments.filter((i) => preview.targets[i.isin].status !== 'conflict' && (i.newOps.length > 0 || preview.targets[i.isin].status === 'new'));
}

export function trImportTotal(preview: TrPreview): number {
  return (
    opsToWrite(preview).reduce((sum, i) => sum + i.newOps.length + 1, 0) +
    trRepriceCount(preview) +
    (preview.expensePlan.validRows.length > 0 ? 1 : 0)
  );
}

/**
 * Writes the preview: first the price source of each instrument an earlier import left without
 * one (`setAssetPriceSource`); then each instrument (created when new), its new ledger rows in
 * order — a refused row stops that instrument, never the others, since a later row would replay on
 * a wrong history — then the Cashflow rows as one import batch; last, the prices asked at once.
 */
export async function runTrImport(
  ownerId: string,
  preview: TrPreview,
  tickers: Record<string, string | null>,
  onProgress: (progress: TrImportProgress) => void
): Promise<TrImportResult> {
  const total = trImportTotal(preview);
  const result: TrImportResult = { instrumentsCreated: 0, instrumentsRepriced: 0, opsWritten: 0, cashflowRows: 0, failures: [] };
  let done = 0;
  for (const instrument of preview.investments.instruments) {
    const target = preview.targets[instrument.isin];
    if (target.status !== 'existing' || !target.reprice) continue;
    onProgress({ done, total, step: instrument.name });
    const page = preview.borsaItaliana[instrument.isin];
    const ticker = tickers[instrument.isin]?.trim() || null;
    try {
      if (page) {
        await setAssetPriceSource(target.assetId, { kind: 'borsaItaliana', ticker: ticker ?? instrument.isin, segment: page.segment, price: page.price });
        result.instrumentsRepriced += 1;
      } else if (ticker) {
        await setAssetPriceSource(target.assetId, { kind: 'yahoo', ticker });
        result.instrumentsRepriced += 1;
      }
    } catch (error) {
      result.failures.push(`${instrument.name}: ${error instanceof Error ? error.message : 'fonte del prezzo non salvata'}`);
    }
    done += 1;
  }
  for (const instrument of opsToWrite(preview)) {
    const target = preview.targets[instrument.isin];
    let assetId = target.status === 'existing' ? target.assetId : '';
    onProgress({ done, total, step: instrument.name });
    if (!assetId) {
      try {
        assetId = await createAsset(
          ownerId,
          trInstrumentFormData(instrument, tickers[instrument.isin] ?? null, preview.borsaItaliana[instrument.isin] ?? null) as AssetFormData
        );
        result.instrumentsCreated += 1;
      } catch (error) {
        result.failures.push(`${instrument.name}: ${error instanceof Error ? error.message : 'creazione non riuscita'}`);
        done += instrument.newOps.length + 1;
        continue;
      }
    }
    done += 1;
    for (const op of instrument.newOps) {
      try {
        await createAssetTransaction(ownerId, {
          assetId,
          type: op.type,
          date: dayAtNoon(op.date),
          quantity: op.quantity,
          pricePerUnit: op.pricePerUnit,
          ...(op.fees && op.type !== 'adjustment' ? { fees: op.fees } : {}),
          ...(op.withheldTaxEur ? { withheldTaxEur: op.withheldTaxEur } : {}),
          note: trNote(op.label, op.trId),
        });
        result.opsWritten += 1;
        done += 1;
        onProgress({ done, total, step: instrument.name });
      } catch (error) {
        result.failures.push(`${instrument.name} (${op.date}): ${error instanceof Error ? error.message : 'operazione rifiutata'}`);
        done += instrument.newOps.length - instrument.newOps.indexOf(op);
        break;
      }
    }
  }
  if (preview.expensePlan.validRows.length > 0) {
    onProgress({ done, total, step: 'Cashflow' });
    const { importBatchId, created } = await commitImportPlan(ownerId, preview.expensePlan, preview.categories);
    result.importBatchId = importBatchId;
    result.cashflowRows = created;
    done += 1;
    onProgress({ done, total, step: 'Cashflow' });
  }
  // A price from Yahoo comes with the evening job; asked now, every instrument just linked has
  // today's at once. A failure here costs nothing but the wait.
  if (result.instrumentsCreated > 0 || result.instrumentsRepriced > 0) {
    await authenticatedFetch('/api/prices/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: ownerId }),
    }).catch(() => undefined);
  }
  return result;
}
