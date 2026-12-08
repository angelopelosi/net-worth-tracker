import 'server-only';
import { randomUUID } from 'crypto';
import type { ExternalItem } from '@/types/sync';
import {
  aggregateEtoroPositions,
  etoroPositionKey,
  normalizeCurrencyCode,
  t212CashOf,
  t212PositionToItem,
  type EtoroPosition,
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
 *   `GET /trading/info/portfolio` (credit in USD, one row per opening) and
 *   `GET /market-data/instruments?instrumentIds=…` for the names.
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
}

export interface Trading212Read {
  items: ExternalItem[];
  accountCurrency: string;
  /** `investments.currentValue` of the summary: the broker's own total, for the cross-check. */
  investmentsValue?: number;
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
  const items: ExternalItem[] = [
    { sourceKey: 't212:cash', provider: 'trading212', kind: 'cash', label: 'Trading 212 — liquidità', currency: accountCurrency, amount: t212CashOf(summary) },
    ...positions.map((p) => t212PositionToItem(p, accountCurrency)),
  ];
  return { items, accountCurrency, investmentsValue: summary.investments?.currentValue };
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
  clientPortfolio?: { credit?: number; positions?: EtoroPosition[] };
}

interface EtoroInstrument {
  instrumentID?: number;
  instrumentId?: number;
  instrumentDisplayName?: string;
  symbolFull?: string;
}

/** The instruments' display data; the wrapper key is read defensively (an array, or the first array inside). */
async function etoroInstrumentNames(ids: number[]): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  if (ids.length === 0) return names;
  try {
    const query = new URLSearchParams({ instrumentIds: ids.join(',') });
    const body = await readJson<unknown>(await fetch(`${ETORO_BASE}/market-data/instruments?${query}`, { headers: etoroHeaders(), cache: 'no-store' }), 'eToro');
    const list = Array.isArray(body) ? body : Object.values(body as Record<string, unknown>).find(Array.isArray) ?? [];
    for (const raw of list as EtoroInstrument[]) {
      const id = raw.instrumentID ?? raw.instrumentId;
      if (id === undefined) continue;
      const label = [raw.instrumentDisplayName, raw.symbolFull ? `(${raw.symbolFull})` : ''].filter(Boolean).join(' ');
      if (label) names.set(id, label);
    }
  } catch (error) {
    // Names are a courtesy: an instrument without one is still labelled by its id.
    console.warn('[sync/etoro] instrument names unavailable', error);
  }
  return names;
}

/**
 * eToro keeps the account (the credit) in USD, and an open rate in the instrument's own quote
 * currency, which the portfolio does not name. A position is therefore stored with currency `''`
 * (unknown) and the runner reads it in the bound asset's currency — the instrument's native one,
 * the same eToro quotes it in.
 */
export async function readEtoro(): Promise<{ items: ExternalItem[]; skippedLabels: string[] }> {
  const portfolio = await readJson<EtoroPortfolio>(await fetch(`${ETORO_BASE}/trading/info/portfolio`, { headers: etoroHeaders(), cache: 'no-store' }), 'eToro');
  const client = portfolio.clientPortfolio;
  if (!client || !Array.isArray(client.positions)) throw new BrokerError('eToro: portafoglio non valido');

  const { holdings, skipped } = aggregateEtoroPositions(client.positions);
  const names = await etoroInstrumentNames([...holdings.map((h) => h.instrumentId), ...skipped]);

  const items: ExternalItem[] = [
    { sourceKey: 'etoro:cash', provider: 'etoro', kind: 'cash', label: 'eToro — liquidità disponibile', currency: 'USD', amount: Math.round((client.credit ?? 0) * 100) / 100 },
  ];
  for (const h of holdings) {
    items.push({
      sourceKey: etoroPositionKey(h.instrumentId),
      provider: 'etoro',
      kind: 'position',
      label: names.get(h.instrumentId) ?? `Strumento eToro ${h.instrumentId}`,
      currency: '',
      amount: h.units,
      averagePrice: h.averageOpenRate,
    });
  }
  return { items, skippedLabels: skipped.map((id) => names.get(id) ?? `Strumento eToro ${id}`) };
}
