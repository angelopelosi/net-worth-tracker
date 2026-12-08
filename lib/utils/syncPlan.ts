/**
 * The pure rules of «Collegamenti» (account and broker synchronisation, 2026-12-08).
 *
 * Every decision the sync takes — which balance of a bank account is the one to keep, whether a
 * bound asset must be written, how a broker's quantity becomes an `adjustment` trade — lives here,
 * free of Firestore and of the network, so it is tested in `__tests__/syncPlan.test.ts`. The glue in
 * `lib/server/sync/*` only reads, calls these, and writes.
 */
import type { ExternalItem, SyncSourceKind } from '@/types/sync';
import type { AssetType } from '@/types/assets';
import { isLedgerAssetType } from '@/types/assetTransactions';

// ─── Bank balances ──────────────────────────────────────────────────────────────────────────────

/** One balance as Enable Banking returns it (`GET /accounts/{uid}/balances`). */
export interface EbBalance {
  name?: string;
  balance_amount: { amount: string | number; currency: string };
  balance_type?: string;
  reference_date?: string | null;
  last_change_date_time?: string | null;
}

/**
 * The balance types in the order a net-worth figure wants them: BOOKED money first (what the
 * account holds), the expected balance next, and only then the AVAILABLE ones — an available
 * balance may include an overdraft or a credit line, which is not the owner's money.
 * ISO 20022 codes: ITBD interim booked, CLBD closing booked, XPCD expected, OPBD opening booked,
 * ITAV interim available, CLAV closing available, OPAV opening available, FWAV forward available.
 */
const BALANCE_PREFERENCE = ['ITBD', 'CLBD', 'XPCD', 'OPBD', 'PRCD', 'INFO', 'ITAV', 'CLAV', 'OPAV', 'FWAV'];

function balanceRank(type: string | undefined): number {
  const index = BALANCE_PREFERENCE.indexOf((type ?? '').toUpperCase());
  return index === -1 ? BALANCE_PREFERENCE.length : index;
}

function balanceTime(balance: EbBalance): number {
  const stamp = balance.last_change_date_time ?? balance.reference_date;
  const time = stamp ? Date.parse(stamp) : NaN;
  return Number.isFinite(time) ? time : 0;
}

/**
 * The balance to write on the bound cash asset: the most preferred type, and among equals the most
 * recent. `null` when the bank returned nothing usable (no balance, or an amount that is not a number).
 */
export function pickBalance(balances: EbBalance[] | undefined): { amount: number; currency: string; type?: string } | null {
  const usable = (balances ?? []).filter((b) => Number.isFinite(Number(b.balance_amount?.amount)) && !!b.balance_amount?.currency);
  if (usable.length === 0) return null;
  const best = [...usable].sort((a, b) => balanceRank(a.balance_type) - balanceRank(b.balance_type) || balanceTime(b) - balanceTime(a))[0];
  return { amount: Number(best.balance_amount.amount), currency: best.balance_amount.currency.toUpperCase(), type: best.balance_type };
}

// ─── Identity and privacy ───────────────────────────────────────────────────────────────────────

/** «IT•• … 1234» — the country and the last four characters, never the whole IBAN. */
export function maskIban(iban: string | undefined | null): string | undefined {
  const compact = (iban ?? '').replace(/\s+/g, '').toUpperCase();
  if (compact.length < 8) return undefined;
  return `${compact.slice(0, 2)}•• … ${compact.slice(-4)}`;
}

/** The key of a Trading 212 position: its ISIN when the API gives one, its ticker otherwise. */
export function t212PositionKey(instrument: { isin?: string | null; ticker: string }): string {
  return `t212:pos:${instrument.isin?.trim() || instrument.ticker}`;
}

export function etoroPositionKey(instrumentId: number | string): string {
  return `etoro:pos:${instrumentId}`;
}

export function bankAccountKey(accountUid: string): string {
  return `eb:${accountUid}`;
}

/** Which kind of asset a source may be bound to. */
export function sourceKindOf(sourceKey: string): SyncSourceKind {
  return sourceKey.includes(':pos:') ? 'position' : 'cash';
}

/** Whether an asset of `type` can take a source of `kind`: a balance goes on a cash account, a holding on a ledger instrument. */
export function canBind(kind: SyncSourceKind, assetType: AssetType): boolean {
  return kind === 'cash' ? assetType === 'cash' : isLedgerAssetType(assetType);
}

// ─── Currencies ─────────────────────────────────────────────────────────────────────────────────

/**
 * One spelling per money. Pence come as `GBX` from the brokers and as `GBp` in this app (the price
 * updater's convention): both are pence, and an upper-cased `GBp` must NOT become pounds.
 */
export function normalizeCurrencyCode(code: string): string {
  const trimmed = (code ?? '').trim();
  if (trimmed === 'GBp' || trimmed.toUpperCase() === 'GBX') return 'GBX';
  return trimmed.toUpperCase();
}

/**
 * The factor that turns an amount in `from` into `to`, when the two are the same money: 1 for the
 * same code, 0.01 / 100 between pence and pounds (London quotes in pence). `null` when they differ —
 * the sync then refuses to write rather than guess an exchange rate.
 */
export function sameMoneyFactor(from: string, to: string): number | null {
  const a = normalizeCurrencyCode(from);
  const b = normalizeCurrencyCode(to);
  if (a === b) return 1;
  if (a === 'GBX' && b === 'GBP') return 0.01;
  if (a === 'GBP' && b === 'GBX') return 100;
  return null;
}

// ─── Plans ──────────────────────────────────────────────────────────────────────────────────────

/** Two quantities closer than this are the same: brokers round fractional shares differently. */
export const QUANTITY_TOLERANCE = 1e-6;
/** Two balances closer than half a cent are the same. */
export const BALANCE_TOLERANCE = 0.005;

export type CashPlan =
  | { action: 'write'; quantity: number }
  | { action: 'unchanged' }
  | { action: 'refuse'; reason: string };

/** What the sync does to a bound cash account, given the balance it read. */
export function planCashUpdate(asset: { type: AssetType; currency: string; quantity: number }, item: Pick<ExternalItem, 'amount' | 'currency'>): CashPlan {
  if (asset.type !== 'cash') return { action: 'refuse', reason: 'L’asset abbinato non è un conto di liquidità.' };
  const factor = sameMoneyFactor(item.currency, asset.currency);
  if (factor === null) {
    return { action: 'refuse', reason: `Valuta diversa: la fonte è in ${item.currency}, il conto in ${asset.currency}.` };
  }
  const quantity = Math.round(item.amount * factor * 100) / 100;
  if (Math.abs(quantity - (asset.quantity ?? 0)) < BALANCE_TOLERANCE) return { action: 'unchanged' };
  return { action: 'write', quantity };
}

export type PositionPlan =
  | { action: 'adjust'; quantity: number; pricePerUnit: number }
  | { action: 'unchanged' }
  | { action: 'refuse'; reason: string };

/**
 * What the sync does to a bound ledger instrument. `item` undefined means the broker no longer lists
 * the position — it was sold out — and the instrument goes to zero; the caller passes undefined only
 * after a COMPLETE, successful read of that broker.
 *
 * The write is an `adjustment` (types/assetTransactions.ts): an absolute reset of quantity and PMC,
 * no realised P&L. The broker's average price becomes the PMC; when the broker gives none (a
 * position at zero) the asset keeps its own.
 */
export function planPositionUpdate(
  asset: { type: AssetType; currency: string; quantity: number; averageCost?: number },
  item: Pick<ExternalItem, 'amount' | 'currency' | 'averagePrice'> | undefined
): PositionPlan {
  if (!isLedgerAssetType(asset.type)) return { action: 'refuse', reason: 'L’asset abbinato non è uno strumento del registro operazioni.' };

  const target = item ? item.amount : 0;
  if (!Number.isFinite(target) || target < 0) return { action: 'refuse', reason: 'Quantità non valida dalla fonte.' };
  if (Math.abs(target - (asset.quantity ?? 0)) < QUANTITY_TOLERANCE) return { action: 'unchanged' };

  let pricePerUnit = asset.averageCost ?? 0;
  if (item && item.averagePrice !== undefined && target > 0) {
    const factor = sameMoneyFactor(item.currency, asset.currency);
    if (factor === null) {
      return { action: 'refuse', reason: `Valuta diversa: il broker quota in ${item.currency}, lo strumento è in ${asset.currency}.` };
    }
    pricePerUnit = item.averagePrice * factor;
  }
  if (!Number.isFinite(pricePerUnit) || pricePerUnit < 0) pricePerUnit = 0;

  return { action: 'adjust', quantity: roundQuantity(target), pricePerUnit: Math.round(pricePerUnit * 1e6) / 1e6 };
}

/** Eight decimals: Trading 212 sells fractions to the 10^-8. */
export function roundQuantity(quantity: number): number {
  return Math.round(quantity * 1e8) / 1e8;
}

// ─── Brokers ────────────────────────────────────────────────────────────────────────────────────

/** Trading 212's cash, from `GET /equity/account/summary`: free, inside pies, reserved for orders. */
export function t212CashOf(summary: { cash?: { availableToTrade?: number; inPies?: number; reservedForOrders?: number } }): number {
  const cash = summary.cash ?? {};
  return Math.round(((cash.availableToTrade ?? 0) + (cash.inPies ?? 0) + (cash.reservedForOrders ?? 0)) * 100) / 100;
}

export interface EtoroPosition {
  instrumentID: number;
  isBuy: boolean;
  leverage: number;
  units: number;
  openRate: number;
}

export interface EtoroHolding {
  instrumentId: number;
  units: number;
  /** Weighted by units. */
  averageOpenRate: number;
}

/**
 * eToro lists one row per opening; a net-worth figure wants one holding per instrument. Only REAL
 * holdings are summed — long and unleveraged. A short or a leveraged CFD is a contract whose value is
 * not units × price: those come back in `skipped`, for the page to name, never written.
 */
export function aggregateEtoroPositions(positions: EtoroPosition[]): { holdings: EtoroHolding[]; skipped: number[] } {
  const byId = new Map<number, { units: number; cost: number }>();
  const skipped = new Set<number>();
  for (const p of positions) {
    if (!p.isBuy || (p.leverage ?? 1) !== 1) {
      skipped.add(p.instrumentID);
      continue;
    }
    const entry = byId.get(p.instrumentID) ?? { units: 0, cost: 0 };
    entry.units += p.units;
    entry.cost += p.units * p.openRate;
    byId.set(p.instrumentID, entry);
  }
  const holdings = [...byId.entries()].map(([instrumentId, { units, cost }]) => ({
    instrumentId,
    units: roundQuantity(units),
    averageOpenRate: units > 0 ? cost / units : 0,
  }));
  return { holdings, skipped: [...skipped].filter((id) => !byId.has(id)) };
}

// ─── Consent ────────────────────────────────────────────────────────────────────────────────────

/** Days before the end of a bank consent from which the page asks to renew it. */
export const CONSENT_WARNING_DAYS = 14;

export type ConsentStatus = 'valid' | 'expiring' | 'expired';

export function consentStatus(validUntil: string, now: Date = new Date()): ConsentStatus {
  const end = Date.parse(validUntil);
  if (!Number.isFinite(end) || end <= now.getTime()) return 'expired';
  return end - now.getTime() <= CONSENT_WARNING_DAYS * 86_400_000 ? 'expiring' : 'valid';
}

/**
 * The `valid_until` to ask for: the bank's maximum (seconds, from `GET /aspsps`), capped at 180
 * days — the PSD2 ceiling for access without the owner present — and 90 days when the bank does not say.
 */
export function consentValidUntil(maximumConsentValiditySeconds: number | undefined, now: Date = new Date()): string {
  const ceiling = 180 * 86_400;
  const seconds = maximumConsentValiditySeconds && maximumConsentValiditySeconds > 0 ? Math.min(maximumConsentValiditySeconds, ceiling) : 90 * 86_400;
  // One minute of margin: the bank rejects a valid_until even a second past its maximum.
  return new Date(now.getTime() + (seconds - 60) * 1000).toISOString();
}

/** A pending authorisation is single use and lives 30 minutes. */
export const PENDING_AUTH_TTL_MS = 30 * 60 * 1000;

export function isPendingAuthExpired(createdAt: Date, now: Date = new Date()): boolean {
  return now.getTime() - createdAt.getTime() > PENDING_AUTH_TTL_MS;
}
