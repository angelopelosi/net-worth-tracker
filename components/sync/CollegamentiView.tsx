'use client';

/**
 * «Collegamenti» — the bank and broker synchronisation (2026-12-08).
 *
 * Four tiles, each one question:
 *  - «Sincronizzazione»: when did the last pass run, and what did it write? «Sincronizza ora».
 *  - «Banche»: which consents are open, until when? «Collega una banca», «Rinnova», «Scollega».
 *  - «Abbinamenti»: which source writes which asset? A balance on a cash account, a holding on an
 *    instrument; an unbound cash source can create its account in one tap.
 *  - «Broker»: which providers have keys on this server.
 *
 * Everything goes through `/api/sync/*` (Admin SDK): the client never reads `syncConnections`.
 * A bank's consent opens on the bank's own site: «Collega» sends the browser there, the bank sends
 * it back to `/api/sync/bank/callback`, which lands here with `?esito=`.
 */

import { useEffect, useMemo, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Link2, Link2Off, RefreshCw, Plus, Landmark } from 'lucide-react';
import { useActiveAccount } from '@/contexts/ActiveAccountContext';
import { useDemoMode } from '@/lib/hooks/useDemoMode';
import { useAssets } from '@/lib/hooks/useAssets';
import { createAsset } from '@/lib/services/assetService';
import { authenticatedFetch } from '@/lib/utils/authFetch';
import { queryKeys } from '@/lib/query/queryKeys';
import {
  bankAccountKey,
  brokerInstrumentFormData,
  canBind,
  consentStatus,
  instrumentNameOf,
  instrumentTypeFor,
  sourceKindOf,
} from '@/lib/utils/syncPlan';
import { Tile } from '@/components/ui/tile';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchableCombobox } from '@/components/ui/searchable-combobox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { Asset, AssetFormData } from '@/types/assets';
import { TradeRepublicImport } from '@/components/sync/TradeRepublicImport';
import type { ExternalItem, SyncProvider, SyncResultStatus, SyncRunReport, SyncStateResponse, SyncSourceKind } from '@/types/sync';

const NO_ASSET = '__none__';

const COUNTRIES = [
  { code: 'IT', label: 'Italia' },
  { code: 'DE', label: 'Germania' },
  { code: 'ES', label: 'Spagna' },
  { code: 'FR', label: 'Francia' },
  { code: 'NL', label: 'Paesi Bassi' },
  { code: 'IE', label: 'Irlanda' },
  { code: 'LT', label: 'Lituania' },
  { code: 'BE', label: 'Belgio' },
];

const STATUS_LABEL: Record<SyncResultStatus, string> = {
  updated: 'aggiornato',
  unchanged: 'già allineato',
  info: 'controllo',
  unbound: 'da abbinare',
  skipped: 'escluso',
  error: 'errore',
  expired: 'consenso scaduto',
};

const PROVIDER_LABEL: Record<SyncProvider, string> = {
  enablebanking: 'Enable Banking (banche)',
  trading212: 'Trading 212',
  etoro: 'eToro',
};

const PROVIDER_ENV: Record<SyncProvider, string> = {
  enablebanking: 'ENABLE_BANKING_APP_ID, ENABLE_BANKING_PRIVATE_KEY',
  trading212: 'TRADING212_API_KEY, TRADING212_API_SECRET',
  etoro: 'ETORO_API_KEY, ETORO_USER_KEY',
};

interface BankOption {
  name: string;
  country: string;
  beta: boolean;
  maxConsentDays?: number;
}

/** A source the page can bind: a bank account, a broker's cash, a broker position. */
interface SourceRow {
  sourceKey: string;
  kind: SyncSourceKind;
  label: string;
  /** What the last read saw, in words; absent before the first run. */
  reading?: string;
  currency?: string;
  amount?: number;
  isin?: string;
  provider?: SyncProvider;
  /** Broker positions: the broker's instrument id and value per unit, for «Crea e abbina tutti». */
  brokerTicker?: string;
  brokerType?: string;
  currentPrice?: number;
}

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((body as { error?: string }).error ?? `Errore ${response.status}`);
  return body as T;
}

function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('it-IT', { style: 'currency', currency: currency || 'EUR' }).format(amount);
  } catch {
    return `${amount.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
  }
}

function formatDateTime(value: string | Date | undefined): string {
  if (!value) return '—';
  const date = typeof value === 'string' ? new Date(value) : value;
  return date.toLocaleString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Rome' });
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Rome' }) : '—';
}

function describeItem(item: ExternalItem): string {
  if (item.kind === 'cash') return formatMoney(item.amount, item.currency);
  const parts = [`${item.amount.toLocaleString('it-IT', { maximumFractionDigits: 8 })} quote`];
  if (item.currency && item.averagePrice !== undefined) parts.push(`costo medio ${formatMoney(item.averagePrice, item.currency)}`);
  if (item.currency && item.currentPrice !== undefined) parts.push(`valore ${formatMoney(item.amount * item.currentPrice, item.currency)}`);
  if (item.instrumentCurrency && item.currency && item.instrumentCurrency !== item.currency) parts.push(`quotato in ${item.instrumentCurrency}`);
  return parts.join(' · ');
}

interface BulkCreateResult {
  created: number;
  failed: string[];
  typedByName: boolean;
}

/**
 * «Crea e abbina tutti»: one instrument per unbound broker position, from the broker's data alone —
 * name, ISIN, its own ticker, the type the read carries (eToro) or Trading 212's catalogue (by name
 * when the key may not read it), the value per unit as a manual price — then ONE bulk binding. Module scope, not in a component: a loop
 * with try/catch the React Compiler would refuse inside one. A position whose creation fails is named
 * and left unbound; the others go on.
 */
async function createAndBindAll(ownerId: string, rows: SourceRow[]): Promise<BulkCreateResult> {
  const tickers = rows.filter((r) => r.provider === 'trading212').map((r) => r.brokerTicker).filter((t): t is string => !!t);
  let types: Record<string, string> = {};
  let available = tickers.length === 0;
  if (tickers.length > 0) {
    try {
      const query = new URLSearchParams({ userId: ownerId, tickers: tickers.join(',') });
      const answer = await readJson<{ available: boolean; types: Record<string, string> }>(await authenticatedFetch(`/api/sync/trading212/instruments?${query}`));
      types = answer.types;
      available = answer.available;
    } catch {
      available = false;
    }
  }

  const pairs: Array<{ sourceKey: string; assetId: string }> = [];
  const failed: string[] = [];
  for (const row of rows) {
    const name = instrumentNameOf(row.label, row.brokerTicker);
    const type = instrumentTypeFor(row.brokerType ?? (row.brokerTicker ? types[row.brokerTicker] : undefined), name);
    try {
      const formData = brokerInstrumentFormData(
        { label: row.label, currency: row.currency ?? 'EUR', currentPrice: row.currentPrice, isin: row.isin, brokerTicker: row.brokerTicker },
        type
      ) as AssetFormData;
      pairs.push({ sourceKey: row.sourceKey, assetId: await createAsset(ownerId, formData) });
    } catch (error) {
      failed.push(`${name}: ${error instanceof Error ? error.message : 'creazione non riuscita'}`);
    }
  }
  if (pairs.length > 0) {
    await readJson<{ ok: true }>(await authenticatedFetch('/api/sync/bindings', { method: 'POST', body: JSON.stringify({ userId: ownerId, bindings: pairs }) }));
  }
  return { created: pairs.length, failed, typedByName: !available };
}

export function CollegamentiView() {
  const { ownerId } = useActiveAccount();
  const isDemo = useDemoMode();
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const router = useRouter();
  const assetsQuery = useAssets(ownerId);

  const stateQuery = useQuery({
    queryKey: ['sync-state', ownerId ?? ''],
    enabled: !!ownerId,
    queryFn: async () => readJson<SyncStateResponse>(await authenticatedFetch(`/api/sync/state?userId=${encodeURIComponent(ownerId ?? '')}`)),
  });

  // The bank's redirect lands here with its outcome: said once, then removed from the address.
  useEffect(() => {
    const esito = searchParams.get('esito');
    if (!esito) return;
    if (esito === 'ok') {
      toast.success(`${searchParams.get('banca') ?? 'Banca'} collegata: ${searchParams.get('conti') ?? '0'} conti. Abbinali qui sotto, poi «Sincronizza ora».`);
    } else {
      toast.error(searchParams.get('motivo') ?? 'Collegamento non riuscito.');
    }
    router.replace('/dashboard/collegamenti');
  }, [searchParams, router]);

  const invalidateAll = () => {
    if (!ownerId) return;
    void queryClient.invalidateQueries({ queryKey: ['sync-state', ownerId] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.assets.all(ownerId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.assetTransactions.all(ownerId) });
  };

  const runMutation = useMutation({
    mutationFn: async () => readJson<SyncRunReport>(await authenticatedFetch('/api/sync/run', { method: 'POST', body: JSON.stringify({ userId: ownerId }) })),
    onSuccess: (report) => {
      const written = report.results.filter((r) => r.status === 'updated').length;
      const failed = report.results.filter((r) => r.status === 'error' || r.status === 'expired').length;
      toast.success(`Sincronizzazione fatta: ${written} aggiornati${failed ? `, ${failed} da controllare` : ''}.`);
      invalidateAll();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const bindMutation = useMutation({
    mutationFn: async (input: { sourceKey: string; assetId: string | null }) =>
      readJson<{ ok: true }>(await authenticatedFetch('/api/sync/bindings', { method: 'POST', body: JSON.stringify({ userId: ownerId, ...input }) })),
    onSuccess: () => invalidateAll(),
    onError: (error: Error) => toast.error(error.message),
  });

  const bulkMutation = useMutation({
    mutationFn: (rows: SourceRow[]) => createAndBindAll(ownerId ?? '', rows),
    onSuccess: ({ created, failed, typedByName }) => {
      if (created > 0) {
        toast.success(
          `${created === 1 ? 'Creato e abbinato 1 strumento' : `Creati e abbinati ${created} strumenti`}. Ora «Sincronizza ora» scrive quote, costo medio e prezzo dal broker.`
        );
      }
      if (typedByName) toast.info('Il tipo (azione o ETF) è stato dedotto dal nome: la chiave non può leggere il catalogo. Puoi correggerlo in Patrimonio.');
      if (failed.length > 0) toast.error(`Non creati: ${failed.join(' · ')}`);
      invalidateAll();
    },
    onError: (error: Error) => {
      toast.error(error.message);
      invalidateAll();
    },
  });

  const data = stateQuery.data;
  const assets = useMemo(() => assetsQuery.data ?? [], [assetsQuery.data]);

  if (isDemo) {
    return <EmptyState message="I collegamenti a banche e broker non sono disponibili nell’account demo." />;
  }
  if (stateQuery.isLoading) {
    return <p className="text-[13px] text-muted-foreground">Leggo i collegamenti…</p>;
  }
  if (stateQuery.isError || !data) {
    return (
      <Tile eyebrow="Collegamenti">
        <p className="text-[13px] leading-[1.45] text-destructive">{(stateQuery.error as Error | null)?.message ?? 'Lettura non riuscita.'}</p>
        <p className="mt-2 text-[13px] leading-[1.45] text-muted-foreground">
          Se il messaggio parla di SYNC_OWNER_UID, la sincronizzazione non è ancora configurata sul server: vedi la guida di installazione.
        </p>
      </Tile>
    );
  }

  const { state, providers } = data;

  // Every source the page can bind, bank accounts first (known from the consent even before a read).
  const itemByKey = new Map(state.externalItems.map((i) => [i.sourceKey, i]));
  const rows: SourceRow[] = [];
  for (const session of state.bankSessions) {
    for (const account of session.accounts) {
      const key = bankAccountKey(account.uid);
      const item = itemByKey.get(key);
      rows.push({
        sourceKey: key,
        kind: 'cash',
        label: `${session.aspspName} — ${account.name}${account.ibanMasked ? ` ${account.ibanMasked}` : ''}`,
        reading: item ? describeItem(item) : undefined,
        currency: item?.currency ?? account.currency,
        amount: item?.amount,
      });
    }
  }
  for (const item of state.externalItems) {
    if (item.provider === 'enablebanking') continue;
    rows.push({
      sourceKey: item.sourceKey,
      kind: item.kind,
      label: item.label,
      reading: describeItem(item),
      currency: item.currency,
      amount: item.amount,
      isin: item.isin,
      provider: item.provider,
      brokerTicker: item.brokerTicker,
      brokerType: item.brokerType,
      currentPrice: item.currentPrice,
    });
  }
  const cashRows = rows.filter((r) => r.kind === 'cash');
  const positionRows = rows.filter((r) => r.kind === 'position');
  const boundAsset = new Map(state.bindings.map((b) => [b.sourceKey, b.assetId]));
  // «Crea e abbina tutti»: the unbound broker positions valued in euro whose ISIN no instrument holds
  // yet (one that does is offered as «Abbina …» on its row, never duplicated).
  const heldIsins = new Set(assets.map((a) => a.isin?.toUpperCase()).filter(Boolean));
  const creatable = positionRows.filter(
    (r) =>
      (r.provider === 'trading212' || r.provider === 'etoro') &&
      r.currency === 'EUR' &&
      !boundAsset.has(r.sourceKey) &&
      !(r.isin && heldIsins.has(r.isin.toUpperCase()))
  );

  return (
    <div className="flex flex-col gap-4">
      <RunTile report={state.lastRun} running={runMutation.isPending} onRun={() => runMutation.mutate()} anyProvider={Object.values(providers).some(Boolean)} />

      <BanksTile
        ownerId={ownerId ?? ''}
        configured={providers.enablebanking}
        sessions={state.bankSessions}
        onChanged={invalidateAll}
      />

      <Tile eyebrow="Abbinamenti" aside={`${state.bindings.length} attivi`}>
        <p className="mb-3 text-[13px] leading-[1.45] text-muted-foreground">
          Ogni fonte scrive un solo asset: un saldo su un conto di liquidità, una posizione su uno strumento. Finché una fonte non è abbinata, la
          sincronizzazione la legge e basta.
        </p>
        <SourceGroup
          title="Liquidità"
          rows={cashRows}
          assets={assets}
          boundAsset={boundAsset}
          busy={bindMutation.isPending}
          onBind={(sourceKey, assetId) => bindMutation.mutate({ sourceKey, assetId })}
          ownerId={ownerId ?? ''}
          emptyMessage="Nessun conto letto: collega una banca o configura un broker, poi «Sincronizza ora»."
        />
        <SourceGroup
          title="Posizioni"
          rows={positionRows}
          assets={assets}
          boundAsset={boundAsset}
          busy={bindMutation.isPending}
          onBind={(sourceKey, assetId) => bindMutation.mutate({ sourceKey, assetId })}
          ownerId={ownerId ?? ''}
          emptyMessage="Nessuna posizione letta dai broker. Gli strumenti degli altri broker (Trade Republic, XTB, NAGA…) si inseriscono a mano in Patrimonio."
          bulk={
            creatable.length > 0
              ? {
                  count: creatable.length,
                  running: bulkMutation.isPending,
                  onRun: () => bulkMutation.mutate(creatable),
                }
              : undefined
          }
        />
      </Tile>

      <Tile eyebrow="Broker e fonti">
        <ul className="flex flex-col gap-2">
          {(Object.keys(PROVIDER_LABEL) as SyncProvider[]).map((provider) => (
            <li key={provider} className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
              <span>{PROVIDER_LABEL[provider]}</span>
              {providers[provider] ? (
                <Badge variant="secondary">configurato</Badge>
              ) : (
                <span className="text-muted-foreground">non configurato · variabili {PROVIDER_ENV[provider]}</span>
              )}
            </li>
          ))}
        </ul>
        <p className="mt-3 text-[12px] leading-[1.45] text-muted-foreground">
          Le chiavi stanno solo nelle variabili del server (Vercel), mai qui. Crea le chiavi dei broker in sola lettura.
        </p>
      </Tile>

      {ownerId && <TradeRepublicImport ownerId={ownerId} assets={assets} />}
    </div>
  );
}

// ─── «Sincronizzazione» ─────────────────────────────────────────────────────────────────────────

function RunTile({ report, running, onRun, anyProvider }: { report?: SyncRunReport; running: boolean; onRun: () => void; anyProvider: boolean }) {
  const counts = (report?.results ?? []).reduce<Partial<Record<SyncResultStatus, number>>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
  // The checks first (the brokers' own totals, eToro's rate): they answer «are the figures right?».
  const attention = (report?.results ?? [])
    .filter((r) => r.status === 'info' || r.status === 'error' || r.status === 'expired' || r.status === 'updated' || r.status === 'skipped')
    .sort((a, b) => Number(b.status === 'info') - Number(a.status === 'info'));
  return (
    <Tile eyebrow="Sincronizzazione" aside={report ? `${report.trigger === 'cron' ? 'automatica' : 'manuale'} · ${formatDateTime(report.at)}` : undefined}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-[13px] leading-[1.45]">
          {report
            ? (Object.keys(counts) as SyncResultStatus[]).map((status) => `${counts[status]} ${STATUS_LABEL[status]}`).join(' · ') || 'Nessuna fonte letta.'
            : 'Mai eseguita. Gira da sola ogni giorno nel tardo pomeriggio, prima dello snapshot serale.'}
        </p>
        <Button size="sm" onClick={onRun} disabled={running || !anyProvider}>
          <RefreshCw className={running ? 'animate-spin' : undefined} aria-hidden="true" />
          {running ? 'Sincronizzo…' : 'Sincronizza ora'}
        </Button>
      </div>
      {attention.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1.5 border-t pt-3">
          {attention.map((r) => (
            <li key={r.sourceKey} className="text-[13px] leading-[1.45]">
              <span className={r.status === 'error' || r.status === 'expired' ? 'text-destructive' : undefined}>{STATUS_LABEL[r.status]}</span>
              {' · '}
              <span className="font-medium">{r.label}</span>
              {r.detail && <span className="text-muted-foreground"> — {r.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </Tile>
  );
}

// ─── «Banche» ───────────────────────────────────────────────────────────────────────────────────

function BanksTile({
  ownerId,
  configured,
  sessions,
  onChanged,
}: {
  ownerId: string;
  configured: boolean;
  sessions: SyncStateResponse['state']['bankSessions'];
  onChanged: () => void;
}) {
  const [country, setCountry] = useState('IT');
  const [bankName, setBankName] = useState('');
  const [confirming, setConfirming] = useState<string | null>(null);

  const banksQuery = useQuery({
    queryKey: ['sync-banks', ownerId, country],
    enabled: configured && !!ownerId,
    staleTime: 24 * 60 * 60 * 1000,
    queryFn: async () => readJson<{ banks: BankOption[] }>(await authenticatedFetch(`/api/sync/banks?userId=${encodeURIComponent(ownerId)}&country=${country}`)),
  });

  const startMutation = useMutation({
    mutationFn: async (input: { aspspName: string; aspspCountry: string }) =>
      readJson<{ url: string }>(await authenticatedFetch('/api/sync/bank/start', { method: 'POST', body: JSON.stringify({ userId: ownerId, ...input }) })),
    // The consent happens on the bank's site; the callback brings the browser back here.
    onSuccess: ({ url }) => window.location.assign(url),
    onError: (error: Error) => toast.error(error.message),
  });

  const removeMutation = useMutation({
    mutationFn: async (sessionId: string) =>
      readJson<{ ok: true }>(await authenticatedFetch('/api/sync/bank/session', { method: 'DELETE', body: JSON.stringify({ userId: ownerId, sessionId }) })),
    onSuccess: () => {
      toast.success('Banca scollegata. I conti tengono l’ultimo saldo letto.');
      setConfirming(null);
      onChanged();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const options = (banksQuery.data?.banks ?? []).map((b) => ({ value: b.name, label: b.beta ? `${b.name} (beta)` : b.name }));

  return (
    <Tile eyebrow="Banche" aside={sessions.length ? `${sessions.length} collegate` : undefined}>
      {!configured ? (
        <EmptyState message="Enable Banking non è configurato su questo server: aggiungi ENABLE_BANKING_APP_ID ed ENABLE_BANKING_PRIVATE_KEY nelle variabili di Vercel." />
      ) : (
        <>
          {sessions.length === 0 ? (
            <p className="text-[13px] leading-[1.45] text-muted-foreground">Nessuna banca collegata.</p>
          ) : (
            <ul className="flex flex-col divide-y">
              {sessions.map((s) => {
                const status = consentStatus(s.validUntil);
                return (
                  <li key={s.sessionId} className="flex flex-col gap-2 py-3 first:pt-0">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex items-center gap-2 text-[14px] font-medium">
                        <Landmark className="size-4 text-muted-foreground" aria-hidden="true" />
                        {s.aspspName}
                      </span>
                      <Badge variant={status === 'valid' ? 'secondary' : status === 'expiring' ? 'outline' : 'destructive'}>
                        {status === 'expired' ? 'consenso scaduto' : `valido fino al ${formatDate(s.validUntil)}`}
                      </Badge>
                    </div>
                    <ul className="flex flex-col gap-0.5 text-[13px] text-muted-foreground">
                      {s.accounts.map((a) => (
                        <li key={a.uid}>
                          {a.name} {a.ibanMasked ?? ''} · {a.currency}
                        </li>
                      ))}
                    </ul>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant={status === 'valid' ? 'outline' : 'default'} disabled={startMutation.isPending} onClick={() => startMutation.mutate({ aspspName: s.aspspName, aspspCountry: s.aspspCountry })}>
                        <RefreshCw aria-hidden="true" />
                        Rinnova consenso
                      </Button>
                      {confirming === s.sessionId ? (
                        <>
                          <Button size="sm" variant="destructive" disabled={removeMutation.isPending} onClick={() => removeMutation.mutate(s.sessionId)}>
                            Conferma: scollega
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>
                            Annulla
                          </Button>
                        </>
                      ) : (
                        <Button size="sm" variant="ghost" onClick={() => setConfirming(s.sessionId)}>
                          <Link2Off aria-hidden="true" />
                          Scollega
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="mt-4 flex flex-col gap-2 border-t pt-4">
            <span className="text-[13px] font-medium">Collega una banca</span>
            <div className="flex flex-col gap-2 desktop:flex-row">
              <Select value={country} onValueChange={(value) => { setCountry(value); setBankName(''); }}>
                <SelectTrigger className="desktop:w-44" aria-label="Paese della banca">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {COUNTRIES.map((c) => (
                    <SelectItem key={c.code} value={c.code}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <SearchableCombobox
                className="desktop:flex-1"
                label="Banca"
                options={options}
                value={bankName}
                onValueChange={setBankName}
                placeholder={banksQuery.isLoading ? 'Carico le banche…' : 'Scegli la banca'}
                searchPlaceholder="Cerca per nome"
                emptyMessage={banksQuery.isError ? (banksQuery.error as Error).message : 'Nessuna banca con questo nome'}
                disabled={banksQuery.isLoading}
              />
              <Button disabled={!bankName || startMutation.isPending} onClick={() => startMutation.mutate({ aspspName: bankName, aspspCountry: country })}>
                <Link2 aria-hidden="true" />
                {startMutation.isPending ? 'Apro la banca…' : 'Collega'}
              </Button>
            </div>
            <p className="text-[12px] leading-[1.45] text-muted-foreground">
              Si apre il sito della tua banca per l’autorizzazione; poi torni qui. In modalità personale Enable Banking legge solo i conti che hai
              collegato anche nel suo pannello di controllo. Il consenso dura al massimo 180 giorni (spesso 90): qui vedi quando scade.
            </p>
          </div>
        </>
      )}
    </Tile>
  );
}

// ─── «Abbinamenti» ──────────────────────────────────────────────────────────────────────────────

/** A new cash account for a source, shaped as Registra shapes one (lib/utils/assetProposal.ts). */
function cashAccountFormData(row: SourceRow): AssetFormData {
  return {
    ticker: '',
    name: row.label,
    type: 'cash',
    assetClass: 'cash',
    currency: row.currency || 'EUR',
    quantity: row.amount || 0,
    currentPrice: 1,
    isLiquid: true,
    autoUpdatePrice: false,
    stampDutyExempt: false,
    isPrimaryResidence: false,
    allocationRole: 'tradable',
  };
}

function SourceGroup({
  title,
  rows,
  assets,
  boundAsset,
  busy,
  onBind,
  ownerId,
  emptyMessage,
  bulk,
}: {
  title: string;
  rows: SourceRow[];
  assets: Asset[];
  boundAsset: Map<string, string>;
  busy: boolean;
  onBind: (sourceKey: string, assetId: string | null) => void;
  ownerId: string;
  emptyMessage: string;
  /** «Crea e abbina tutti», with an inline confirmation: present when there is something to create. */
  bulk?: { count: number; running: boolean; onRun: () => void };
}) {
  const [creating, setCreating] = useState<string | null>(null);
  const [confirmingBulk, setConfirmingBulk] = useState(false);

  // A promise chain, not try/catch: the React Compiler skips a component whose try block holds a
  // value block (`??`, a ternary) or a `finally` (reactCompilerCoverage.test.ts).
  const createAccount = (row: SourceRow) => {
    setCreating(row.sourceKey);
    createAsset(ownerId, cashAccountFormData(row)).then(
      (assetId) => {
        setCreating(null);
        onBind(row.sourceKey, assetId);
        toast.success(`Conto «${row.label}» creato e abbinato. Imposta la sottocategoria in Patrimonio se serve (per il bollo dei conti correnti).`);
      },
      (error: unknown) => {
        setCreating(null);
        toast.error(error instanceof Error ? error.message : 'Creazione del conto non riuscita.');
      }
    );
  };

  return (
    <section className="mt-2 flex flex-col gap-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[12px] font-medium uppercase tracking-[0.1em] text-muted-foreground">{title}</h3>
        {bulk &&
          (confirmingBulk ? (
            <span className="flex flex-wrap items-center gap-2 text-[13px]">
              {bulk.count === 1 ? 'Creo 1 strumento in Patrimonio e lo abbino?' : `Creo ${bulk.count} strumenti in Patrimonio e li abbino?`}
              <Button
                size="sm"
                disabled={bulk.running}
                onClick={() => {
                  setConfirmingBulk(false);
                  bulk.onRun();
                }}
              >
                Conferma
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmingBulk(false)}>
                Annulla
              </Button>
            </span>
          ) : (
            <Button size="sm" variant="outline" disabled={bulk.running || busy} onClick={() => setConfirmingBulk(true)}>
              <Plus aria-hidden="true" />
              {bulk.running ? 'Creo gli strumenti…' : `Crea e abbina tutti (${bulk.count})`}
            </Button>
          ))}
      </div>
      {rows.length === 0 ? (
        <p className="py-2 text-[13px] leading-[1.45] text-muted-foreground">{emptyMessage}</p>
      ) : (
        <ul className="flex flex-col divide-y">
          {rows.map((row) => {
            const kind = sourceKindOf(row.sourceKey);
            const candidates = assets.filter((a) => canBind(kind, a.type));
            const current = boundAsset.get(row.sourceKey);
            const suggested = !current && row.isin ? candidates.find((a) => a.isin?.toUpperCase() === row.isin?.toUpperCase()) : undefined;
            return (
              <li key={row.sourceKey} className="flex flex-col gap-2 py-3 desktop:flex-row desktop:items-center desktop:justify-between">
                <div className="min-w-0">
                  <p className="truncate text-[14px] font-medium">{row.label}</p>
                  <p className="text-[12px] text-muted-foreground">
                    {row.reading ?? 'non ancora letto'}
                    {row.isin ? ` · ${row.isin}` : ''}
                    {suggested ? ` · suggerito: «${suggested.name}» (stesso ISIN)` : ''}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Select value={current ?? NO_ASSET} onValueChange={(value) => onBind(row.sourceKey, value === NO_ASSET ? null : value)} disabled={busy}>
                    <SelectTrigger className="w-64" aria-label={`Asset abbinato a ${row.label}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_ASSET}>Non abbinato</SelectItem>
                      {candidates.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.name}
                          {a.currency ? ` · ${a.currency}` : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {!current && suggested && (
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => onBind(row.sourceKey, suggested.id)}>
                      Abbina «{suggested.name}»
                    </Button>
                  )}
                  {!current && kind === 'cash' && (
                    <Button size="sm" variant="outline" disabled={busy || creating === row.sourceKey} onClick={() => createAccount(row)}>
                      <Plus aria-hidden="true" />
                      Crea conto
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
