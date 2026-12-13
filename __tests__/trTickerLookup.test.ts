import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { findTrPriceListing, type FindBorsaItalianaListing } from '@/lib/server/sync/trTickerLookup';

const noPage: FindBorsaItalianaListing = async () => null;
const findEurTicker = async (yahoo: never, isin: string) => (await findTrPriceListing(yahoo, isin, noPage)).ticker;

/**
 * The euro ticker of an ISIN, against a Yahoo stand-in: invented symbols and round prices.
 * `search` answers by query, `quote` by symbol; every call is recorded with its options.
 */
type Quote = { symbol: string; exchange?: string; currency?: string; regularMarketPrice?: number };
function fakeYahoo(searches: Record<string, object[]>, quotes: Quote[]) {
  const calls: { kind: string; arg: unknown; options: unknown }[] = [];
  const yahoo = {
    search: vi.fn(async (query: string, _q: unknown, options: unknown) => {
      calls.push({ kind: 'search', arg: query, options });
      return { quotes: searches[query] ?? [] };
    }),
    quote: vi.fn(async (symbols: string[], _q: unknown, options: unknown) => {
      calls.push({ kind: 'quote', arg: symbols, options });
      return quotes.filter((q) => symbols.includes(q.symbol));
    }),
  };
  return { yahoo: yahoo as never, calls };
}

describe('findTrPriceListing — Yahoo', () => {
  it('takes the euro listing the ISIN finds, reading Yahoo without its schema check', async () => {
    const { yahoo, calls } = fakeYahoo(
      { XX0000000001: [{ symbol: 'TEST.MI', exchange: 'MIL', quoteType: 'EQUITY', typeDisp: 'Equity' }] },
      [{ symbol: 'TEST.MI', exchange: 'MIL', currency: 'EUR', regularMarketPrice: 10 }]
    );
    expect(await findEurTicker(yahoo, 'XX0000000001')).toBe('TEST.MI');
    expect(calls.every((c) => (c.options as { validateResult?: boolean }).validateResult === false)).toBe(true);
  });

  it('drops a euro market quoting in dollars', async () => {
    const { yahoo } = fakeYahoo(
      { XX0000000002: [{ symbol: 'TEST.AS', exchange: 'AMS' }, { symbol: 'XX0000000002.SG', exchange: 'STU' }] },
      [
        { symbol: 'TEST.AS', exchange: 'AMS', currency: 'USD', regularMarketPrice: 10 },
        { symbol: 'XX0000000002.SG', exchange: 'STU', currency: 'EUR', regularMarketPrice: 9 },
      ]
    );
    expect(await findEurTicker(yahoo, 'XX0000000002')).toBe('XX0000000002.SG');
  });

  it('finds Xetra by the primary listing name, checked against its price in euro', async () => {
    const { yahoo } = fakeYahoo(
      {
        US0000000003: [{ symbol: 'TEST', exchange: 'NMS', quoteType: 'EQUITY', longname: 'Test, Inc.' }],
        'Test Inc': [
          { symbol: 'TEST', exchange: 'NMS' },
          { symbol: 'TST.DE', exchange: 'GER' },
          { symbol: 'OTHR.DE', exchange: 'GER' },
        ],
      },
      [
        { symbol: 'TEST', exchange: 'NMS', currency: 'USD', regularMarketPrice: 100 },
        { symbol: 'TST.DE', exchange: 'GER', currency: 'EUR', regularMarketPrice: 90 },
        { symbol: 'OTHR.DE', exchange: 'GER', currency: 'EUR', regularMarketPrice: 30 },
        { symbol: 'USDEUR=X', currency: 'EUR', regularMarketPrice: 0.9 },
      ]
    );
    expect(await findEurTicker(yahoo, 'US0000000003')).toBe('TST.DE');
  });

  it('answers null when no euro listing matches, never one by name alone', async () => {
    const { yahoo } = fakeYahoo(
      {
        US0000000004: [{ symbol: 'TEST', exchange: 'NMS', longname: 'Test' }],
        Test: [{ symbol: 'TST.F', exchange: 'FRA' }],
      },
      [
        { symbol: 'TEST', exchange: 'NMS', currency: 'USD', regularMarketPrice: 100 },
        { symbol: 'TST.F', exchange: 'FRA', currency: 'EUR', regularMarketPrice: 50 },
        { symbol: 'USDEUR=X', currency: 'EUR', regularMarketPrice: 0.9 },
      ]
    );
    expect(await findEurTicker(yahoo, 'US0000000004')).toBeNull();
    const { yahoo: empty } = fakeYahoo({}, []);
    expect(await findEurTicker(empty, 'US0000000005')).toBeNull();
  });
});

describe('findTrPriceListing — Borsa Italiana', () => {
  const usdPrimary = {
    searches: { US0000000006: [{ symbol: 'TEST', exchange: 'NMS', quoteType: 'EQUITY', longname: 'Test Inc' }] },
    quotes: [
      { symbol: 'TEST', exchange: 'NMS', currency: 'USD', regularMarketPrice: 100 },
      { symbol: 'USDEUR=X', currency: 'EUR', regularMarketPrice: 0.9 },
    ],
  };

  it('prices on Borsa Italiana what Yahoo finds only in dollars, keeping the Yahoo symbol', async () => {
    const { yahoo } = fakeYahoo(usdPrimary.searches, usdPrimary.quotes);
    const page = vi.fn<FindBorsaItalianaListing>(async () => ({ segment: 'azioni', price: 91 }));
    expect(await findTrPriceListing(yahoo, 'US0000000006', page)).toEqual({ ticker: 'TEST', borsaItaliana: { segment: 'azioni', price: 91 } });
    expect(page).toHaveBeenCalledWith('US0000000006');
  });

  it('refuses a page whose price is not the primary’s in euro (a line in another currency)', async () => {
    const { yahoo } = fakeYahoo(usdPrimary.searches, usdPrimary.quotes);
    expect(await findTrPriceListing(yahoo, 'US0000000006', async () => ({ segment: 'etf', price: 100 }))).toEqual({ ticker: null, borsaItaliana: null });
  });

  it('prices on Borsa Italiana what Yahoo does not find at all, with no ticker', async () => {
    const { yahoo } = fakeYahoo({}, []);
    expect(await findTrPriceListing(yahoo, 'IE0000000007', async () => ({ segment: 'etf', price: 25 }))).toEqual({
      ticker: null,
      borsaItaliana: { segment: 'etf', price: 25 },
    });
  });

  it('never asks Borsa Italiana for what Yahoo quotes in euro on a main market', async () => {
    const { yahoo } = fakeYahoo(
      { IT0000000008: [{ symbol: 'TEST.MI', exchange: 'MIL' }] },
      [{ symbol: 'TEST.MI', exchange: 'MIL', currency: 'EUR', regularMarketPrice: 10 }]
    );
    const page = vi.fn<FindBorsaItalianaListing>(async () => ({ segment: 'azioni', price: 10 }));
    expect(await findTrPriceListing(yahoo, 'IT0000000008', page)).toEqual({ ticker: 'TEST.MI', borsaItaliana: null });
    expect(page).not.toHaveBeenCalled();
  });
});
