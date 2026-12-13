/**
 * assetService.setAssetPriceSource (2026-12-13): the Trade Republic import links the price of an
 * instrument it created without a source. It writes ONLY the source's fields — never `averageCost`,
 * `taxRate` or `displayTicker`, which `updateAsset`/`updateAssetMetadata` clear when a partial payload
 * leaves them out (a ledger instrument's PMC would go). Mutation that turns it red: route it through
 * `updateAsset`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateDoc } = vi.hoisted(() => ({ updateDoc: vi.fn(async () => undefined) }));

vi.mock('@/lib/firebase/config', () => ({ auth: { currentUser: null }, db: {} }));
vi.mock('@/lib/utils/authFetch', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('@/lib/services/dashboardOverviewInvalidation', () => ({ invalidateDashboardOverviewSummary: vi.fn(async () => undefined) }));
vi.mock('firebase/firestore', async (original) => ({
  ...(await original<typeof import('firebase/firestore')>()),
  doc: (_db: unknown, _name: string, id: string) => id,
  getDoc: async () => ({ data: () => ({ userId: 'u-1' }) }),
  updateDoc,
}));

import { setAssetPriceSource } from '@/lib/services/assetService';

type Payload = Record<string, unknown>;
const written = (): Payload => (updateDoc.mock.calls[0] as unknown as [string, Payload])[1];
const isDelete = (value: unknown) => !!value && typeof value === 'object' && (value as { _methodName?: string })._methodName === 'deleteField';

describe('setAssetPriceSource', () => {
  beforeEach(() => updateDoc.mockClear());

  it('puts an instrument on Borsa Italiana’s page with today’s price, touching nothing else', async () => {
    await setAssetPriceSource('a-1', { kind: 'borsaItaliana', ticker: 'TEST.L', segment: 'etf', price: 110 });
    expect(updateDoc).toHaveBeenCalledTimes(1);
    const payload = written();
    expect(payload).toMatchObject({ ticker: 'TEST.L', autoUpdatePrice: true, priceSource: 'borsaItaliana', borsaItalianaSegment: 'etf', currentPrice: 110 });
    expect(isDelete(payload.quoteCurrencyMismatch)).toBe(true);
    for (const kept of ['averageCost', 'taxRate', 'displayTicker', 'quantity', 'currency']) expect(payload).not.toHaveProperty(kept);
  });

  it('puts an instrument on a Yahoo ticker, taking any Borsa Italiana source away', async () => {
    await setAssetPriceSource('a-1', { kind: 'yahoo', ticker: 'TEST.DE' });
    const payload = written();
    expect(payload).toMatchObject({ ticker: 'TEST.DE', autoUpdatePrice: true });
    expect(isDelete(payload.priceSource)).toBe(true);
    expect(isDelete(payload.borsaItalianaSegment)).toBe(true);
    expect(payload).not.toHaveProperty('currentPrice');
    expect(payload).not.toHaveProperty('averageCost');
  });
});
