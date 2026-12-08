import { describe, expect, it } from 'vitest';
import {
  aggregateEtoroPositions,
  brokerInstrumentFormData,
  canBind,
  consentStatus,
  consentValidUntil,
  etoroCashInEur,
  etoroHoldingsInEur,
  etoroTypeName,
  eurUsdMid,
  eurUsdOn,
  instrumentNameOf,
  instrumentTypeFor,
  isPendingAuthExpired,
  maskIban,
  normalizeCurrencyCode,
  pickBalance,
  planCashUpdate,
  planPositionUpdate,
  planPriceUpdate,
  psuHeadersFor,
  sameMoneyFactor,
  sourceKindOf,
  t212CashOf,
  t212PositionKey,
  t212PositionToItem,
  t212Reconciliation,
  t212TotalCheck,
} from '@/lib/utils/syncPlan';

describe('pickBalance', () => {
  it('prefers a booked balance over an available one, which may include a credit line', () => {
    const picked = pickBalance([
      { balance_amount: { amount: '2500.00', currency: 'EUR' }, balance_type: 'ITAV' },
      { balance_amount: { amount: '1000.00', currency: 'EUR' }, balance_type: 'CLBD' },
    ]);
    expect(picked).toEqual({ amount: 1000, currency: 'EUR', type: 'CLBD' });
  });

  it('prefers the interim booked balance to the closing one', () => {
    const picked = pickBalance([
      { balance_amount: { amount: '1000', currency: 'EUR' }, balance_type: 'CLBD' },
      { balance_amount: { amount: '1050', currency: 'EUR' }, balance_type: 'ITBD' },
    ]);
    expect(picked?.amount).toBe(1050);
  });

  it('takes the most recent among balances of the same type', () => {
    const picked = pickBalance([
      { balance_amount: { amount: '100', currency: 'eur' }, balance_type: 'CLBD', reference_date: '2026-01-10' },
      { balance_amount: { amount: '200', currency: 'eur' }, balance_type: 'CLBD', reference_date: '2026-01-12' },
    ]);
    expect(picked).toEqual({ amount: 200, currency: 'EUR', type: 'CLBD' });
  });

  it('falls back to an unknown type rather than nothing', () => {
    expect(pickBalance([{ balance_amount: { amount: 50, currency: 'EUR' }, balance_type: 'XYZ' }])?.amount).toBe(50);
  });

  it('answers null when no balance is usable', () => {
    expect(pickBalance([])).toBeNull();
    expect(pickBalance(undefined)).toBeNull();
    expect(pickBalance([{ balance_amount: { amount: 'n/d', currency: 'EUR' } }])).toBeNull();
  });
});

describe('identity helpers', () => {
  it('masks an IBAN to its country and last four characters', () => {
    expect(maskIban('IT60 X054 2811 1010 0000 0123 456')).toBe('IT•• … 3456');
    expect(maskIban('')).toBeUndefined();
    expect(maskIban(undefined)).toBeUndefined();
  });

  it('keys a Trading 212 position by ISIN, by ticker when the ISIN is missing', () => {
    expect(t212PositionKey({ isin: 'IE00TEST0001', ticker: 'ABCd_EQ' })).toBe('t212:pos:IE00TEST0001');
    expect(t212PositionKey({ isin: '', ticker: 'ABCd_EQ' })).toBe('t212:pos:ABCd_EQ');
  });

  it('tells a holding source from a balance source', () => {
    expect(sourceKindOf('t212:pos:IE00TEST0001')).toBe('position');
    expect(sourceKindOf('etoro:pos:1001')).toBe('position');
    expect(sourceKindOf('eb:abc')).toBe('cash');
    expect(sourceKindOf('t212:cash')).toBe('cash');
  });

  it('binds a balance only to a cash account and a holding only to a ledger instrument', () => {
    expect(canBind('cash', 'cash')).toBe(true);
    expect(canBind('cash', 'etf')).toBe(false);
    expect(canBind('position', 'etf')).toBe(true);
    expect(canBind('position', 'stock')).toBe(true);
    expect(canBind('position', 'cash')).toBe(false);
    expect(canBind('position', 'realestate')).toBe(false);
  });
});

describe('sameMoneyFactor', () => {
  it('converts only between the same money', () => {
    expect(sameMoneyFactor('EUR', 'eur')).toBe(1);
    expect(sameMoneyFactor('GBX', 'GBP')).toBe(0.01);
    expect(sameMoneyFactor('GBP', 'GBX')).toBe(100);
    expect(sameMoneyFactor('USD', 'EUR')).toBeNull();
  });

  it('reads the app’s «GBp» as pence, never as pounds', () => {
    expect(normalizeCurrencyCode('GBp')).toBe('GBX');
    expect(normalizeCurrencyCode('GBP')).toBe('GBP');
    expect(sameMoneyFactor('GBX', 'GBp')).toBe(1);
    expect(sameMoneyFactor('GBp', 'GBP')).toBe(0.01);
  });
});

describe('planCashUpdate', () => {
  const account = { type: 'cash' as const, currency: 'EUR', quantity: 1000 };

  it('writes a balance that changed', () => {
    expect(planCashUpdate(account, { amount: 1250.5, currency: 'EUR' })).toEqual({ action: 'write', quantity: 1250.5 });
  });

  it('leaves alone a balance within half a cent', () => {
    expect(planCashUpdate(account, { amount: 1000.004, currency: 'EUR' })).toEqual({ action: 'unchanged' });
  });

  it('refuses another currency instead of guessing a rate', () => {
    const plan = planCashUpdate(account, { amount: 500, currency: 'USD' });
    expect(plan.action).toBe('refuse');
  });

  it('refuses an asset that is not a cash account', () => {
    expect(planCashUpdate({ ...account, type: 'etf' }, { amount: 500, currency: 'EUR' }).action).toBe('refuse');
  });

  it('refuses an account kept in another money even when the source agrees: no rate from outside', () => {
    const plan = planCashUpdate({ ...account, currency: 'USD' }, { amount: 500, currency: 'USD' });
    expect(plan.action).toBe('refuse');
    expect(plan.action === 'refuse' && plan.reason).toMatch(/fonte esterna/);
  });

  it('writes a negative balance as it is (an overdrawn account)', () => {
    expect(planCashUpdate(account, { amount: -20, currency: 'EUR' })).toEqual({ action: 'write', quantity: -20 });
  });
});

describe('planPositionUpdate', () => {
  const etf = { type: 'etf' as const, currency: 'EUR', quantity: 10, averageCost: 50 };

  it('adjusts to the broker quantity with the broker average price as PMC', () => {
    expect(planPositionUpdate(etf, { amount: 12.5, currency: 'EUR', averagePrice: 52 })).toEqual({ action: 'adjust', quantity: 12.5, pricePerUnit: 52 });
  });

  it('leaves alone a quantity that did not move', () => {
    expect(planPositionUpdate(etf, { amount: 10, currency: 'EUR', averagePrice: 60 })).toEqual({ action: 'unchanged' });
  });

  it('takes the position to zero when the broker no longer lists it, keeping the PMC', () => {
    expect(planPositionUpdate(etf, undefined)).toEqual({ action: 'adjust', quantity: 0, pricePerUnit: 50 });
  });

  it('converts a London price in pence to an instrument kept in pounds', () => {
    const plan = planPositionUpdate({ ...etf, currency: 'GBP' }, { amount: 20, currency: 'GBX', averagePrice: 4000 });
    expect(plan).toEqual({ action: 'adjust', quantity: 20, pricePerUnit: 40 });
  });

  it('refuses a currency it cannot equate', () => {
    expect(planPositionUpdate(etf, { amount: 20, currency: 'USD', averagePrice: 40 }).action).toBe('refuse');
  });

  it('refuses an asset outside the ledger', () => {
    expect(planPositionUpdate({ ...etf, type: 'cash' }, { amount: 20, currency: 'EUR', averagePrice: 40 }).action).toBe('refuse');
  });

  it('rounds the quantity to the broker precision', () => {
    const plan = planPositionUpdate(etf, { amount: 1.123456789123, currency: 'EUR', averagePrice: 40 });
    expect(plan).toEqual({ action: 'adjust', quantity: 1.12345679, pricePerUnit: 40 });
  });
});

describe('brokers', () => {
  it('sums Trading 212 cash: free, in pies and reserved for orders', () => {
    expect(t212CashOf({ cash: { availableToTrade: 100, inPies: 20, reservedForOrders: 5 } })).toBe(125);
    expect(t212CashOf({})).toBe(0);
  });

  it('sums eToro long unleveraged openings per instrument, weighting the open rate', () => {
    const { holdings, skipped } = aggregateEtoroPositions([
      { instrumentID: 1001, isBuy: true, leverage: 1, units: 2, openRate: 100 },
      { instrumentID: 1001, isBuy: true, leverage: 1, units: 2, openRate: 200 },
      { instrumentID: 2002, isBuy: true, leverage: 5, units: 1, openRate: 10 },
      { instrumentID: 3003, isBuy: false, leverage: 1, units: 1, openRate: 10 },
    ]);
    expect(holdings).toEqual([{ instrumentId: 1001, units: 4, averageOpenRate: 150 }]);
    expect(skipped.sort()).toEqual([2002, 3003]);
  });

  it('does not call skipped an instrument that also has a real holding', () => {
    const { holdings, skipped } = aggregateEtoroPositions([
      { instrumentID: 1001, isBuy: true, leverage: 1, units: 1, openRate: 100 },
      { instrumentID: 1001, isBuy: true, leverage: 2, units: 1, openRate: 100 },
    ]);
    expect(holdings).toHaveLength(1);
    expect(skipped).toEqual([]);
  });
});

describe('consent', () => {
  const now = new Date('2026-03-01T12:00:00Z');

  it('reads valid, expiring within fourteen days, and expired', () => {
    expect(consentStatus('2026-06-01T00:00:00Z', now)).toBe('valid');
    expect(consentStatus('2026-03-10T00:00:00Z', now)).toBe('expiring');
    expect(consentStatus('2026-02-28T00:00:00Z', now)).toBe('expired');
    expect(consentStatus('not a date', now)).toBe('expired');
  });

  it('asks for the bank maximum, capped at 180 days, 90 when the bank does not say', () => {
    const days = (iso: string) => Math.round((Date.parse(iso) - now.getTime()) / 86_400_000);
    expect(days(consentValidUntil(365 * 86_400, now))).toBe(180);
    expect(days(consentValidUntil(90 * 86_400, now))).toBe(90);
    expect(days(consentValidUntil(undefined, now))).toBe(90);
  });

  it('expires a pending authorisation after thirty minutes', () => {
    expect(isPendingAuthExpired(new Date(now.getTime() - 29 * 60_000), now)).toBe(false);
    expect(isPendingAuthExpired(new Date(now.getTime() - 31 * 60_000), now)).toBe(true);
  });
});

describe('t212PositionToItem', () => {
  const payload = {
    instrument: { ticker: 'ABCd_US_EQ', isin: 'US0000000001', name: 'Azienda Prova', currency: 'USD' },
    quantity: 4,
    averagePricePaid: 110,
    currentPrice: 125,
    walletImpact: { currency: 'EUR', totalCost: 400, currentValue: 460 },
  };

  it('values the position in the account money from the broker’s own wallet impact', () => {
    expect(t212PositionToItem(payload, 'EUR')).toMatchObject({
      sourceKey: 't212:pos:US0000000001',
      provider: 'trading212',
      kind: 'position',
      label: 'Azienda Prova (ABCd_US_EQ)',
      currency: 'EUR',
      amount: 4,
      averagePrice: 100,
      currentPrice: 115,
      isin: 'US0000000001',
      brokerTicker: 'ABCd_US_EQ',
      instrumentCurrency: 'USD',
    });
  });

  it('falls back to the instrument’s own money and prices when the broker sends no wallet impact', () => {
    const item = t212PositionToItem({ ...payload, walletImpact: undefined }, 'EUR');
    expect(item).toMatchObject({ currency: 'USD', averagePrice: 110, currentPrice: 125 });
  });

  it('keeps pence apart from pounds', () => {
    const item = t212PositionToItem({ ...payload, instrument: { ...payload.instrument, currency: 'GBp' }, walletImpact: undefined }, 'EUR');
    expect(item.currency).toBe('GBX');
  });
});

describe('planPriceUpdate', () => {
  const manual = { type: 'etf' as const, currency: 'EUR', currentPrice: 50, autoUpdatePrice: false };

  it('writes the broker’s price on an instrument the app does not price', () => {
    expect(planPriceUpdate(manual, { currency: 'EUR', currentPrice: 52.5 })).toEqual({ action: 'write', currentPrice: 52.5 });
  });

  it('never touches an instrument priced by the app', () => {
    expect(planPriceUpdate({ ...manual, autoUpdatePrice: true }, { currency: 'EUR', currentPrice: 52.5 }).action).toBe('none');
    expect(planPriceUpdate({ ...manual, autoUpdatePrice: undefined }, { currency: 'EUR', currentPrice: 52.5 }).action).toBe('none');
  });

  it('never converts a price into another money', () => {
    expect(planPriceUpdate(manual, { currency: 'USD', currentPrice: 52.5 }).action).toBe('none');
  });

  it('leaves an unchanged price alone', () => {
    expect(planPriceUpdate(manual, { currency: 'EUR', currentPrice: 50 }).action).toBe('none');
  });
});

describe('t212Reconciliation', () => {
  const pos = (amount: number, currentPrice: number) => ({ provider: 'trading212' as const, kind: 'position' as const, amount, currentPrice });

  it('agrees within a euro, ignoring cash', () => {
    const check = t212Reconciliation(1000.5, [pos(10, 60), pos(4, 100), { provider: 'trading212', kind: 'cash', amount: 300 }]);
    expect(check).toEqual({ sum: 1000, reported: 1000.5, agrees: true });
  });

  it('flags a gap the rounding does not explain', () => {
    expect(t212Reconciliation(1100, [pos(10, 60), pos(4, 100)])?.agrees).toBe(false);
  });

  it('has nothing to say without the broker’s total', () => {
    expect(t212Reconciliation(undefined, [pos(10, 60)])).toBeNull();
  });
});

describe('instruments created from a broker', () => {
  it('takes the type from the broker’s catalogue, else from the name', () => {
    expect(instrumentTypeFor('ETF', 'Qualsiasi')).toBe('etf');
    expect(instrumentTypeFor('STOCK', 'Fondo UCITS ETF')).toBe('stock');
    expect(instrumentTypeFor(undefined, 'Indice Mondo UCITS ETF Acc')).toBe('etf');
    expect(instrumentTypeFor(undefined, 'Azienda Prova')).toBe('stock');
  });

  it('drops the ticker the page appends to the name', () => {
    expect(instrumentNameOf('Azienda Prova (ABC_EQ)', 'ABC_EQ')).toBe('Azienda Prova');
    expect(instrumentNameOf('Azienda Prova')).toBe('Azienda Prova');
  });

  it('creates an empty instrument priced by the broker, in the broker’s money', () => {
    const data = brokerInstrumentFormData({ label: 'Azienda Prova (ABC_EQ)', currency: 'EUR', currentPrice: 115, isin: 'US0000000001', brokerTicker: 'ABC_EQ' }, 'stock');
    expect(data).toMatchObject({
      ticker: 'ABC_EQ',
      name: 'Azienda Prova',
      isin: 'US0000000001',
      type: 'stock',
      assetClass: 'equity',
      currency: 'EUR',
      quantity: 0,
      createdEmpty: true,
      currentPrice: 115,
      autoUpdatePrice: false,
    });
    expect(brokerInstrumentFormData({ label: 'Moneta', currency: 'EUR' }, 'crypto').assetClass).toBe('crypto');
  });
});

describe('psuHeadersFor', () => {
  const owner = { 'Psu-Ip-Address': '192.0.2.10', 'Psu-User-Agent': 'Browser di prova', 'Psu-Referer': undefined };

  it('sends what the owner’s request carries when the bank’s requirements are met', () => {
    expect(psuHeadersFor(['psu-ip-address', 'Psu-User-Agent'], owner)).toEqual({ 'Psu-Ip-Address': '192.0.2.10', 'Psu-User-Agent': 'Browser di prova' });
  });

  it('sends nothing when one required header is missing: all or none', () => {
    expect(psuHeadersFor(['Psu-Ip-Address', 'Psu-Geo-Location'], owner)).toEqual({});
  });

  it('sends nothing without the owner’s address', () => {
    expect(psuHeadersFor([], { 'Psu-User-Agent': 'Browser di prova' })).toEqual({});
  });
});

describe('eToro in euro, at eToro’s own EUR/USD', () => {
  // Dollars per euro: 1.0 on Monday 2 March, 1.5 on Friday 6 March; 1.25 today. Invented and round.
  const history = [
    { fromDate: '2026-03-06T00:00:00Z', close: 1.5 },
    { fromDate: '2026-03-02T00:00:00Z', close: 1 },
  ];

  it('reads the middle of eToro’s EUR/USD, or the one side it has', () => {
    expect(eurUsdMid({ bid: 1.2, ask: 1.3 })).toBeCloseTo(1.25);
    expect(eurUsdMid({ bid: 1.2 })).toBe(1.2);
    expect(eurUsdMid({})).toBeUndefined();
    expect(eurUsdMid(undefined)).toBeUndefined();
  });

  it('takes the close of the opening’s day, a weekend’s from Friday, nothing before the history', () => {
    expect(eurUsdOn(history, new Date('2026-03-02T12:00:00Z'))).toBe(1);
    expect(eurUsdOn(history, new Date('2026-03-07T12:00:00Z'))).toBe(1.5);
    expect(eurUsdOn(history, new Date('2020-01-01T12:00:00Z'))).toBeUndefined();
    expect(eurUsdOn(history, new Date('not a date'))).toBeUndefined();
  });

  it('costs each opening at its own day’s rate and values the holding at today’s', () => {
    const rates = new Map([
      [1001, { instrumentID: 1001, bid: 125, conversionRateBid: 1 }],
      [2002, { instrumentID: 2002, bid: 25, conversionRateBid: 1.25 }],
      [4004, { instrumentID: 4004, bid: 10, conversionRateBid: 1.1 }],
    ]);
    const { holdings, skipped, costAtTodayRate } = etoroHoldingsInEur(
      [
        // A dollar share bought twice: 200 USD at 1.0 and 300 USD at 1.5 → 400 EUR for 4 units.
        { instrumentID: 1001, isBuy: true, leverage: 1, units: 2, openRate: 100, openConversionRate: 1, openDateTime: '2026-03-02T15:00:00Z' },
        { instrumentID: 1001, isBuy: true, leverage: 1, units: 2, openRate: 150, openConversionRate: 1, openDateTime: '2026-03-07T10:00:00Z' },
        // Quoted in another money, opened before the history: 240 USD at today's 1.25 → 192 EUR.
        { instrumentID: 2002, isBuy: true, leverage: 1, units: 10, openRate: 20, openConversionRate: 1.2, openDateTime: '2020-01-01T10:00:00Z' },
        { instrumentID: 3003, isBuy: false, leverage: 1, units: 1, openRate: 10 },
        // No opening conversion, not a dollar instrument: the cost is unknown, never guessed.
        { instrumentID: 4004, isBuy: true, leverage: 1, units: 5, openRate: 10, openDateTime: '2026-03-02T15:00:00Z' },
      ],
      rates,
      1.25,
      history
    );
    expect(holdings).toEqual([
      { instrumentId: 1001, units: 4, averageCostEur: 100, priceEur: 100, usdQuoted: true },
      { instrumentId: 2002, units: 10, averageCostEur: 19.2, priceEur: 25, usdQuoted: false },
      { instrumentId: 4004, units: 5, averageCostEur: undefined, priceEur: 8.8, usdQuoted: false },
    ]);
    expect(skipped).toEqual([3003]);
    expect(costAtTodayRate).toBe(1);
  });

  it('converts the dollar credit to the cent', () => {
    expect(etoroCashInEur(1000, 1.25)).toBe(800);
    expect(etoroCashInEur(100, 1.2)).toBe(83.33);
  });

  it('names the types the app has', () => {
    expect(etoroTypeName(5)).toBe('STOCK');
    expect(etoroTypeName(6)).toBe('ETF');
    expect(etoroTypeName(10)).toBe('CRYPTO');
    expect(etoroTypeName(1)).toBeUndefined();
  });
});

describe('t212TotalCheck', () => {
  it('compares the declared total with cash + investments of the same summary', () => {
    expect(t212TotalCheck(700, 100, 600)).toEqual({ declared: 700, ours: 700, gap: 0 });
    expect(t212TotalCheck(720.5, 100, 600)).toEqual({ declared: 720.5, ours: 700, gap: 20.5 });
  });

  it('has nothing to say without both figures', () => {
    expect(t212TotalCheck(undefined, 100, 600)).toBeNull();
    expect(t212TotalCheck(700, 100, undefined)).toBeNull();
  });
});
