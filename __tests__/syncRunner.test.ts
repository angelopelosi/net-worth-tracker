/**
 * `runSync` — the pass that reads every source and writes ONLY the bound assets.
 *
 * The invariants held here are the ones a wrong write would cost money to discover:
 *  - a broker read that FAILED never takes a holding to zero; a complete read that no longer lists
 *    a bound position does (it was sold out);
 *  - a source nobody bound is read and reported, never written;
 *  - an expired bank consent is not even called;
 *  - nothing comes from outside the APIs: a cash account outside the euro is refused, never
 *    converted; a broker price is written only on an instrument the app does not price itself;
 *  - «Sincronizza ora» passes the owner's request as PSU headers, the cron never does.
 * Figures are invented and round.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@/types/assets';
import type { ExternalItem, SyncState } from '@/types/sync';

vi.mock('server-only', () => ({}));

const update = vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined);
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: { collection: () => ({ doc: (id: string) => ({ update: (patch: unknown) => update(id, patch) }) }) },
}));

let assets: Asset[] = [];
vi.mock('@/lib/server/assetAdminRepository', () => ({ getUserAssetsAdmin: async () => assets }));

const createAssetTransaction = vi.fn<(...args: unknown[]) => Promise<object>>(async () => ({}));
vi.mock('@/lib/server/assetTransactionUseCase', () => ({
  createAssetTransaction: (...args: unknown[]) => createAssetTransaction(...args),
  TradeUseCaseError: class TradeUseCaseError extends Error {
    status = 409;
    userMessage = 'x';
  },
}));
vi.mock('@/lib/utils/assetTransactionUtils', () => ({ LedgerValidationError: class LedgerValidationError extends Error {} }));
vi.mock('@/lib/services/dashboardOverviewInvalidation.server', () => ({ invalidateDashboardOverviewSummaryServer: async () => undefined }));

const getBalances = vi.fn();
const listAspsps = vi.fn();
vi.mock('@/lib/server/sync/enableBanking', () => ({
  getBalances: (uid: string, headers?: Record<string, string>) => getBalances(uid, headers),
  listAspsps: (country: string) => listAspsps(country),
  isEnableBankingConfigured: () => true,
  EnableBankingError: class EnableBankingError extends Error {
    status = 500;
  },
}));

let t212: () => Promise<ExternalItem[]> = async () => [];
let t212Invested: number | undefined;
let t212Total: number | undefined;
let etoro: () => Promise<{ items: ExternalItem[]; skippedLabels: string[] }> = async () => ({ items: [], skippedLabels: [] });
vi.mock('@/lib/server/sync/brokers', () => ({
  isTrading212Configured: () => true,
  isEtoroConfigured: () => true,
  readTrading212: async () => {
    const items = await t212();
    const cash = items.filter((i) => i.kind === 'cash').reduce((sum, i) => sum + i.amount, 0);
    return { items, accountCurrency: 'EUR', investmentsValue: t212Invested, cash, totalValue: t212Total };
  },
  readEtoro: async () => ({ eurUsd: 1.25, costAtTodayRate: 0, ...(await etoro()) }),
}));

let state: SyncState;
const saved: Array<Partial<SyncState>> = [];
vi.mock('@/lib/server/sync/syncStore', () => ({
  readSyncState: async () => state,
  updateSyncState: async (_owner: string, mutate: (s: SyncState) => Partial<SyncState>) => {
    const patch = mutate(state);
    saved.push(patch);
    return { ...state, ...patch };
  },
}));

const { runSync } = await import('@/lib/server/sync/syncRunner');

function asset(fields: Partial<Asset> & Pick<Asset, 'id' | 'type' | 'quantity'>): Asset {
  return { userId: 'owner', ticker: '', name: fields.id, assetClass: fields.type === 'cash' ? 'cash' : 'equity', currency: 'EUR', currentPrice: 1, lastPriceUpdate: new Date(), createdAt: new Date(), updatedAt: new Date(), ...fields } as Asset;
}

const FUTURE = '2099-01-01T00:00:00Z';

beforeEach(() => {
  update.mockClear();
  createAssetTransaction.mockClear();
  getBalances.mockReset();
  listAspsps.mockReset();
  listAspsps.mockResolvedValue([{ name: 'Banca Prova', country: 'IT', required_psu_headers: ['Psu-Ip-Address', 'Psu-User-Agent'] }]);
  saved.length = 0;
  assets = [];
  t212 = async () => [];
  t212Invested = undefined;
  t212Total = undefined;
  etoro = async () => ({ items: [], skippedLabels: [] });
  state = { userId: 'owner', bankSessions: [], bindings: [], externalItems: [], updatedAt: new Date() };
});

describe('runSync — banks', () => {
  it('writes the booked balance on the bound account and only reports the unbound one', async () => {
    state.bankSessions = [
      { sessionId: 's1', aspspName: 'Banca Prova', aspspCountry: 'IT', validUntil: FUTURE, createdAt: new Date(), accounts: [
        { uid: 'a1', name: 'Conto', currency: 'EUR' },
        { uid: 'a2', name: 'Deposito', currency: 'EUR' },
      ] },
    ];
    state.bindings = [{ sourceKey: 'eb:a1', assetId: 'cash1', kind: 'cash', createdAt: new Date() }];
    assets = [asset({ id: 'cash1', type: 'cash', quantity: 1000 })];
    getBalances.mockImplementation(async (uid: string) => ({ balances: [{ balance_amount: { amount: uid === 'a1' ? '1500.00' : '200.00', currency: 'EUR' }, balance_type: 'CLBD' }] }));

    const report = await runSync('owner', 'manual');

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe('cash1');
    expect(update.mock.calls[0][1]).toMatchObject({ quantity: 1500 });
    expect(report.results.find((r) => r.sourceKey === 'eb:a1')?.status).toBe('updated');
    expect(report.results.find((r) => r.sourceKey === 'eb:a2')?.status).toBe('unbound');
  });

  it('does not call a bank whose consent expired', async () => {
    state.bankSessions = [{ sessionId: 's1', aspspName: 'Banca Prova', aspspCountry: 'IT', validUntil: '2020-01-01T00:00:00Z', createdAt: new Date(), accounts: [{ uid: 'a1', name: 'Conto', currency: 'EUR' }] }];
    state.bindings = [{ sourceKey: 'eb:a1', assetId: 'cash1', kind: 'cash', createdAt: new Date() }];
    assets = [asset({ id: 'cash1', type: 'cash', quantity: 1000 })];

    const report = await runSync('owner', 'cron');

    expect(getBalances).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(report.results.find((r) => r.sourceKey === 'eb:a1')?.status).toBe('expired');
  });

  describe('PSU headers', () => {
    const session = () => ({ sessionId: 's1', aspspName: 'Banca Prova', aspspCountry: 'IT', validUntil: FUTURE, createdAt: new Date(), accounts: [{ uid: 'a1', name: 'Conto', currency: 'EUR' }] });
    const owner = { 'Psu-Ip-Address': '192.0.2.10', 'Psu-User-Agent': 'Browser di prova', 'Psu-Accept-language': 'it-IT' };

    beforeEach(() => {
      state.bankSessions = [session()];
      getBalances.mockResolvedValue({ balances: [{ balance_amount: { amount: '100.00', currency: 'EUR' }, balance_type: 'CLBD' }] });
    });

    it('sends the owner’s request to the bank on «Sincronizza ora»', async () => {
      await runSync('owner', 'manual', { psu: owner });
      expect(getBalances).toHaveBeenCalledWith('a1', owner);
    });

    it('sends none from the cron, which is an unattended read', async () => {
      await runSync('owner', 'cron');
      expect(listAspsps).not.toHaveBeenCalled();
      expect(getBalances).toHaveBeenCalledWith('a1', {});
    });

    it('sends none when the bank requires one the app cannot supply', async () => {
      listAspsps.mockResolvedValue([{ name: 'Banca Prova', country: 'IT', required_psu_headers: ['Psu-Ip-Address', 'Psu-Geo-Location'] }]);
      await runSync('owner', 'manual', { psu: owner });
      expect(getBalances).toHaveBeenCalledWith('a1', {});
    });

    it('sends none when the bank list could not be read, and still reads the balance', async () => {
      listAspsps.mockRejectedValue(new Error('down'));
      const report = await runSync('owner', 'manual', { psu: owner });
      expect(getBalances).toHaveBeenCalledWith('a1', {});
      expect(report.results.find((r) => r.sourceKey === 'eb:a1')?.status).toBe('unbound');
    });
  });
});

describe('runSync — brokers', () => {
  const position = (amount: number): ExternalItem => ({ sourceKey: 't212:pos:IE00TEST0001', provider: 'trading212', kind: 'position', label: 'ETF Prova', currency: 'EUR', amount, averagePrice: 50 });

  it('adjusts a bound instrument to the broker quantity, with the broker price as PMC', async () => {
    state.bindings = [{ sourceKey: 't212:pos:IE00TEST0001', assetId: 'etf1', kind: 'position', createdAt: new Date() }];
    assets = [asset({ id: 'etf1', type: 'etf', quantity: 10, averageCost: 40 })];
    t212 = async () => [position(12)];

    await runSync('owner', 'manual');

    expect(createAssetTransaction).toHaveBeenCalledTimes(1);
    expect(createAssetTransaction.mock.calls[0][1]).toMatchObject({ assetId: 'etf1', type: 'adjustment', quantity: 12, pricePerUnit: 50 });
  });

  it('NEVER zeroes a holding when the broker read failed', async () => {
    state.bindings = [{ sourceKey: 't212:pos:IE00TEST0001', assetId: 'etf1', kind: 'position', createdAt: new Date() }];
    assets = [asset({ id: 'etf1', type: 'etf', quantity: 10 })];
    t212 = async () => {
      throw new Error('Trading 212: HTTP 503');
    };

    const report = await runSync('owner', 'cron');

    expect(createAssetTransaction).not.toHaveBeenCalled();
    expect(report.results.some((r) => r.sourceKey === 't212' && r.status === 'error')).toBe(true);
  });

  it('takes a bound holding to zero when a complete read no longer lists it', async () => {
    state.bindings = [{ sourceKey: 't212:pos:IE00TEST0001', assetId: 'etf1', kind: 'position', createdAt: new Date() }];
    assets = [asset({ id: 'etf1', type: 'etf', quantity: 10, averageCost: 40 })];
    t212 = async () => [{ sourceKey: 't212:cash', provider: 'trading212', kind: 'cash', label: 'cash', currency: 'EUR', amount: 100 }];

    await runSync('owner', 'manual');

    expect(createAssetTransaction.mock.calls[0][1]).toMatchObject({ assetId: 'etf1', type: 'adjustment', quantity: 0, pricePerUnit: 40 });
  });

  it('writes an eToro position in euro and names eToro’s rate in the report', async () => {
    state.bindings = [{ sourceKey: 'etoro:pos:1001', assetId: 'st1', kind: 'position', createdAt: new Date() }];
    assets = [asset({ id: 'st1', type: 'stock', quantity: 0 })];
    etoro = async () => ({ items: [{ sourceKey: 'etoro:pos:1001', provider: 'etoro', kind: 'position', label: 'Prova', currency: 'EUR', amount: 4, averagePrice: 100 }], skippedLabels: [] });

    const report = await runSync('owner', 'manual');

    expect(createAssetTransaction.mock.calls[0][1]).toMatchObject({ assetId: 'st1', quantity: 4, pricePerUnit: 100 });
    expect(report.results.find((r) => r.sourceKey === 'etoro:cambio')?.detail).toMatch(/EUR\/USD di eToro, 1,2500/);
  });

  it('refuses an eToro position bound to an instrument kept in dollars', async () => {
    state.bindings = [{ sourceKey: 'etoro:pos:1001', assetId: 'st1', kind: 'position', createdAt: new Date() }];
    assets = [asset({ id: 'st1', type: 'stock', quantity: 0, currency: 'USD' })];
    etoro = async () => ({ items: [{ sourceKey: 'etoro:pos:1001', provider: 'etoro', kind: 'position', label: 'Prova', currency: 'EUR', amount: 4, averagePrice: 100 }], skippedLabels: [] });

    const report = await runSync('owner', 'manual');

    expect(createAssetTransaction).not.toHaveBeenCalled();
    expect(report.results.find((r) => r.sourceKey === 'etoro:pos:1001')?.status).toBe('error');
  });

  it('refuses a dollar cash account instead of converting it with a rate from outside', async () => {
    state.bindings = [{ sourceKey: 'etoro:cash', assetId: 'usd1', kind: 'cash', createdAt: new Date() }];
    assets = [asset({ id: 'usd1', type: 'cash', quantity: 100, currency: 'USD' })];
    etoro = async () => ({ items: [{ sourceKey: 'etoro:cash', provider: 'etoro', kind: 'cash', label: 'eToro', currency: 'USD', amount: 150 }], skippedLabels: [] });

    const report = await runSync('owner', 'manual');

    expect(update).not.toHaveBeenCalled();
    const row = report.results.find((r) => r.sourceKey === 'etoro:cash');
    expect(row?.status).toBe('error');
    expect(row?.detail).toMatch(/fonte esterna/);
  });

  it('writes the broker’s value per unit on an instrument the app does not price itself', async () => {
    state.bindings = [{ sourceKey: 't212:pos:IE00TEST0001', assetId: 'etf1', kind: 'position', createdAt: new Date() }];
    assets = [asset({ id: 'etf1', type: 'etf', quantity: 12, averageCost: 50, currentPrice: 50, autoUpdatePrice: false })];
    t212 = async () => [{ ...position(12), currentPrice: 55 }];

    const report = await runSync('owner', 'manual');

    expect(createAssetTransaction).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][1]).toMatchObject({ currentPrice: 55 });
    expect(report.results.find((r) => r.sourceKey === 't212:pos:IE00TEST0001')?.status).toBe('updated');
  });

  it('leaves the price of an instrument the app prices itself', async () => {
    state.bindings = [{ sourceKey: 't212:pos:IE00TEST0001', assetId: 'etf1', kind: 'position', createdAt: new Date() }];
    assets = [asset({ id: 'etf1', type: 'etf', quantity: 12, averageCost: 50, currentPrice: 50 })];
    t212 = async () => [{ ...position(12), currentPrice: 55 }];

    const report = await runSync('owner', 'manual');

    expect(update).not.toHaveBeenCalled();
    expect(report.results.find((r) => r.sourceKey === 't212:pos:IE00TEST0001')?.status).toBe('unchanged');
  });

  it('shows the broker’s declared total and any gap from cash + investments, writing nothing', async () => {
    t212 = async () => [{ sourceKey: 't212:cash', provider: 'trading212', kind: 'cash', label: 'cash', currency: 'EUR', amount: 100 }];
    t212Invested = 600;
    t212Total = 700;
    let report = await runSync('owner', 'manual');
    expect(report.results.find((r) => r.sourceKey === 't212:totale')?.detail).toBe('Totale dichiarato 700,00 EUR = liquidità + investimenti.');

    t212Total = 720;
    report = await runSync('owner', 'manual');
    const row = report.results.find((r) => r.sourceKey === 't212:totale');
    expect(row?.status).toBe('unchanged');
    expect(row?.detail).toMatch(/differenza 20,00 EUR/);
    expect(update).not.toHaveBeenCalled();
  });

  it('checks the positions against the broker’s own invested total', async () => {
    t212 = async () => [{ ...position(10), currentPrice: 60 }];
    t212Invested = 600;
    let report = await runSync('owner', 'manual');
    expect(report.results.find((r) => r.sourceKey === 't212:riscontro')?.status).toBe('unchanged');

    t212Invested = 700;
    report = await runSync('owner', 'manual');
    const check = report.results.find((r) => r.sourceKey === 't212:riscontro');
    expect(check?.status).toBe('error');
    expect(check?.detail).toMatch(/700,00 EUR/);
  });

  it('keeps what a failed provider showed last time, for the page to bind', async () => {
    state.externalItems = [position(10)];
    t212 = async () => {
      throw new Error('down');
    };

    await runSync('owner', 'cron');

    expect(saved.at(-1)?.externalItems).toEqual([position(10)]);
  });
});
