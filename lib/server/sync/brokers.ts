import 'server-only';
import { randomUUID } from 'crypto';
import type { ExternalItem } from '@/types/sync';
import {
  aggregateEtoroPositions,
  etoroPositionKey,
  t212CashOf,
  t212PositionKey,
  type EtoroPosition,
} from '@/lib/utils/syncPlan';

/**
 * The two brokers with an official read API, read into `ExternalItem`s.
 *
 * Trading 212 — https://docs.trading212.com/api — key + secret as HTTP Basic, live base URL.
 *   `GET /equity/account/summary` (1 req / 5 s) and `GET /equity/positions` (1 req / 1 s).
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
}

interface T212Position {
  instrument: { ticker: string; isin?: string; name?: string; currency?: string };
  quantity: number;
  averagePricePaid?: number;
  currentPrice?: number;
}

/** Cash first, then every open position. Throws when either read fails: a partial list must never zero a holding. */
export async function readTrading212(): Promise<ExternalItem[]> {
  const summary = await readJson<T212Summary>(await fetch(`${T212_BASE}/equity/account/summary`, { headers: t212Headers(), cache: 'no-store' }), 'Trading 212');
  const positions = await readJson<T212Position[]>(await fetch(`${T212_BASE}/equity/positions`, { headers: t212Headers(), cache: 'no-store' }), 'Trading 212');
  if (!Array.isArray(positions)) throw new BrokerError('Trading 212: elenco posizioni non valido');

  const accountCurrency = (summary.currency ?? 'EUR').toUpperCase();
  const items: ExternalItem[] = [
    { sourceKey: 't212:cash', provider: 'trading212', kind: 'cash', label: 'Trading 212 — liquidità', currency: accountCurrency, amount: t212CashOf(summary) },
  ];
  for (const p of positions) {
    const name = p.instrument.name?.trim() || p.instrument.ticker;
    items.push({
      sourceKey: t212PositionKey(p.instrument),
      provider: 'trading212',
      kind: 'position',
      label: `${name} (${p.instrument.ticker})`,
      currency: (p.instrument.currency ?? accountCurrency).toUpperCase(),
      amount: p.quantity,
      averagePrice: p.averagePricePaid,
      currentPrice: p.currentPrice,
      isin: p.instrument.isin || undefined,
    });
  }
  return items;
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
