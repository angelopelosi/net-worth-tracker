/**
 * Trade Republic's official CSV export («Esportazione transazioni», 2026-12-13) read into what this
 * app keeps: the open positions with their whole ledger, and the card spending, interest and
 * bonuses as Cashflow rows. Pure — no Firestore, no fetch — so every rule is unit-tested; the
 * writes live in lib/services/tradeRepublicImportService.ts and the page in
 * components/sync/TradeRepublicImport.tsx (doc/guide/collegamenti.md § Trade Republic).
 *
 * Trade Republic has no API for securities: this file is the broker's own record, read as it is.
 * Every row carries a `transaction_id`; it is written into the note of what it becomes («TR <id>»),
 * so a later export adds only what is new.
 */
import Papa from 'papaparse';
import type { RawRow } from '@/types/expenseImport';
import type { BorsaItalianaSegment } from '@/lib/utils/borsaItalianaListing';

// ─── The export ─────────────────────────────────────────────────────────────────────────────────

/** One row of the export, as Trade Republic names its columns. */
export interface TrRow {
  datetime: string;
  date: string;
  category: string;
  type: string;
  assetClass: string;
  name: string;
  symbol: string;
  shares: number | null;
  price: number | null;
  amount: number | null;
  fee: number | null;
  tax: number | null;
  currency: string;
  description: string;
  id: string;
  counterpartyName: string;
  mcc: string;
}

const REQUIRED_COLUMNS = ['datetime', 'date', 'category', 'type', 'symbol', 'shares', 'amount', 'transaction_id'] as const;

function num(value: string | undefined): number | null {
  if (value === undefined) return null;
  const s = value.trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * The export's rows, oldest first. Throws a user-facing error when the file is not a Trade
 * Republic transaction export (a missing column), so the page never plans from the wrong file.
 */
export function parseTradeRepublicCsv(text: string): TrRow[] {
  const parsed = Papa.parse<Record<string, string>>(text.replace(/^﻿/, ''), { header: true, skipEmptyLines: true });
  const fields = parsed.meta.fields ?? [];
  const missing = REQUIRED_COLUMNS.filter((c) => !fields.includes(c));
  if (missing.length > 0) {
    throw new Error(`Non è un export di Trade Republic: mancano le colonne ${missing.join(', ')}.`);
  }
  return parsed.data
    .map((r) => ({
      datetime: (r.datetime ?? '').trim(),
      date: (r.date ?? '').trim(),
      category: (r.category ?? '').trim(),
      type: (r.type ?? '').trim(),
      assetClass: (r.asset_class ?? '').trim(),
      name: (r.name ?? '').trim(),
      symbol: (r.symbol ?? '').trim(),
      shares: num(r.shares),
      price: num(r.price),
      amount: num(r.amount),
      fee: num(r.fee),
      tax: num(r.tax),
      currency: (r.currency ?? '').trim(),
      description: (r.description ?? '').trim(),
      id: (r.transaction_id ?? '').trim(),
      counterpartyName: (r.counterparty_name ?? '').trim(),
      mcc: (r.mcc_code ?? '').trim(),
    }))
    .filter((r) => r.id !== '' && /^\d{4}-\d{2}-\d{2}$/.test(r.date))
    .sort((a, b) => (a.datetime < b.datetime ? -1 : a.datetime > b.datetime ? 1 : 0));
}

// ─── Already imported: the «TR <id>» notes ──────────────────────────────────────────────────────

const TR_NOTE = /\bTR ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

/** The note that marks what a Trade Republic row became. */
export function trNote(label: string, id: string): string {
  return label ? `${label} · TR ${id}` : `TR ${id}`;
}

/** The Trade Republic ids named in some notes: what an earlier import already wrote. */
export function trIdsInNotes(notes: Array<string | undefined>): Set<string> {
  const ids = new Set<string>();
  for (const note of notes) {
    if (!note) continue;
    for (const match of note.matchAll(TR_NOTE)) ids.add(match[1].toLowerCase());
  }
  return ids;
}

// ─── Investments: open positions and their ledger ───────────────────────────────────────────────

export type TrLedgerOpType = 'buy' | 'sell' | 'adjustment';

/** One ledger row to write, in the app's terms (a sale's quantity positive). */
export interface TrLedgerOp {
  trId: string;
  /** YYYY-MM-DD, the export's own day. */
  date: string;
  type: TrLedgerOpType;
  quantity: number;
  /** EUR per unit; for an adjustment, the average cost after it. */
  pricePerUnit: number;
  fees?: number;
  withheldTaxEur?: number;
  /** What the export calls it, for the note. */
  label: string;
}

export type TrInstrumentKind = 'etf' | 'stock' | 'crypto';

export interface TrInstrumentPlan {
  isin: string;
  name: string;
  kind: TrInstrumentKind;
  assetClass: 'equity' | 'commodity' | 'crypto';
  quantity: number;
  /** EUR still invested in what is held (average cost × quantity, fees out, as the app counts it). */
  investedEur: number;
  /** The last trade's price, EUR: the manual price when no EUR listing is found. */
  lastPriceEur: number;
  /** A right with no market (the CVR of a merger): kept as a title worth zero, never priced. */
  zeroValue: boolean;
  /** Every ledger row the history needs, oldest first. */
  ops: TrLedgerOp[];
  /** Those not imported yet (their id is in no note). */
  newOps: TrLedgerOp[];
}

export interface TrInvestmentPlan {
  instruments: TrInstrumentPlan[];
  /** Instruments sold out on Trade Republic: not imported (their ISIN may live at another broker). */
  closedCount: number;
}

const QTY_EPSILON = 1e-9;
const POSITION_CATEGORIES = new Set(['TRADING', 'DELIVERY', 'CORPORATE_ACTION']);

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function kindOf(assetClass: string): TrInstrumentKind {
  if (assetClass === 'FUND') return 'etf';
  if (assetClass === 'CRYPTO') return 'crypto';
  return 'stock';
}

function appAssetClassOf(assetClass: string, name: string): TrInstrumentPlan['assetClass'] {
  if (assetClass === 'CRYPTO') return 'crypto';
  if (/\b(gold|silver|platinum|palladium|commodit)/i.test(name)) return 'commodity';
  return 'equity';
}

/**
 * A migration moves a holding from one book to another inside Trade Republic: the export writes it
 * as −x and +x on the same day. A matched pair is skipped; anything left alone is a real change.
 */
function unpairedMigrations(rows: TrRow[]): Set<string> {
  const keep = new Set<string>();
  const byKey = new Map<string, TrRow[]>();
  for (const r of rows) {
    if (r.type !== 'MIGRATION') continue;
    const key = `${r.symbol}|${r.date}`;
    byKey.set(key, [...(byKey.get(key) ?? []), r]);
  }
  for (const group of byKey.values()) {
    const open = [...group];
    while (open.length > 0) {
      const a = open.shift()!;
      const i = open.findIndex((b) => Math.abs((a.shares ?? 0) + (b.shares ?? 0)) < QTY_EPSILON);
      if (i >= 0) open.splice(i, 1);
      else keep.add(a.id);
    }
  }
  return keep;
}

/**
 * The positions still held, each with the ledger that rebuilds it the way the app counts (a buy
 * adds its cost without the fee, a sale takes its share of the cost out, a corporate action
 * changes the quantity and keeps the cost). `knownIds` are the ids an earlier import wrote.
 */
export function planTrInvestments(rows: TrRow[], knownIds: Set<string> = new Set()): TrInvestmentPlan {
  const keptMigrations = unpairedMigrations(rows);
  const bySymbol = new Map<string, { name: string; assetClass: string; rows: TrRow[] }>();
  for (const r of rows) {
    if (!POSITION_CATEGORIES.has(r.category) || r.shares === null || r.symbol === '') continue;
    if (r.type === 'MIGRATION' && !keptMigrations.has(r.id)) continue;
    const entry = bySymbol.get(r.symbol) ?? { name: r.name, assetClass: r.assetClass, rows: [] };
    entry.rows.push(r);
    if (r.name) entry.name = r.name;
    bySymbol.set(r.symbol, entry);
  }

  const instruments: TrInstrumentPlan[] = [];
  let closedCount = 0;
  for (const [isin, { name, assetClass, rows: own }] of bySymbol) {
    let qty = 0;
    let cost = 0;
    let lastPrice = 0;
    const ops: TrLedgerOp[] = [];
    for (const r of own) {
      const shares = r.shares ?? 0;
      if (r.type === 'BUY' && shares > 0) {
        const price = r.price ?? (r.amount !== null ? Math.abs(r.amount) / shares : 0);
        ops.push({
          trId: r.id,
          date: r.date,
          type: 'buy',
          quantity: shares,
          pricePerUnit: price,
          fees: r.fee ? Math.abs(r.fee) : undefined,
          label: 'Acquisto Trade Republic',
        });
        qty += shares;
        cost += shares * price;
        lastPrice = price;
      } else if (r.type === 'SELL' && shares < 0) {
        const sold = Math.min(-shares, qty);
        const price = r.price ?? (r.amount !== null ? Math.abs(r.amount) / sold : 0);
        ops.push({
          trId: r.id,
          date: r.date,
          type: 'sell',
          quantity: sold,
          pricePerUnit: price,
          fees: r.fee ? Math.abs(r.fee) : undefined,
          withheldTaxEur: r.tax !== null && r.tax < 0 ? Math.abs(r.tax) : undefined,
          label: 'Vendita Trade Republic',
        });
        if (qty > QTY_EPSILON) cost -= cost * (sold / qty);
        qty -= sold;
        lastPrice = price;
      } else {
        // A split, a merger, a distribution, an unpaired migration: the quantity moves, the cost stays.
        const next = qty + shares;
        if (next < -QTY_EPSILON) continue;
        if (qty <= QTY_EPSILON && next > QTY_EPSILON && cost <= 0) {
          // A holding born of a corporate action (the CVR of a merger): a buy at zero.
          ops.push({ trId: r.id, date: r.date, type: 'buy', quantity: next, pricePerUnit: 0, label: `Trade Republic: ${r.type}` });
        } else {
          ops.push({
            trId: r.id,
            date: r.date,
            type: 'adjustment',
            quantity: Math.max(0, next),
            pricePerUnit: next > QTY_EPSILON ? cost / next : 0,
            label: `Trade Republic: ${r.type}`,
          });
          if (next <= QTY_EPSILON) cost = 0;
        }
        qty = Math.max(0, next);
      }
    }
    if (qty <= QTY_EPSILON) {
      closedCount += 1;
      continue;
    }
    const zeroValue = assetClass === 'SYNTHETIC' || cost <= 0;
    instruments.push({
      isin,
      name,
      kind: kindOf(assetClass),
      assetClass: appAssetClassOf(assetClass, name),
      quantity: round(qty, 8),
      investedEur: round(cost, 2),
      lastPriceEur: zeroValue ? 0 : round(lastPrice, 4),
      zeroValue,
      ops: ops.map((o) => ({ ...o, quantity: round(o.quantity, 8), pricePerUnit: round(o.pricePerUnit, 6) })),
      newOps: [],
    });
  }
  for (const instrument of instruments) instrument.newOps = instrument.ops.filter((o) => !knownIds.has(o.trId.toLowerCase()));
  instruments.sort((a, b) => b.investedEur - a.investedEur || a.name.localeCompare(b.name));
  return { instruments, closedCount };
}

// ─── Yahoo: the EUR listing of an ISIN ──────────────────────────────────────────────────────────

/** A search result as yahoo-finance2 returns it (the fields read here). */
export interface YahooSearchQuote {
  symbol?: string;
  exchange?: string;
  quoteType?: string;
  longname?: string;
  shortname?: string;
}

/**
 * Exchanges quoting in euro, in the order a Trade Republic holding is best priced: the main euro
 * markets first, then the German regional venues (Frankfurt, Stuttgart, …), thinner but present for
 * almost every foreign share. SIX (`EBS`) is NOT here: it quotes in francs or dollars.
 */
const MAIN_EUR_EXCHANGES = ['GER', 'MIL', 'AMS', 'PAR', 'BRU', 'MCE', 'LIS', 'VIE', 'HEL', 'ISE'];
const EUR_EXCHANGES = [...MAIN_EUR_EXCHANGES, 'FRA', 'STU', 'MUN', 'DUS', 'BER', 'HAM', 'HAN'];

/** A quote of a candidate listing, as the lookup reads it. */
export interface ListingQuote {
  symbol: string;
  exchange?: string;
  currency?: string;
  price?: number;
}

function eurRank(exchange: string | undefined): number {
  const rank = exchange ? EUR_EXCHANGES.indexOf(exchange) : -1;
  return rank < 0 ? Number.POSITIVE_INFINITY : rank;
}

/** The candidates in euro, best first: Xetra, then Milano, then the other euro markets. */
export function eurListingCandidates(quotes: YahooSearchQuote[]): string[] {
  return quotes
    .filter((q) => q.symbol && q.exchange && EUR_EXCHANGES.includes(q.exchange) && q.quoteType !== 'OPTION' && q.quoteType !== 'FUTURE')
    .sort((a, b) => eurRank(a.exchange) - eurRank(b.exchange))
    .map((q) => q.symbol!);
}

/** True when the listing is on a main euro market — not worth looking further. */
export function isMainEurListing(quotes: YahooSearchQuote[], symbol: string | undefined): boolean {
  const exchange = quotes.find((q) => q.symbol === symbol)?.exchange;
  return !!exchange && MAIN_EUR_EXCHANGES.includes(exchange);
}

/**
 * The names to search a listing by when its ISIN finds only a foreign one (Yahoo's ISIN search
 * returns the primary listing: `IWDA.L`, `TSLA`): its long and short name, each also without its
 * punctuation — Yahoo finds Tesla's Xetra line by «Tesla Inc», not by «Tesla, Inc.».
 */
export function listingSearchNames(quote: YahooSearchQuote): string[] {
  const names = new Set<string>();
  for (const raw of [quote.longname, quote.shortname]) {
    const name = raw?.trim();
    if (!name) continue;
    const bare = name.replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();
    if (bare) names.add(bare);
    names.add(name);
  }
  return [...names].slice(0, 3);
}

/** The Yahoo symbol of the rate turning `currency` into euro (`USDEUR=X`); null for euro itself. */
export function fxSymbolToEur(currency: string | undefined): string | null {
  if (!currency) return null;
  const base = currency === 'GBp' || currency === 'GBX' ? 'GBP' : currency.toUpperCase();
  return base === 'EUR' ? null : `${base}EUR=X`;
}

/** A price in euro: London's pence divided into pounds, then the rate applied. */
export function priceInEur(price: number, currency: string | undefined, rateToEur: number): number {
  const inUnits = currency === 'GBp' || currency === 'GBX' ? price / 100 : price;
  return inUnits * rateToEur;
}

/**
 * The euro listings that ARE the primary one: quoted in euro, within `tolerance` of the primary's
 * price turned into euro. Found by name, a candidate can be another share class or another company;
 * the price tells them apart (the same share on two markets differs by the hours, not by 5%).
 * Best first, by market.
 */
export function verifiedEurListings(
  primary: ListingQuote,
  candidates: ListingQuote[],
  rateToEur: number,
  tolerance = 0.05
): string[] {
  if (!primary.price || !(primary.price > 0) || !(rateToEur > 0)) return [];
  const reference = priceInEur(primary.price, primary.currency, rateToEur);
  return candidates
    .filter((c) => c.currency === 'EUR' && c.price && c.price > 0 && EUR_EXCHANGES.includes(c.exchange ?? ''))
    .filter((c) => Math.abs(c.price! - reference) / reference <= tolerance)
    .sort((a, b) => eurRank(a.exchange) - eurRank(b.exchange))
    .map((c) => c.symbol);
}

/** The best of several euro listings, by market. */
export function bestEurListing(listings: { symbol: string; exchange?: string }[]): string | null {
  const sorted = [...listings].filter((l) => EUR_EXCHANGES.includes(l.exchange ?? '')).sort((a, b) => eurRank(a.exchange) - eurRank(b.exchange));
  return sorted[0]?.symbol ?? null;
}

// ─── Cashflow: card spending, refunds, interest, bonuses ────────────────────────────────────────

export type TrCashflowKind = 'expense' | 'refund' | 'interest' | 'bonus';

interface CategoryRule {
  categoria: string;
  tipo: 'fixed' | 'variable';
}

const NECESSARY = 'fixed' as const;
const OPTIONAL = 'variable' as const;

/** MCC → category: the codes a card network gives each merchant, grouped the way a person reads them. */
const MCC_RULES: Array<{ codes: Array<number | [number, number]>; rule: CategoryRule }> = [
  { codes: [5411, 5422, 5441, 5451, 5462, 5499, 5300], rule: { categoria: 'Spesa alimentare', tipo: NECESSARY } },
  { codes: [5812, 5813, 5814], rule: { categoria: 'Ristoranti e bar', tipo: OPTIONAL } },
  { codes: [5541, 5542, 5983, 5172], rule: { categoria: 'Carburante', tipo: NECESSARY } },
  { codes: [4111, 4112, 4121, 4131, 4784, 4789, 7523], rule: { categoria: 'Trasporti', tipo: NECESSARY } },
  { codes: [5511, 5521, 5531, 5532, 5533, 7531, 7534, 7535, 7538, 7542, 7549], rule: { categoria: 'Auto', tipo: NECESSARY } },
  { codes: [[3000, 3999], 4511, 4722, 7011, 7012, 7512, 7513, 4411], rule: { categoria: 'Viaggi', tipo: OPTIONAL } },
  { codes: [5912, 5975, 5976, [8011, 8099]], rule: { categoria: 'Salute', tipo: NECESSARY } },
  { codes: [4812, 4814, 4816, 4900], rule: { categoria: 'Telefono e utenze', tipo: NECESSARY } },
  { codes: [5734, 5815, 5816, 5817, 5818, 4899, 7372, 7841], rule: { categoria: 'Abbonamenti e app', tipo: OPTIONAL } },
  { codes: [6300, 6381, 5960], rule: { categoria: 'Assicurazioni', tipo: NECESSARY } },
  { codes: [9211, 9222, 9223, 9311, 9399, 9402], rule: { categoria: 'Tasse e servizi pubblici', tipo: NECESSARY } },
  { codes: [8211, 8220, 8241, 8244, 8249, 8299], rule: { categoria: 'Istruzione', tipo: NECESSARY } },
  { codes: [7832, 7922, 7929, 7932, 7933, 7941, [7991, 7999]], rule: { categoria: 'Svago', tipo: OPTIONAL } },
  { codes: [5200, 5211, 5251, 5712, 5713, 5714, 5719, 5722, 5261], rule: { categoria: 'Casa', tipo: OPTIONAL } },
  { codes: [5993], rule: { categoria: 'Tabacchi', tipo: OPTIONAL } },
  { codes: [6010, 6011], rule: { categoria: 'Prelievi contanti', tipo: OPTIONAL } },
  { codes: [7230, 7297, 7298, 7299, 5977], rule: { categoria: 'Cura della persona', tipo: OPTIONAL } },
  {
    codes: [5309, 5310, 5311, 5331, 5399, [5611, 5699], 5732, [5940, 5949], [5960, 5969], 5999, 5732, 5045],
    rule: { categoria: 'Shopping', tipo: OPTIONAL },
  },
  { codes: [8999, 8111, 8931, 7311, 7399], rule: { categoria: 'Servizi', tipo: OPTIONAL } },
];

/**
 * Money moved, not spent: a card payment to a broker, an exchange or a money service (securities
 * 6211, quasi-cash 6051/6012, transfers 4829, top-ups 6540). Kept out of the spending.
 */
const NOT_SPENDING_MCC = new Set([6211, 6051, 6012, 4829, 6540, 6536, 6537, 6538]);

export function isNotSpendingMcc(mcc: string): boolean {
  return NOT_SPENDING_MCC.has(Number(mcc));
}

/** The category of a card payment by its merchant code; «Altro» when the code says nothing known. */
export function categoryForMcc(mcc: string): CategoryRule {
  const code = Number(mcc);
  if (mcc !== '' && Number.isFinite(code)) {
    for (const { codes, rule } of MCC_RULES) {
      if (codes.some((c) => (Array.isArray(c) ? code >= c[0] && code <= c[1] : code === c))) return rule;
    }
  }
  return { categoria: 'Altro', tipo: OPTIONAL };
}

export interface TrCashflowPlan {
  /** Rows in the shape of the expense CSV import (lib/utils/expenseImport.ts), new ones only. */
  rows: RawRow[];
  /** Rows already imported by an earlier export. */
  alreadyImported: number;
  /** Card payments to brokers and exchanges: moved money, not spending. */
  moneyMoved: { count: number; totalEur: number };
  /** Dividends: the Dividendi page counts them, not this import. */
  dividendsSkipped: number;
}

const CARD_TYPES = new Set(['CARD_TRANSACTION', 'CARD_TRANSACTION_INTERNATIONAL']);
const BONUS_TYPES = new Set(['BENEFITS_SAVEBACK', 'STOCKPERK']);

function money(value: number): string {
  return Math.abs(value).toFixed(2);
}

/**
 * The Cashflow rows of the export: every card payment (a spending row in its merchant's category,
 * a refund as income), the interest on the cash (net of its tax) and the bonuses Trade Republic
 * paid (saveback, stockperk). Transfers between accounts are not spending, nor are card top-ups of
 * a broker; dividends belong to the Dividendi page. No row moves an account: the balance is the
 * bank's, read by Enable Banking.
 */
export function planTrCashflow(rows: TrRow[], knownIds: Set<string> = new Set()): TrCashflowPlan {
  const out: RawRow[] = [];
  let alreadyImported = 0;
  const moneyMoved = { count: 0, totalEur: 0 };
  let dividendsSkipped = 0;
  let line = 0;
  for (const r of rows) {
    if (r.amount === null || r.amount === 0) continue;
    if (r.type === 'DIVIDEND' || r.type === 'DIVIDEND_EQUIVALENT_PAYMENT') {
      dividendsSkipped += 1;
      continue;
    }
    const isCard = CARD_TYPES.has(r.type);
    const isInterest = r.type === 'INTEREST_PAYMENT';
    const isBonus = BONUS_TYPES.has(r.type);
    if (!isCard && !isInterest && !isBonus) continue;
    if (isCard && r.amount < 0 && isNotSpendingMcc(r.mcc)) {
      moneyMoved.count += 1;
      moneyMoved.totalEur = round(moneyMoved.totalEur + Math.abs(r.amount), 2);
      continue;
    }
    if (knownIds.has(r.id.toLowerCase())) {
      alreadyImported += 1;
      continue;
    }
    line += 1;
    const merchant = r.counterpartyName || r.name || r.description;
    if (isCard && r.amount < 0) {
      const { categoria, tipo } = categoryForMcc(r.mcc);
      out.push({ line, data: r.date, importo: money(r.amount), tipo, categoria, sottocategoria: '', note: trNote(merchant, r.id), valuta: 'EUR' });
    } else if (isCard) {
      out.push({ line, data: r.date, importo: money(r.amount), tipo: 'income', categoria: 'Rimborsi', sottocategoria: '', note: trNote(merchant, r.id), valuta: 'EUR' });
    } else if (isInterest) {
      const net = r.amount + (r.tax ?? 0);
      if (net <= 0) {
        line -= 1;
        continue;
      }
      out.push({ line, data: r.date, importo: money(net), tipo: 'income', categoria: 'Interessi', sottocategoria: '', note: trNote('Interessi Trade Republic', r.id), valuta: 'EUR' });
    } else if (r.amount > 0) {
      const label = r.type === 'STOCKPERK' ? 'Stockperk Trade Republic' : 'Saveback Trade Republic';
      out.push({ line, data: r.date, importo: money(r.amount), tipo: 'income', categoria: 'Bonus', sottocategoria: '', note: trNote(label, r.id), valuta: 'EUR' });
    } else {
      line -= 1;
    }
  }
  return { rows: out, alreadyImported, moneyMoved, dividendsSkipped };
}

// ─── The instrument to create ───────────────────────────────────────────────────────────────────

/**
 * A Trade Republic holding as a new, empty instrument: the ledger rows then give it its quantity
 * and average cost. In euro, as Trade Republic trades it. With Borsa Italiana's page the evening
 * job prices it there (`priceSource`), at today's price from the start, the Yahoo symbol kept as
 * ticker for the Esposizione; else with a euro Yahoo listing, by that ticker; with neither (or for
 * a right worth nothing) the price stays the one written here — the last trade's, or zero.
 */
export function trInstrumentFormData(
  instrument: TrInstrumentPlan,
  ticker: string | null,
  borsaItaliana: { segment: BorsaItalianaSegment; price: number } | null = null
) {
  const onBorsaItaliana = !!borsaItaliana && !instrument.zeroValue;
  const priced = onBorsaItaliana || (!!ticker && !instrument.zeroValue);
  return {
    ticker: ticker || instrument.isin,
    name: instrument.name,
    isin: instrument.isin,
    type: instrument.kind,
    assetClass: instrument.assetClass,
    currency: 'EUR',
    quantity: 0,
    averageCost: undefined,
    createdEmpty: true as const,
    currentPrice: instrument.zeroValue ? 0 : onBorsaItaliana ? borsaItaliana!.price : instrument.lastPriceEur,
    isLiquid: !instrument.zeroValue,
    autoUpdatePrice: priced,
    ...(onBorsaItaliana ? { priceSource: 'borsaItaliana' as const, borsaItalianaSegment: borsaItaliana!.segment } : {}),
    stampDutyExempt: false,
    isPrimaryResidence: false,
    allocationRole: 'tradable' as const,
  };
}
