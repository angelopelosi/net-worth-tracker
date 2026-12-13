'use client';

import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { FileUp } from 'lucide-react';
import { Tile } from '@/components/ui/tile';
import { borsaItalianaListingUrl } from '@/lib/utils/borsaItalianaListing';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { queryKeys } from '@/lib/query/queryKeys';
import { deleteExpensesByImportBatch } from '@/lib/services/expenseImportService';
import {
  prepareTrImport,
  runTrImport,
  trImportTotal,
  trRepriceCount,
  needsPriceSource,
  type TrImportProgress,
  type TrImportResult,
  type TrPreview,
} from '@/lib/services/tradeRepublicImportService';
import type { Asset } from '@/types/assets';

const euro = new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' });
const quantity = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 8 });

function formatDay(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** The file's text, read in the browser: the export never leaves it but as the rows it becomes. */
async function readAndPrepare(input: { ownerId: string; file: File; assets: Asset[] }): Promise<TrPreview> {
  return prepareTrImport(input.ownerId, await input.file.text(), input.assets);
}

/** The Cashflow rows by category, largest first, for the preview. */
function cashflowByCategory(preview: TrPreview): Array<{ label: string; count: number; total: number; income: boolean }> {
  const byKey = new Map<string, { label: string; count: number; total: number; income: boolean }>();
  for (const row of preview.expensePlan.validRows) {
    const income = row.type === 'income';
    const key = `${row.type}|${row.categoryName}`;
    const entry = byKey.get(key) ?? { label: row.categoryName, count: 0, total: 0, income };
    entry.count += 1;
    entry.total += row.amount;
    byKey.set(key, entry);
  }
  return [...byKey.values()].sort((a, b) => b.total - a.total);
}

/**
 * «Trade Republic — importa l'export» (2026-12-13). Trade Republic has no API for securities: the
 * owner exports «Esportazione transazioni» from its app and loads it here. A preview shows what
 * becomes what — the held instruments with the source of their euro price (a Yahoo ticker, editable,
 * or Borsa Italiana's page for what Yahoo quotes only in another currency), the Cashflow rows by
 * category, what is left out and why — and one confirmed click writes it. A later export adds only
 * the rows no note names yet (doc/guide/collegamenti.md § Trade Republic).
 */
export function TradeRepublicImport({ ownerId, assets }: { ownerId: string; assets: Asset[] }) {
  const queryClient = useQueryClient();
  const [preview, setPreview] = useState<TrPreview | null>(null);
  const [tickers, setTickers] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState<TrImportProgress | null>(null);
  const [result, setResult] = useState<TrImportResult | null>(null);

  const prepare = useMutation({
    mutationFn: readAndPrepare,
    onSuccess: (next) => {
      setPreview(next);
      setResult(null);
      setTickers(Object.fromEntries(Object.entries(next.tickers).map(([isin, t]) => [isin, t ?? ''])));
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const run = useMutation({
    mutationFn: (current: TrPreview) =>
      runTrImport(
        ownerId,
        current,
        Object.fromEntries(Object.entries(tickers).map(([isin, t]) => [isin, t.trim() || null])),
        setProgress
      ),
    onSuccess: (done) => {
      setResult(done);
      setPreview(null);
      setProgress(null);
      if (done.failures.length > 0) toast.error(`Import completato con ${done.failures.length} problemi: li trovi sotto.`);
      else toast.success('Import da Trade Republic completato.');
      void queryClient.invalidateQueries({ queryKey: queryKeys.assets.all(ownerId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.assetTransactions.all(ownerId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.expenses.all(ownerId) });
    },
    onError: (error: Error) => {
      setProgress(null);
      toast.error(error.message);
    },
  });

  const undo = useMutation({
    mutationFn: (batch: string) => deleteExpensesByImportBatch(ownerId, batch),
    onSuccess: (deleted) => {
      toast.success(`Tolte ${deleted} righe dal Cashflow.`);
      setResult((prev) => (prev ? { ...prev, cashflowRows: 0, importBatchId: undefined } : prev));
      void queryClient.invalidateQueries({ queryKey: queryKeys.expenses.all(ownerId) });
    },
    onError: () => toast.error('Non sono riuscito a togliere le righe del Cashflow.'),
  });

  const busy = prepare.isPending || run.isPending || undo.isPending;
  const newOps = preview ? preview.investments.instruments.reduce((s, i) => s + (preview.targets[i.isin].status === 'conflict' ? 0 : i.newOps.length), 0) : 0;
  const cashRows = preview?.expensePlan.validRows.length ?? 0;
  const reprice = preview ? trRepriceCount(preview) : 0;
  const nothingNew =
    preview !== null && newOps === 0 && cashRows === 0 && reprice === 0 && !preview.investments.instruments.some((i) => preview.targets[i.isin].status === 'new');

  return (
    <Tile eyebrow="Trade Republic — importa l'export">
      <p className="text-[13px] leading-[1.5] text-muted-foreground">
        Trade Republic non ha un&apos;API per i titoli. Nell&apos;app Trade Republic apri{' '}
        <strong className="font-medium text-foreground">Profilo → Estratti conto → Esportazione transazioni</strong>, scegli tutte le
        transazioni e carica qui il file CSV. Vedrai un&apos;anteprima prima di scrivere qualcosa; a ogni nuovo export entrano solo le
        operazioni nuove.
      </p>

      <label className="mt-3 inline-flex items-center gap-2 text-[13px]">
        <span className="sr-only">File CSV di Trade Republic</span>
        <Input
          type="file"
          accept=".csv,text/csv"
          disabled={busy}
          aria-label="File CSV di Trade Republic"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) prepare.mutate({ ownerId, file, assets });
          }}
        />
        {prepare.isPending && <span className="text-muted-foreground">Leggo il file…</span>}
      </label>

      {preview && (
        <div className="mt-4 flex flex-col gap-4">
          <p className="text-[13px] leading-[1.5]">
            Dal {formatDay(preview.dateFrom)} al {formatDay(preview.dateTo)}: {preview.investments.instruments.length} titoli in portafoglio,{' '}
            {newOps} operazioni nuove da registrare; {cashRows} righe nuove per il Cashflow.
          </p>

          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <caption className="sr-only">Titoli che verranno importati</caption>
              <thead>
                <tr className="text-left text-[12px] text-muted-foreground">
                  <th className="py-1 pr-3 font-medium">Titolo</th>
                  <th className="py-1 pr-3 text-right font-medium">Quote</th>
                  <th className="py-1 pr-3 text-right font-medium">Investito</th>
                  <th className="py-1 pr-3 font-medium">Prezzo da</th>
                  <th className="py-1 font-medium">Stato</th>
                </tr>
              </thead>
              <tbody>
                {preview.investments.instruments.map((i) => {
                  const target = preview.targets[i.isin];
                  return (
                    <tr key={i.isin} className="border-t border-border/60 align-top">
                      <td className="py-1.5 pr-3">
                        <div>{i.name}</div>
                        <div className="text-[11px] text-muted-foreground">{i.isin}</div>
                      </td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{quantity.format(i.quantity)}</td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{euro.format(i.investedEur)}</td>
                      <td className="py-1.5 pr-3">
                        {i.zeroValue ? (
                          <span className="text-muted-foreground">nessuno: valore zero</span>
                        ) : needsPriceSource(target) && preview.borsaItaliana[i.isin] ? (
                          <div>
                            <div>Borsa Italiana</div>
                            <div className="text-[11px] text-muted-foreground">
                              oggi {euro.format(preview.borsaItaliana[i.isin].price)} ·{' '}
                              <a
                                className="underline underline-offset-2"
                                href={borsaItalianaListingUrl(i.isin, preview.borsaItaliana[i.isin].segment) ?? undefined}
                                target="_blank"
                                rel="noreferrer"
                                aria-label={`Pagina di ${i.name} su Borsa Italiana`}
                              >
                                pagina
                              </a>
                            </div>
                          </div>
                        ) : needsPriceSource(target) ? (
                          <Input
                            className="h-8 w-32"
                            value={tickers[i.isin] ?? ''}
                            placeholder="a mano"
                            aria-label={`Ticker Yahoo di ${i.name}`}
                            disabled={busy}
                            onChange={(event) => setTickers((prev) => ({ ...prev, [i.isin]: event.target.value }))}
                          />
                        ) : (
                          <span className="text-muted-foreground">com&apos;è</span>
                        )}
                      </td>
                      <td className="py-1.5">
                        {target.status === 'new' && <Badge variant="secondary">nuovo · {i.newOps.length} operazioni</Badge>}
                        {target.status === 'existing' &&
                          (i.newOps.length > 0 ? <Badge variant="secondary">+{i.newOps.length} operazioni</Badge> : <span className="text-muted-foreground">già importato</span>)}
                        {target.status === 'existing' && target.reprice && (
                          <div className="text-[11px] text-muted-foreground">collego il prezzo</div>
                        )}
                        {target.status === 'conflict' && (
                          <span className="text-muted-foreground">saltato: l&apos;ISIN è già di «{target.assetName}»</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="text-[12px] leading-[1.45] text-muted-foreground">
            «Prezzo da» è il ticker di Yahoo della quotazione in euro: il prezzo si aggiorna ogni sera. Vuoto: resta il prezzo dell&apos;ultima
            operazione, che aggiorni a mano. {preview.investments.closedCount} titoli venduti del tutto non vengono importati.
          </p>

          <div>
            <h3 className="text-[12px] font-medium uppercase tracking-[0.1em] text-muted-foreground">Cashflow</h3>
            {cashRows === 0 ? (
              <p className="mt-1 text-[13px] text-muted-foreground">Nessuna riga nuova.</p>
            ) : (
              <ul className="mt-1 flex flex-col gap-0.5 text-[13px]">
                {cashflowByCategory(preview).map((c) => (
                  <li key={`${c.income}-${c.label}`} className="flex justify-between gap-3">
                    <span>
                      {c.label} {c.income && <span className="text-muted-foreground">(entrata)</span>}
                      <span className="text-muted-foreground"> · {c.count}</span>
                    </span>
                    <span className="tabular-nums">{euro.format(c.total)}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[12px] leading-[1.45] text-muted-foreground">
              Le righe non toccano il saldo, che arriva dalla banca. Esclusi: {preview.cashflow.moneyMoved.count} ricariche verso broker o exchange (
              {euro.format(preview.cashflow.moneyMoved.totalEur)}, non sono spese), {preview.cashflow.dividendsSkipped} dividendi (li conta la pagina
              Dividendi), i bonifici tra conti.
              {preview.cashflow.alreadyImported > 0 && ` ${preview.cashflow.alreadyImported} righe erano già state importate.`}
              {preview.expensePlan.errors.length > 0 && ` ${preview.expensePlan.errors.length} righe scartate.`}
            </p>
          </div>

          {nothingNew ? (
            <p className="text-[13px]">Niente di nuovo da importare: questo export è già tutto nell&apos;app.</p>
          ) : confirming ? (
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              Registro {newOps} {newOps === 1 ? 'operazione' : 'operazioni'} e {cashRows} {cashRows === 1 ? 'riga' : 'righe'} di Cashflow
              {reprice > 0 && `, e collego il prezzo di ${reprice} ${reprice === 1 ? 'titolo già importato' : 'titoli già importati'}`}?
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  setConfirming(false);
                  run.mutate(preview);
                }}
              >
                Conferma
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                Annulla
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={() => setConfirming(true)}>
                <FileUp aria-hidden="true" />
                Importa
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPreview(null)}>
                Annulla
              </Button>
            </div>
          )}
        </div>
      )}

      {progress && (
        <p className="mt-3 text-[13px]" role="status" aria-live="polite">
          Importo… {progress.done}/{progress.total} · {progress.step}
        </p>
      )}

      {result && (
        <div className="mt-4 text-[13px] leading-[1.5]" role="status">
          <p>
            Creati {result.instrumentsCreated} strumenti, registrate {result.opsWritten} operazioni nel Registro e {result.cashflowRows} righe nel
            Cashflow.
            {result.instrumentsRepriced > 0 &&
              ` Collegato il prezzo di ${result.instrumentsRepriced} ${result.instrumentsRepriced === 1 ? 'titolo già importato' : 'titoli già importati'}: ora si aggiorna da solo.`}
          </p>
          {result.importBatchId && (
            <Button className="mt-2" size="sm" variant="outline" disabled={busy} onClick={() => undo.mutate(result.importBatchId!)}>
              Annulla le righe del Cashflow
            </Button>
          )}
          {result.failures.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              {result.failures.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {preview && trImportTotal(preview) > 200 && !run.isPending && (
        <p className="mt-2 text-[12px] text-muted-foreground">Sono molte operazioni: l&apos;import può richiedere qualche minuto. Tieni aperta la pagina.</p>
      )}
    </Tile>
  );
}
