import { describe, expect, it } from 'vitest';
import {
  bestEurListing,
  categoryForMcc,
  eurListingCandidates,
  fxSymbolToEur,
  isMainEurListing,
  isNotSpendingMcc,
  listingSearchNames,
  priceInEur,
  verifiedEurListings,
  parseTradeRepublicCsv,
  planTrCashflow,
  planTrInvestments,
  trIdsInNotes,
  trInstrumentFormData,
  trNote,
} from '@/lib/utils/tradeRepublicImport';
import { buildImportPlan } from '@/lib/utils/expenseImport';

/**
 * Trade Republic's «Esportazione transazioni» read into positions and Cashflow rows. Invented,
 * round figures in the export's own shape (its column names, its signs: a sale's shares negative,
 * a fee negative, a card payment negative).
 */

const HEADER =
  '"datetime","date","account_type","category","type","asset_class","name","symbol","shares","price","amount","fee","tax","currency","original_amount","original_currency","fx_rate","description","transaction_id","counterparty_name","counterparty_iban","payment_reference","mcc_code"';

let seq = 0;
function uuid(): string {
  seq += 1;
  return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

interface RowInput {
  date: string;
  category: string;
  type: string;
  assetClass?: string;
  name?: string;
  symbol?: string;
  shares?: string;
  price?: string;
  amount?: string;
  fee?: string;
  tax?: string;
  mcc?: string;
  counterparty?: string;
  id?: string;
  time?: string;
}

function line(r: RowInput): string {
  const id = r.id ?? uuid();
  const cells = [
    `${r.date}T${r.time ?? '10:00:00'}Z`,
    r.date,
    'DEFAULT',
    r.category,
    r.type,
    r.assetClass ?? '',
    r.name ?? '',
    r.symbol ?? '',
    r.shares ?? '',
    r.price ?? '',
    r.amount ?? '',
    r.fee ?? '',
    r.tax ?? '',
    'EUR',
    '',
    '',
    '',
    'desc',
    id,
    r.counterparty ?? '',
    '',
    '',
    r.mcc ?? '',
  ];
  return cells.map((c) => `"${c}"`).join(',');
}

function csv(rows: RowInput[]): string {
  return [HEADER, ...rows.map(line)].join('\n');
}

const WORLD = { assetClass: 'FUND', name: 'Mondo Prova (Acc)', symbol: 'IE00TEST0001' };
const SHARE = { assetClass: 'STOCK', name: 'Azienda Prova', symbol: 'IT00TEST0002' };

describe('parseTradeRepublicCsv', () => {
  it('reads the export oldest first, numbers as numbers, through a BOM', () => {
    const rows = parseTradeRepublicCsv(
      '﻿' +
        csv([
          { date: '2026-02-01', category: 'TRADING', type: 'BUY', ...WORLD, shares: '2', price: '100', amount: '-200' },
          { date: '2026-01-01', category: 'TRADING', type: 'BUY', ...WORLD, shares: '1', price: '90', amount: '-90' },
        ])
    );
    expect(rows.map((r) => r.date)).toEqual(['2026-01-01', '2026-02-01']);
    expect(rows[0]).toMatchObject({ shares: 1, price: 90, amount: -90, symbol: 'IE00TEST0001', type: 'BUY' });
  });

  it('refuses a file that is not a Trade Republic export', () => {
    expect(() => parseTradeRepublicCsv('data;importo\n2026-01-01;10')).toThrow(/Non è un export di Trade Republic/);
  });
});

describe('planTrInvestments', () => {
  it('rebuilds a held position with its average cost, fees out of it, a sale taking its share of the cost', () => {
    const rows = parseTradeRepublicCsv(
      csv([
        { date: '2026-01-05', category: 'TRADING', type: 'BUY', ...WORLD, shares: '10', price: '100', amount: '-1001', fee: '-1.00' },
        { date: '2026-02-05', category: 'TRADING', type: 'BUY', ...WORLD, shares: '10', price: '120', amount: '-1200' },
        { date: '2026-03-05', category: 'TRADING', type: 'SELL', ...WORLD, shares: '-5', price: '130', amount: '649', fee: '-1.00', tax: '-10.00' },
      ])
    );
    const { instruments, closedCount } = planTrInvestments(rows);
    expect(closedCount).toBe(0);
    expect(instruments).toHaveLength(1);
    const world = instruments[0];
    // 2200 € for 20 units → 110 each; selling 5 takes 550 out: 1650 for 15.
    expect(world).toMatchObject({ isin: 'IE00TEST0001', kind: 'etf', assetClass: 'equity', quantity: 15, investedEur: 1650, lastPriceEur: 130, zeroValue: false });
    expect(world.ops.map((o) => [o.type, o.quantity, o.pricePerUnit, o.fees, o.withheldTaxEur])).toEqual([
      ['buy', 10, 100, 1, undefined],
      ['buy', 10, 120, undefined, undefined],
      ['sell', 5, 130, 1, 10],
    ]);
    expect(world.newOps).toHaveLength(3);
  });

  it('leaves out a position sold to zero, and counts it', () => {
    const rows = parseTradeRepublicCsv(
      csv([
        { date: '2026-01-05', category: 'TRADING', type: 'BUY', ...SHARE, shares: '4', price: '25', amount: '-100' },
        { date: '2026-02-05', category: 'TRADING', type: 'SELL', ...SHARE, shares: '-4', price: '30', amount: '120' },
      ])
    );
    expect(planTrInvestments(rows)).toEqual({ instruments: [], closedCount: 1 });
  });

  it('skips a migration that moves a holding inside Trade Republic (−x and +x the same day)', () => {
    const rows = parseTradeRepublicCsv(
      csv([
        { date: '2026-01-05', category: 'TRADING', type: 'BUY', ...SHARE, shares: '1', price: '7', amount: '-7' },
        { date: '2026-04-01', category: 'DELIVERY', type: 'MIGRATION', ...SHARE, shares: '-1', price: '8' },
        { date: '2026-04-01', category: 'DELIVERY', type: 'MIGRATION', ...SHARE, shares: '1', price: '8' },
      ])
    );
    const [share] = planTrInvestments(rows).instruments;
    expect(share.quantity).toBe(1);
    expect(share.ops.map((o) => o.type)).toEqual(['buy']);
  });

  it('turns a split on a held position into an adjustment that keeps the cost', () => {
    const rows = parseTradeRepublicCsv(
      csv([
        { date: '2026-01-05', category: 'TRADING', type: 'BUY', ...SHARE, shares: '1', price: '200', amount: '-200' },
        // A 4-for-1 split: the export gives the units it ADDS.
        { date: '2026-06-01', category: 'CORPORATE_ACTION', type: 'SPLIT', ...SHARE, shares: '3' },
      ])
    );
    const [share] = planTrInvestments(rows).instruments;
    expect(share.quantity).toBe(4);
    expect(share.investedEur).toBe(200);
    expect(share.ops[1]).toMatchObject({ type: 'adjustment', quantity: 4, pricePerUnit: 50 });
  });

  it('keeps a right born of a merger as a title worth zero', () => {
    const rows = parseTradeRepublicCsv(
      csv([{ date: '2026-08-28', category: 'CORPORATE_ACTION', type: 'INTERMEDIATE_SECURITIES_DISTRIBUTION', assetClass: 'SYNTHETIC', name: 'Diritto Prova', symbol: 'US000CVR0001', shares: '8.5' }])
    );
    const [right] = planTrInvestments(rows).instruments;
    expect(right).toMatchObject({ quantity: 8.5, investedEur: 0, lastPriceEur: 0, zeroValue: true });
    expect(right.ops).toEqual([expect.objectContaining({ type: 'buy', quantity: 8.5, pricePerUnit: 0 })]);
  });

  it('plans only the rows no earlier import wrote', () => {
    const first = { date: '2026-01-05', category: 'TRADING', type: 'BUY', ...WORLD, shares: '1', price: '100', amount: '-100', id: '11111111-1111-4111-8111-111111111111' };
    const rows = parseTradeRepublicCsv(csv([first, { date: '2026-02-05', category: 'TRADING', type: 'BUY', ...WORLD, shares: '1', price: '110', amount: '-110' }]));
    const [world] = planTrInvestments(rows, trIdsInNotes([trNote('Acquisto Trade Republic', first.id)])).instruments;
    expect(world.ops).toHaveLength(2);
    expect(world.newOps.map((o) => o.pricePerUnit)).toEqual([110]);
  });

  it('types a gold fund as a commodity and a crypto as crypto', () => {
    const rows = parseTradeRepublicCsv(
      csv([
        { date: '2026-01-05', category: 'TRADING', type: 'BUY', assetClass: 'FUND', name: 'Physical Gold Prova', symbol: 'IE00TEST0003', shares: '1', price: '50', amount: '-50' },
        { date: '2026-01-05', category: 'TRADING', type: 'BUY', assetClass: 'CRYPTO', name: 'Moneta', symbol: 'XF000COIN01', shares: '1', price: '20', amount: '-20' },
      ])
    );
    const byIsin = Object.fromEntries(planTrInvestments(rows).instruments.map((i) => [i.isin, i]));
    expect(byIsin.IE00TEST0003).toMatchObject({ kind: 'etf', assetClass: 'commodity' });
    expect(byIsin.XF000COIN01).toMatchObject({ kind: 'crypto', assetClass: 'crypto' });
  });
});

describe('eurListingCandidates', () => {
  it('keeps euro markets only, Xetra first, then Milano', () => {
    expect(
      eurListingCandidates([
        { symbol: 'TEST.L', exchange: 'LSE', quoteType: 'ETF' },
        { symbol: 'TEST.MI', exchange: 'MIL', quoteType: 'ETF' },
        { symbol: 'TEST.DE', exchange: 'GER', quoteType: 'ETF' },
        { symbol: 'TEST', exchange: 'NMS', quoteType: 'EQUITY' },
      ])
    ).toEqual(['TEST.DE', 'TEST.MI']);
    expect(eurListingCandidates([{ symbol: 'TEST', exchange: 'NYQ' }])).toEqual([]);
  });

  it('never takes SIX, which quotes in francs or dollars, and puts the German regional venues last', () => {
    expect(
      eurListingCandidates([
        { symbol: 'TEST.SW', exchange: 'EBS' },
        { symbol: 'TEST.SG', exchange: 'STU' },
        { symbol: 'TEST.PA', exchange: 'PAR' },
      ])
    ).toEqual(['TEST.PA', 'TEST.SG']);
    expect(isMainEurListing([{ symbol: 'TEST.PA', exchange: 'PAR' }], 'TEST.PA')).toBe(true);
    expect(isMainEurListing([{ symbol: 'TEST.SG', exchange: 'STU' }], 'TEST.SG')).toBe(false);
  });
});

describe('a euro listing found by name', () => {
  it('searches the long and short name, each also without its punctuation', () => {
    expect(listingSearchNames({ longname: 'Test, Inc.', shortname: 'Test, Inc.' })).toEqual(['Test Inc', 'Test, Inc.']);
    expect(listingSearchNames({ shortname: 'TEST FUND' })).toEqual(['TEST FUND']);
    expect(listingSearchNames({})).toEqual([]);
  });

  it('turns the primary price into euro, London pence into pounds first', () => {
    expect(fxSymbolToEur('USD')).toBe('USDEUR=X');
    expect(fxSymbolToEur('GBp')).toBe('GBPEUR=X');
    expect(fxSymbolToEur('EUR')).toBeNull();
    expect(priceInEur(100, 'USD', 0.9)).toBeCloseTo(90);
    expect(priceInEur(1000, 'GBp', 1.2)).toBeCloseTo(12);
  });

  it('keeps only a candidate in euro whose price matches the primary, best market first', () => {
    const primary = { symbol: 'TEST', exchange: 'NMS', currency: 'USD', price: 100 };
    expect(
      verifiedEurListings(
        primary,
        [
          { symbol: 'TEST.F', exchange: 'FRA', currency: 'EUR', price: 91 },
          { symbol: 'TEST.DE', exchange: 'GER', currency: 'EUR', price: 89 },
          { symbol: 'OTHER.DE', exchange: 'GER', currency: 'EUR', price: 40 },
          { symbol: 'TEST.AS', exchange: 'AMS', currency: 'USD', price: 100 },
        ],
        0.9
      )
    ).toEqual(['TEST.DE', 'TEST.F']);
    expect(verifiedEurListings({ ...primary, price: undefined }, [{ symbol: 'TEST.DE', exchange: 'GER', currency: 'EUR', price: 90 }], 0.9)).toEqual([]);
  });

  it('picks the best market among several listings', () => {
    expect(bestEurListing([{ symbol: 'TEST.SG', exchange: 'STU' }, { symbol: 'TEST.DE', exchange: 'GER' }])).toBe('TEST.DE');
    expect(bestEurListing([{ symbol: 'TEST.SW', exchange: 'EBS' }])).toBeNull();
    expect(bestEurListing([])).toBeNull();
  });
});

describe('Cashflow rows', () => {
  it('reads the category from the merchant code, «Altro» when it says nothing known', () => {
    expect(categoryForMcc('5411')).toEqual({ categoria: 'Spesa alimentare', tipo: 'fixed' });
    expect(categoryForMcc('5812')).toEqual({ categoria: 'Ristoranti e bar', tipo: 'variable' });
    expect(categoryForMcc('3501')).toEqual({ categoria: 'Viaggi', tipo: 'variable' });
    expect(categoryForMcc('8062')).toEqual({ categoria: 'Salute', tipo: 'fixed' });
    expect(categoryForMcc('')).toEqual({ categoria: 'Altro', tipo: 'variable' });
    expect(categoryForMcc('1234')).toEqual({ categoria: 'Altro', tipo: 'variable' });
    expect(isNotSpendingMcc('6211')).toBe(true);
    expect(isNotSpendingMcc('5411')).toBe(false);
  });

  it('writes card payments, refunds, interest and bonuses; leaves out top-ups, dividends and transfers', () => {
    const rows = parseTradeRepublicCsv(
      csv([
        { date: '2026-03-01', category: 'CASH', type: 'CARD_TRANSACTION', name: 'Supermercato Prova', amount: '-40.00', mcc: '5411' },
        { date: '2026-03-02', category: 'CASH', type: 'CARD_TRANSACTION_INTERNATIONAL', name: 'Ristorante Prova', amount: '-25.50', mcc: '5812' },
        { date: '2026-03-03', category: 'CASH', type: 'CARD_TRANSACTION', name: 'Negozio Prova', amount: '10.00', mcc: '5691' },
        { date: '2026-03-04', category: 'CASH', type: 'CARD_TRANSACTION', name: 'Broker Prova', amount: '-500.00', mcc: '6211' },
        { date: '2026-03-05', category: 'CASH', type: 'INTEREST_PAYMENT', amount: '2.00', tax: '-0.50' },
        { date: '2026-03-06', category: 'CASH', type: 'BENEFITS_SAVEBACK', ...WORLD, amount: '3.00' },
        { date: '2026-03-07', category: 'CASH', type: 'DIVIDEND', ...SHARE, shares: '4', amount: '1.00' },
        { date: '2026-03-08', category: 'CASH', type: 'TRANSFER_INSTANT_OUTBOUND', amount: '-100.00' },
      ])
    );
    const plan = planTrCashflow(rows);
    expect(plan.rows.map((r) => [r.data, r.tipo, r.categoria, r.importo])).toEqual([
      ['2026-03-01', 'fixed', 'Spesa alimentare', '40.00'],
      ['2026-03-02', 'variable', 'Ristoranti e bar', '25.50'],
      ['2026-03-03', 'income', 'Rimborsi', '10.00'],
      ['2026-03-05', 'income', 'Interessi', '1.50'],
      ['2026-03-06', 'income', 'Bonus', '3.00'],
    ]);
    expect(plan.rows[0].note).toMatch(/^Supermercato Prova · TR [0-9a-f-]{36}$/);
    expect(plan.moneyMoved).toEqual({ count: 1, totalEur: 500 });
    expect(plan.dividendsSkipped).toBe(1);

    // The rows go through the expense CSV import unchanged: no errors, the categories created.
    const imported = buildImportPlan(plan.rows, []);
    expect(imported.errors).toEqual([]);
    expect(imported.validRows).toHaveLength(5);
    expect(imported.categoriesToCreate.map((c) => `${c.name}/${c.type}`).sort()).toEqual(
      ['Bonus/income', 'Interessi/income', 'Rimborsi/income', 'Ristoranti e bar/variable', 'Spesa alimentare/fixed'].sort()
    );
  });

  it('counts what an earlier import already wrote, and writes it again never', () => {
    const id = '22222222-2222-4222-8222-222222222222';
    const rows = parseTradeRepublicCsv(csv([{ date: '2026-03-01', category: 'CASH', type: 'CARD_TRANSACTION', name: 'Bar Prova', amount: '-3.00', mcc: '5814', id }]));
    const plan = planTrCashflow(rows, trIdsInNotes([`Bar Prova · TR ${id}`]));
    expect(plan.rows).toEqual([]);
    expect(plan.alreadyImported).toBe(1);
  });
});

describe('trInstrumentFormData', () => {
  const base = { isin: 'IE00TEST0001', name: 'Mondo Prova (Acc)', kind: 'etf' as const, assetClass: 'equity' as const, quantity: 2, investedEur: 200, lastPriceEur: 105, zeroValue: false, ops: [], newOps: [] };

  it('prices an instrument with a euro listing every evening', () => {
    expect(trInstrumentFormData(base, 'TEST.DE')).toMatchObject({ ticker: 'TEST.DE', isin: 'IE00TEST0001', currency: 'EUR', quantity: 0, createdEmpty: true, currentPrice: 105, autoUpdatePrice: true });
  });

  it('keeps the last trade’s price by hand without one', () => {
    expect(trInstrumentFormData(base, null)).toMatchObject({ ticker: 'IE00TEST0001', currentPrice: 105, autoUpdatePrice: false });
  });

  it('never prices a right worth nothing', () => {
    expect(trInstrumentFormData({ ...base, zeroValue: true, lastPriceEur: 0 }, 'TEST.DE')).toMatchObject({ currentPrice: 0, autoUpdatePrice: false, isLiquid: false });
    expect(trInstrumentFormData({ ...base, zeroValue: true, lastPriceEur: 0 }, null, { segment: 'etf', price: 100 })).not.toHaveProperty('priceSource');
  });

  it('prices on Borsa Italiana’s page from today’s price, keeping the Yahoo symbol as ticker', () => {
    const data = trInstrumentFormData(base, 'TEST.L', { segment: 'etf', price: 110 });
    expect(data).toMatchObject({ ticker: 'TEST.L', currentPrice: 110, autoUpdatePrice: true, priceSource: 'borsaItaliana', borsaItalianaSegment: 'etf' });
    expect(trInstrumentFormData(base, null, { segment: 'azioni', price: 90 })).toMatchObject({ ticker: 'IE00TEST0001', autoUpdatePrice: true, priceSource: 'borsaItaliana' });
    expect(trInstrumentFormData(base, 'TEST.DE')).not.toHaveProperty('priceSource');
  });
});
