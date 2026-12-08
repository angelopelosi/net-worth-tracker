import { describe, expect, it } from 'vitest';
import {
  aggregateEtoroPositions,
  canBind,
  consentStatus,
  consentValidUntil,
  isPendingAuthExpired,
  maskIban,
  normalizeCurrencyCode,
  pickBalance,
  planCashUpdate,
  planPositionUpdate,
  sameMoneyFactor,
  sourceKindOf,
  t212CashOf,
  t212PositionKey,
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
