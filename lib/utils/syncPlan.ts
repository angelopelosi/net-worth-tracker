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

/**
 * What the sync does to a bound cash account, given the balance it read. A euro account only: one in
 * another money would need an exchange rate to count in the net worth, and this project takes none
 * from outside its APIs (the owner's rule, 2026-12-08) — refused with the reason, never converted.
 */
export function planCashUpdate(asset: { type: AssetType; currency: string; quantity: number }, item: Pick<ExternalItem, 'amount' | 'currency'>): CashPlan {
  if (asset.type !== 'cash') return { action: 'refuse', reason: 'L’asset abbinato non è un conto di liquidità.' };
  if (normalizeCurrencyCode(asset.currency) !== BASE_CURRENCY) {
    return {
      action: 'refuse',
      reason: `Conto in ${asset.currency}: per contarlo in euro servirebbe un cambio da una fonte esterna, che questo progetto non usa.`,
    };
  }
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
  /** In the instrument's own quote money. */
  openRate: number;
  /** Instrument money → USD at the opening (1 for a dollar instrument). */
  openConversionRate?: number;
  openDateTime?: string;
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

// ─── eToro in euro, at eToro's own EUR/USD (2026-12-08) ──────────────────────────────────────────
//
// eToro keeps the account in USD. Nothing here takes a rate from outside the APIs (WORKFLOW rule
// 11): the EUR/USD is eToro's own quote, read from the same API, as Trading 212 converts at its own.
// A position's COST is converted at the EUR/USD of the day it was opened (eToro's daily closes), so
// the euro PMC keeps the exchange effect; its VALUE, and the cash, at today's.

/** eToro's `instrumentTypeID` the app has a type for. */
const ETORO_TYPE_NAMES: Record<number, string> = { 5: 'STOCK', 6: 'ETF', 10: 'CRYPTO' };

export function etoroTypeName(instrumentTypeId: number | undefined): string | undefined {
  return instrumentTypeId === undefined ? undefined : ETORO_TYPE_NAMES[instrumentTypeId];
}

/** One instrument's quote as `GET /market-data/instruments/rates` returns it. */
export interface EtoroRate {
  instrumentID: number;
  bid?: number;
  ask?: number;
  /** Instrument money → USD now (1 for a dollar instrument). */
  conversionRateBid?: number;
}

/** One daily candle of `GET /market-data/instruments/{id}/history/candles/…/OneDay/…`. */
export interface EtoroCandle {
  fromDate: string;
  close: number;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Dollars per euro now: the middle of eToro's EUR/USD bid and ask (either alone when one is missing). */
export function eurUsdMid(rate: Pick<EtoroRate, 'bid' | 'ask'> | undefined): number | undefined {
  if (!rate) return undefined;
  if (isPositiveNumber(rate.bid) && isPositiveNumber(rate.ask)) return (rate.bid + rate.ask) / 2;
  return isPositiveNumber(rate.bid) ? rate.bid : isPositiveNumber(rate.ask) ? rate.ask : undefined;
}

/**
 * The EUR/USD close of the last day on or before `date` (a weekend opening takes Friday's), or
 * undefined when the history does not reach back that far — the caller then uses today's rate.
 */
export function eurUsdOn(candles: EtoroCandle[], date: Date): number | undefined {
  if (Number.isNaN(date.getTime())) return undefined;
  const day = date.toISOString().slice(0, 10);
  let best: { day: string; close: number } | undefined;
  let oldest: string | undefined;
  for (const candle of candles) {
    const candleDay = typeof candle.fromDate === 'string' ? candle.fromDate.slice(0, 10) : '';
    if (!candleDay || !isPositiveNumber(candle.close)) continue;
    if (!oldest || candleDay < oldest) oldest = candleDay;
    if (candleDay <= day && (!best || candleDay > best.day)) best = { day: candleDay, close: candle.close };
  }
  // An opening before the first candle is outside the history, not «the first candle's day».
  if (!best || !oldest || day < oldest) return undefined;
  return best.close;
}

export interface EtoroEuroHolding {
  instrumentId: number;
  units: number;
  /** Euro per unit at the openings' EUR/USD; undefined when an opening's dollar cost is unknown. */
  averageCostEur?: number;
  /** Euro per unit now (eToro's bid, converted to USD then to euro); undefined without a quote. */
  priceEur?: number;
  /** The instrument is quoted in dollars (its conversion to USD is 1). */
  usdQuoted: boolean;
}

/**
 * eToro's long, unleveraged openings summed per instrument and valued in euro. A short or a
 * leveraged CFD is not a holding (`aggregateEtoroPositions`'s `skipped`). `costAtTodayRate` counts
 * the openings whose cost could not be converted at their own day's rate (older than the history,
 * or without the opening's conversion to USD): the report names them.
 */
export function etoroHoldingsInEur(
  positions: EtoroPosition[],
  rates: Map<number, EtoroRate>,
  eurUsdToday: number,
  history: EtoroCandle[]
): { holdings: EtoroEuroHolding[]; skipped: number[]; costAtTodayRate: number } {
  const { skipped } = aggregateEtoroPositions(positions);
  const byId = new Map<number, { units: number; costEur: number; costKnown: boolean }>();
  let costAtTodayRate = 0;
  for (const p of positions) {
    if (!p.isBuy || (p.leverage ?? 1) !== 1) continue;
    const entry = byId.get(p.instrumentID) ?? { units: 0, costEur: 0, costKnown: true };
    entry.units += p.units;
    let conversion = p.openConversionRate;
    let atToday = false;
    if (!isPositiveNumber(conversion)) {
      // The opening's conversion is missing: a dollar instrument's is 1, another's is unknown.
      conversion = rates.get(p.instrumentID)?.conversionRateBid === 1 ? 1 : undefined;
    }
    const eurUsdAtOpen = p.openDateTime ? eurUsdOn(history, new Date(p.openDateTime)) : undefined;
    if (eurUsdAtOpen === undefined) atToday = true;
    if (isPositiveNumber(conversion) && isPositiveNumber(p.openRate)) {
      entry.costEur += (p.units * p.openRate * conversion) / (eurUsdAtOpen ?? eurUsdToday);
      if (atToday) costAtTodayRate += 1;
    } else {
      entry.costKnown = false;
    }
    byId.set(p.instrumentID, entry);
  }
  const holdings = [...byId.entries()].map(([instrumentId, { units, costEur, costKnown }]) => {
    const rate = rates.get(instrumentId);
    const priceEur =
      rate && isPositiveNumber(rate.bid) && isPositiveNumber(rate.conversionRateBid) ? roundPrice((rate.bid * rate.conversionRateBid) / eurUsdToday) : undefined;
    return {
      instrumentId,
      units: roundQuantity(units),
      averageCostEur: costKnown && units > 0 ? roundPrice(costEur / units) : undefined,
      priceEur,
      usdQuoted: rate?.conversionRateBid === 1,
    };
  });
  return { holdings, skipped, costAtTodayRate };
}

/** eToro's credit (USD) in euro at today's EUR/USD, to the cent. */
export function etoroCashInEur(creditUsd: number, eurUsdToday: number): number {
  return Math.round((creditUsd / eurUsdToday) * 100) / 100;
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

// ─── Values from the API only (2026-12-08, the owner's rule) ────────────────────────────────────
//
// «I dati vengono presi direttamente tramite API, e si calcola tutto con i dati che abbiamo, senza
// reperirli da fonti esterne.» No price feed, no exchange-rate service: a position is valued with
// what its broker returns, in the account's own currency, and a balance in a money other than the
// euro is not converted by us at all.

/** The money every figure of this project is kept in. */
export const BASE_CURRENCY = 'EUR';

/** A Trading 212 position as `GET /equity/positions` returns it. */
export interface T212PositionPayload {
  instrument: { ticker: string; isin?: string | null; name?: string | null; currency?: string | null };
  quantity: number;
  averagePricePaid?: number;
  currentPrice?: number;
  walletImpact?: { currency?: string | null; currentValue?: number | null; totalCost?: number | null };
}

/**
 * One Trading 212 position as an `ExternalItem`, valued in the ACCOUNT currency from `walletImpact`:
 * average cost = total cost ÷ units, current price = current value ÷ units. Trading 212 has already
 * converted both at its own rates, so a share quoted in USD or GBX arrives in euro with no exchange
 * rate of ours. Only when the broker sends no `walletImpact` does the item fall back to the
 * instrument's own currency and prices — and then a euro instrument is refused, never converted.
 */
export function t212PositionToItem(p: T212PositionPayload, accountCurrency: string): ExternalItem {
  const instrumentCurrency = normalizeCurrencyCode(p.instrument.currency || accountCurrency);
  const name = p.instrument.name?.trim() || p.instrument.ticker;
  const base = {
    sourceKey: t212PositionKey({ isin: p.instrument.isin ?? undefined, ticker: p.instrument.ticker }),
    provider: 'trading212' as const,
    kind: 'position' as const,
    label: `${name} (${p.instrument.ticker})`,
    amount: p.quantity,
    isin: p.instrument.isin || undefined,
    brokerTicker: p.instrument.ticker,
    instrumentCurrency,
  };
  const impact = p.walletImpact;
  const units = p.quantity;
  if (impact?.currency && units > 0 && Number.isFinite(impact.currentValue) && Number.isFinite(impact.totalCost)) {
    return {
      ...base,
      currency: normalizeCurrencyCode(impact.currency),
      averagePrice: roundPrice((impact.totalCost as number) / units),
      currentPrice: roundPrice((impact.currentValue as number) / units),
    };
  }
  return { ...base, currency: instrumentCurrency, averagePrice: p.averagePricePaid, currentPrice: p.currentPrice };
}

/** Six decimals: a per-share figure in euro, precise enough for fractional shares. */
export function roundPrice(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export type PricePlan = { action: 'write'; currentPrice: number } | { action: 'none'; reason?: string };

/**
 * Whether the sync writes the broker's price on a bound instrument. Only an instrument the app does
 * NOT price itself (`autoUpdatePrice === false`): one priced by the app's market job keeps its own,
 * the sync never fights it. Same money only — a price is never converted.
 */
export function planPriceUpdate(
  asset: { type: AssetType; currency: string; currentPrice: number; autoUpdatePrice?: boolean },
  item: Pick<ExternalItem, 'currency' | 'currentPrice'> | undefined
): PricePlan {
  if (!item || item.currentPrice === undefined || !Number.isFinite(item.currentPrice) || item.currentPrice < 0) return { action: 'none' };
  if (asset.autoUpdatePrice !== false) return { action: 'none', reason: 'prezzo aggiornato dall’app' };
  const factor = sameMoneyFactor(item.currency, asset.currency);
  if (factor === null) return { action: 'none', reason: `prezzo in ${item.currency}, strumento in ${asset.currency}` };
  const price = roundPrice(item.currentPrice * factor);
  if (Math.abs(price - (asset.currentPrice ?? 0)) < 1e-6) return { action: 'none' };
  return { action: 'write', currentPrice: price };
}

/**
 * The broker's own cross-check, from its own figures: the positions' values summed against the
 * account summary's `investments.currentValue`. Within a euro, or 0.1 % on a large portfolio, they
 * agree — the summary rounds, and a price can move between the two calls.
 */
export function t212Reconciliation(
  reportedInvestments: number | undefined,
  items: Pick<ExternalItem, 'kind' | 'provider' | 'amount' | 'currentPrice'>[]
): { sum: number; reported: number; agrees: boolean } | null {
  if (reportedInvestments === undefined || !Number.isFinite(reportedInvestments)) return null;
  const sum = items
    .filter((i) => i.provider === 'trading212' && i.kind === 'position' && i.currentPrice !== undefined)
    .reduce((total, i) => total + i.amount * (i.currentPrice as number), 0);
  const rounded = Math.round(sum * 100) / 100;
  const tolerance = Math.max(1, Math.abs(reportedInvestments) * 0.001);
  return { sum: rounded, reported: reportedInvestments, agrees: Math.abs(rounded - reportedInvestments) <= tolerance };
}

/**
 * Trading 212's declared `totalValue` against its own cash and investments of the same summary call.
 * A gap is money the broker counts outside the Invest cash — the Trading 212 card — plus the drift
 * between the prices behind the two figures: 2026-12-08, a gap of 18,44 € with the card at 19,69 €.
 * Not a card balance, so shown and never written: the owner keeps the card by hand.
 */
export function t212TotalCheck(
  totalValue: number | undefined,
  cash: number,
  investmentsValue: number | undefined
): { declared: number; ours: number; gap: number } | null {
  if (totalValue === undefined || !Number.isFinite(totalValue) || investmentsValue === undefined || !Number.isFinite(investmentsValue)) return null;
  const ours = Math.round((cash + investmentsValue) * 100) / 100;
  return { declared: totalValue, ours, gap: Math.round((totalValue - ours) * 100) / 100 };
}

// ─── Instruments created from a broker's data ───────────────────────────────────────────────────

export type BrokerInstrumentType = 'stock' | 'etf' | 'crypto';

/**
 * The app's instrument type for a Trading 212 one: from `GET /equity/metadata/instruments`'s `type`
 * when the key may read it, from the name otherwise (an «ETF», «UCITS» or «ETC» in the name is a
 * fund). Anything else is a share — the owner can change it in Patrimonio.
 */
export function instrumentTypeFor(t212Type: string | undefined, name: string): BrokerInstrumentType {
  const type = (t212Type ?? '').toUpperCase();
  if (type === 'ETF') return 'etf';
  if (type === 'STOCK') return 'stock';
  if (type === 'CRYPTO' || type === 'CRYPTOCURRENCY') return 'crypto';
  return /\b(ETF|UCITS|ETC|ETN)\b/i.test(name) ? 'etf' : 'stock';
}

/** The broker's instrument name, without the «(TICKER)» the page appends. */
export function instrumentNameOf(label: string, brokerTicker?: string): string {
  return brokerTicker ? label.replace(` (${brokerTicker})`, '').trim() : label.trim();
}

/**
 * The new instrument for one unbound broker position. Created EMPTY (quantity 0, «mai comprato»,
 * as AssetDialog's empty create): the next sync's `adjustment` gives it units and PMC through the
 * ledger. Priced by the broker (`autoUpdatePrice: false`, the broker's value per unit), kept in the
 * money the broker values it in — never a ticker or a quote from elsewhere.
 */
export function brokerInstrumentFormData(
  item: Pick<ExternalItem, 'label' | 'currency' | 'currentPrice' | 'isin' | 'brokerTicker'>,
  type: BrokerInstrumentType
) {
  return {
    ticker: item.brokerTicker ?? '',
    name: instrumentNameOf(item.label, item.brokerTicker),
    isin: item.isin,
    type,
    assetClass: type === 'crypto' ? ('crypto' as const) : ('equity' as const),
    currency: item.currency,
    quantity: 0,
    averageCost: undefined,
    createdEmpty: true as const,
    currentPrice: item.currentPrice ?? 0,
    isLiquid: true,
    autoUpdatePrice: false,
    stampDutyExempt: false,
    isPrimaryResidence: false,
    allocationRole: 'tradable' as const,
  };
}

// ─── The owner present: PSU headers ─────────────────────────────────────────────────────────────

/** The PSU headers this app can supply from the owner's own request (no geolocation). */
export const SUPPLIABLE_PSU_HEADERS = [
  'Psu-Ip-Address',
  'Psu-User-Agent',
  'Psu-Referer',
  'Psu-Accept',
  'Psu-Accept-Charset',
  'Psu-Accept-Encoding',
  'Psu-Accept-language',
] as const;

/**
 * The headers to send for a read made WITH the owner present («Sincronizza ora»), so that the bank
 * does not count it among the four unattended reads a day PSD2 allows. Enable Banking wants ALL of
 * a bank's `required_psu_headers` or none: when one is required that this app cannot supply (a
 * geolocation), or the owner's IP is unknown, nothing is sent and the read counts as unattended.
 */
export function psuHeadersFor(required: string[] | undefined, available: Record<string, string | undefined>): Record<string, string> {
  const byLowerName = new Map(
    Object.entries(available)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '')
      .map(([name, value]) => [name.toLowerCase(), [name, value.trim()] as const])
  );
  if (!byLowerName.has('psu-ip-address')) return {};
  for (const name of required ?? []) {
    if (!byLowerName.has(name.toLowerCase())) return {};
  }
  return Object.fromEntries([...byLowerName.values()]);
}
