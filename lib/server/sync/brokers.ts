import 'server-only';
import { randomUUID } from 'crypto';
import type { ExternalItem } from '@/types/sync';
import {
  etoroCashInEur,
  etoroHoldingsInEur,
  etoroPositionKey,
  etoroTypeName,
  eurUsdMid,
  normalizeCurrencyCode,
  t212CashOf,
  t212PositionToItem,
  type EtoroCandle,
  type EtoroPosition,
  type EtoroRate,
  type T212PositionPayload,
} from '@/lib/utils/syncPlan';

/**
 * The two brokers with an official read API, read into `ExternalItem`s.
 *
 * Trading 212 — https://docs.trading212.com/api — key + secret as HTTP Basic, live base URL.
 *   `GET /equity/account/summary` (1 req / 5 s) and `GET /equity/positions` (1 req / 1 s); the
 *   catalogue `GET /equity/metadata/instruments` (1 req / 50 s) only to type new instruments.
 *   Every value is the broker's own, in the account currency: no price or rate from elsewhere.
 * eToro — https://api-portal.etoro.com — `x-api-key` + `x-user-key` + a fresh `x-request-id`.
 *   `GET /trading/info/portfolio` (credit in USD, one row per opening), `GET /market-data/search`
 *   for eToro's own EUR/USD instrument, `GET /market-data/instruments/rates` (its quote and the
 *   holdings'), the EUR/USD daily candles (the openings' rates) and
 *   `GET /market-data/instruments?instrumentIds=…` for names, symbols and types. Every euro figure
 *   is converted at eToro's own EUR/USD: no rate from elsewhere.
 *
 * The keys are the deployment's secrets, never a Firestore field: one deployment, one owner
 * (SYNC_OWNER_UID). Create them READ-ONLY at the broker.
 */

export class BrokerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrokerError';
  }
}

async function readJson<T>(response: Response, broker: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) {
    const snippet = text.slice(0, 200).replace(/\s+/g, ' ');
    throw new BrokerError(`${broker}: HTTP ${response.status}${snippet ? ` — ${snippet}` : ''}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new BrokerError(`${broker}: risposta non leggibile`);
  }
}

// ─── Trading 212 ────────────────────────────────────────────────────────────────────────────────

const T212_BASE = 'https://live.trading212.com/api/v0';

export function isTrading212Configured(): boolean {
  return !!process.env.TRADING212_API_KEY && !!process.env.TRADING212_API_SECRET;
}

function t212Headers(): HeadersInit {
  const token = Buffer.from(`${process.env.TRADING212_API_KEY}:${process.env.TRADING212_API_SECRET}`).toString('base64');
  return { Authorization: `Basic ${token}`, Accept: 'application/json' };
}

interface T212Summary {
  currency?: string;
  cash?: { availableToTrade?: number; inPies?: number; reservedForOrders?: number };
  investments?: { currentValue?: number; totalCost?: number };
  /** The broker's total for the account. */
  totalValue?: number;
}

export interface Trading212Read {
  items: ExternalItem[];
  accountCurrency: string;
  /** `investments.currentValue` of the summary: the broker's own total, for the cross-check. */
  investmentsValue?: number;
  /** The cash the read carries (free, in pies, reserved for orders). */
  cash: number;
  /** `totalValue` of the summary: what the broker declares the account is worth. */
  totalValue?: number;
}

/**
 * Cash first, then every open position, each valued in the account currency from the broker's own
 * `walletImpact` (t212PositionToItem). Throws when either read fails: a partial list must never
 * zero a holding.
 */
export async function readTrading212(): Promise<Trading212Read> {
  const summary = await readJson<T212Summary>(await fetch(`${T212_BASE}/equity/account/summary`, { headers: t212Headers(), cache: 'no-store' }), 'Trading 212');
  const positions = await readJson<T212PositionPayload[]>(await fetch(`${T212_BASE}/equity/positions`, { headers: t212Headers(), cache: 'no-store' }), 'Trading 212');
  if (!Array.isArray(positions)) throw new BrokerError('Trading 212: elenco posizioni non valido');

  const accountCurrency = normalizeCurrencyCode(summary.currency ?? 'EUR');
  const cash = t212CashOf(summary);
  const items: ExternalItem[] = [
    { sourceKey: 't212:cash', provider: 'trading212', kind: 'cash', label: 'Trading 212 — liquidità', currency: accountCurrency, amount: cash },
    ...positions.map((p) => t212PositionToItem(p, accountCurrency)),
  ];
  return { items, accountCurrency, investmentsValue: summary.investments?.currentValue, cash, totalValue: summary.totalValue };
}

interface T212TradableInstrument {
  ticker?: string;
  type?: string;
}

/**
 * The instrument type of the given Trading 212 tickers (`STOCK`, `ETF`…), from
 * `GET /equity/metadata/instruments` — the whole catalogue in one call (1 req / 50 s), read only when
 * the owner creates instruments. `available: false` when the key may not read the catalogue (the
 * «Metadata» permission unticked): the caller then types by name.
 */
export async function readTrading212InstrumentTypes(tickers: string[]): Promise<{ available: boolean; types: Record<string, string> }> {
  const response = await fetch(`${T212_BASE}/equity/metadata/instruments`, { headers: t212Headers(), cache: 'no-store' });
  if (response.status === 401 || response.status === 403) return { available: false, types: {} };
  const catalogue = await readJson<T212TradableInstrument[]>(response, 'Trading 212');
  const wanted = new Set(tickers);
  const types: Record<string, string> = {};
  for (const instrument of Array.isArray(catalogue) ? catalogue : []) {
    if (instrument.ticker && instrument.type && wanted.has(instrument.ticker)) types[instrument.ticker] = instrument.type;
  }
  return { available: true, types };
}

// ─── eToro ──────────────────────────────────────────────────────────────────────────────────────

const ETORO_BASE = 'https://public-api.etoro.com/api/v1';

export function isEtoroConfigured(): boolean {
  return !!process.env.ETORO_API_KEY && !!process.env.ETORO_USER_KEY;
}

function etoroHeaders(): HeadersInit {
  return {
    'x-api-key': process.env.ETORO_API_KEY ?? '',
    'x-user-key': process.env.ETORO_USER_KEY ?? '',
    'x-request-id': randomUUID(),
    Accept: 'application/json',
  };
}

interface EtoroPortfolio {
  clientPortfolio?: { credit?: number; positions?: Array<Partial<EtoroPosition> & { instrumentId?: number }> };
}

interface EtoroInstrument {
  instrumentID?: number;
  instrumentId?: number;
  instrumentDisplayName?: string;
  symbolFull?: string;
  instrumentTypeID?: number;
}

interface EtoroInstrumentMeta {
  name?: string;
  symbol?: string;
  type?: string;
}

/** The array a body carries: itself, or the first array among its values (eToro wraps its lists). */
function arrayIn(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object') return (Object.values(body as Record<string, unknown>).find(Array.isArray) as unknown[] | undefined) ?? [];
  return [];
}

async function etoroGet<T>(path: string): Promise<T> {
  return readJson<T>(await fetch(`${ETORO_BASE}${path}`, { headers: etoroHeaders(), cache: 'no-store' }), 'eToro');
}

/** Names, symbols and types. A courtesy: an instrument without them is still labelled by its id. */
async function etoroInstrumentMeta(ids: number[]): Promise<Map<number, EtoroInstrumentMeta>> {
  const meta = new Map<number, EtoroInstrumentMeta>();
  if (ids.length === 0) return meta;
  try {
    const body = await etoroGet<unknown>(`/market-data/instruments?${new URLSearchParams({ instrumentIds: ids.join(',') })}`);
    for (const raw of arrayIn(body) as EtoroInstrument[]) {
      const id = raw.instrumentID ?? raw.instrumentId;
      if (id === undefined) continue;
      meta.set(id, { name: raw.instrumentDisplayName?.trim() || undefined, symbol: raw.symbolFull?.trim() || undefined, type: etoroTypeName(raw.instrumentTypeID) });
    }
  } catch (error) {
    console.warn('[sync/etoro] instrument data unavailable', error);
  }
  return meta;
}

/** eToro's own EUR/USD instrument, found by its symbol (never assumed). */
async function etoroEurUsdId(): Promise<number> {
  const query = new URLSearchParams({ internalSymbolFull: 'EURUSD', fields: 'instrumentId,internalSymbolFull' });
  const body = await etoroGet<unknown>(`/market-data/search?${query}`);
  const found = (arrayIn(body) as Array<{ instrumentId?: number; internalSymbolFull?: string }>).find(
    (item) => item.internalSymbolFull?.toUpperCase() === 'EURUSD' && typeof item.instrumentId === 'number'
  );
  if (!found?.instrumentId) throw new BrokerError('eToro: cambio EUR/USD non trovato tra gli strumenti di eToro, nessuna conversione');
  return found.instrumentId;
}

async function etoroRates(ids: number[]): Promise<Map<number, EtoroRate>> {
  const rates = new Map<number, EtoroRate>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const body = await etoroGet<unknown>(`/market-data/instruments/rates?${new URLSearchParams({ instrumentIds: chunk.join(',') })}`);
    for (const raw of arrayIn(body) as Array<EtoroRate & { instrumentId?: number }>) {
      const id = raw.instrumentID ?? raw.instrumentId;
      if (typeof id === 'number') rates.set(id, { ...raw, instrumentID: id });
    }
  }
  return rates;
}

/** The EUR/USD daily closes, newest first (eToro's maximum, about four years). */
async function etoroDailyCloses(instrumentId: number): Promise<EtoroCandle[]> {
  const body = await etoroGet<{ candles?: Array<{ candles?: EtoroCandle[] }> }>(`/market-data/instruments/${instrumentId}/history/candles/desc/OneDay/1000`);
  return (body.candles ?? []).flatMap((group) => group.candles ?? []);
}

export interface EtoroRead {
  items: ExternalItem[];
  skippedLabels: string[];
  /** eToro's EUR/USD (dollars per euro) the read converted at. */
  eurUsd: number;
  /** Openings whose cost was converted at today's rate, not their own day's. */
  costAtTodayRate: number;
}

/**
 * eToro's credit and real holdings, in EURO at eToro's own EUR/USD: the credit and the values at
 * today's quote, each opening's cost at its own day's close. Without eToro's EUR/USD the read FAILS
 * (nothing written), never converted at a rate from elsewhere.
 */
export async function readEtoro(): Promise<EtoroRead> {
  const portfolio = await etoroGet<EtoroPortfolio>('/trading/info/portfolio');
  const client = portfolio.clientPortfolio;
  if (!client || !Array.isArray(client.positions)) throw new BrokerError('eToro: portafoglio non valido');
  const positions: EtoroPosition[] = client.positions.map((p) => ({
    instrumentID: Number(p.instrumentID ?? p.instrumentId),
    isBuy: p.isBuy !== false,
    leverage: Number(p.leverage ?? 1),
    units: Number(p.units ?? 0),
    openRate: Number(p.openRate ?? 0),
    openConversionRate: p.openConversionRate,
    openDateTime: p.openDateTime,
  }));

  const heldIds = [...new Set(positions.filter((p) => p.isBuy && p.leverage === 1).map((p) => p.instrumentID))];
  const eurUsdId = await etoroEurUsdId();
  const rates = await etoroRates([eurUsdId, ...heldIds]);
  const eurUsd = eurUsdMid(rates.get(eurUsdId));
  if (!eurUsd) throw new BrokerError('eToro: quotazione EUR/USD non disponibile, nessuna conversione');
  const history = heldIds.length > 0 ? await etoroDailyCloses(eurUsdId).catch(() => [] as EtoroCandle[]) : [];

  const { holdings, skipped, costAtTodayRate } = etoroHoldingsInEur(positions, rates, eurUsd, history);
  const meta = await etoroInstrumentMeta([...heldIds, ...skipped]);
  const labelOf = (id: number) => {
    const m = meta.get(id);
    return m?.name ? `${m.name}${m.symbol ? ` (${m.symbol})` : ''}` : m?.symbol ?? `Strumento eToro ${id}`;
  };

  const items: ExternalItem[] = [
    {
      sourceKey: 'etoro:cash',
      provider: 'etoro',
      kind: 'cash',
      label: 'eToro — liquidità disponibile',
      currency: 'EUR',
      amount: etoroCashInEur(client.credit ?? 0, eurUsd),
    },
  ];
  for (const h of holdings) {
    items.push({
      sourceKey: etoroPositionKey(h.instrumentId),
      provider: 'etoro',
      kind: 'position',
      label: labelOf(h.instrumentId),
      currency: 'EUR',
      amount: h.units,
      averagePrice: h.averageCostEur,
      currentPrice: h.priceEur,
      brokerTicker: meta.get(h.instrumentId)?.symbol,
      brokerType: meta.get(h.instrumentId)?.type,
      instrumentCurrency: h.usdQuoted ? 'USD' : undefined,
    });
  }
  return { items, skippedLabels: skipped.map(labelOf), eurUsd, costAtTodayRate };
}
