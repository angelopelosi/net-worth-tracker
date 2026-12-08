/**
 * «Collegamenti» (components/sync/CollegamentiView.tsx) drawn from a stored state: a bank consent with
 * two accounts (one bound), a broker position with a suggested instrument by ISIN, the last run's
 * report; then the demo's refusal. The API is mocked at `authenticatedFetch`; figures are invented.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SyncStateResponse } from '@/types/sync';

const { state } = vi.hoisted(() => ({ state: { demo: false, response: null as unknown } }));

vi.mock('@/lib/firebase/config', () => ({ auth: { currentUser: null }, db: {} }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/contexts/ActiveAccountContext', () => ({ useActiveAccount: () => ({ ownerId: 'owner-1' }) }));
vi.mock('@/lib/hooks/useDemoMode', () => ({ useDemoMode: () => state.demo }));
vi.mock('@/lib/services/assetService', () => ({ createAsset: vi.fn() }));
vi.mock('@/lib/hooks/useAssets', () => ({
  useAssets: () => ({
    data: [
      { id: 'cash-1', name: 'Conto principale', type: 'cash', currency: 'EUR', quantity: 1000 },
      { id: 'etf-1', name: 'ETF Mondo', type: 'etf', currency: 'EUR', quantity: 10, isin: 'IE00TEST0001' },
    ],
    isLoading: false,
  }),
}));
vi.mock('@/lib/utils/authFetch', () => ({
  authenticatedFetch: async (url: string) =>
    new Response(JSON.stringify(url.startsWith('/api/sync/state') ? state.response : { banks: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
}));

import { CollegamentiView } from '@/components/sync/CollegamentiView';

const stored: SyncStateResponse = {
  providers: { enablebanking: true, trading212: true, etoro: false },
  state: {
    userId: 'owner-1',
    updatedAt: new Date('2026-03-01T12:00:00Z'),
    bankSessions: [
      {
        sessionId: 's1',
        aspspName: 'Banca Prova',
        aspspCountry: 'IT',
        validUntil: '2099-01-01T00:00:00Z',
        createdAt: new Date('2026-03-01T12:00:00Z'),
        accounts: [
          { uid: 'a1', name: 'Conto', currency: 'EUR', ibanMasked: 'IT•• … 1234' },
          { uid: 'a2', name: 'Deposito', currency: 'EUR' },
        ],
      },
    ],
    bindings: [{ sourceKey: 'eb:a1', assetId: 'cash-1', kind: 'cash', createdAt: new Date('2026-03-01T12:00:00Z') }],
    externalItems: [
      { sourceKey: 'eb:a1', provider: 'enablebanking', kind: 'cash', label: 'Banca Prova — Conto', currency: 'EUR', amount: 1500 },
      { sourceKey: 't212:pos:IE00TEST0001', provider: 'trading212', kind: 'position', label: 'ETF Prova (ABC_EQ)', currency: 'EUR', amount: 12, averagePrice: 50, isin: 'IE00TEST0001' },
      {
        sourceKey: 't212:pos:US0000000001',
        provider: 'trading212',
        kind: 'position',
        label: 'Azienda Prova (XYZ_US_EQ)',
        currency: 'EUR',
        amount: 4,
        averagePrice: 100,
        currentPrice: 115,
        isin: 'US0000000001',
        brokerTicker: 'XYZ_US_EQ',
        instrumentCurrency: 'USD',
      },
    ],
    lastRun: {
      at: new Date('2026-03-01T17:10:00Z'),
      trigger: 'cron',
      results: [
        { sourceKey: 'eb:a1', label: 'Banca Prova — Conto', status: 'updated', detail: '«Conto principale»: 1.000,00 EUR → 1.500,00 EUR.' },
        { sourceKey: 't212:pos:IE00TEST0001', label: 'ETF Prova (ABC_EQ)', status: 'unbound' },
        { sourceKey: 't212:totale', label: 'Trading 212 — totale dichiarato', status: 'info', detail: 'Totale dichiarato 700,00 EUR = liquidità + investimenti.' },
      ],
    },
  },
};

function renderView() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CollegamentiView />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  state.demo = false;
  state.response = JSON.parse(JSON.stringify(stored));
});

describe('CollegamentiView', () => {
  it('draws the last run, the bank consent and the sources to bind', async () => {
    renderView();

    expect(await screen.findByText('Banca Prova')).toBeTruthy();
    expect(screen.getByText(/1 aggiornati · 1 da abbinare|1 aggiornato · 1 da abbinare|1 aggiornato/)).toBeTruthy();
    expect(screen.getByText(/valido fino al/)).toBeTruthy();
    // The bound account names its asset; the unbound one offers «Crea conto».
    expect(screen.getByRole('combobox', { name: /Asset abbinato a Banca Prova — Conto IT•• … 1234/ }).textContent).toContain('Conto principale');
    expect(screen.getAllByRole('button', { name: /Crea conto/ })).toHaveLength(1);
    // The broker position suggests the instrument with the same ISIN.
    expect(screen.getByRole('button', { name: 'Abbina «ETF Mondo»' })).toBeTruthy();
    // A check is always shown, with its words.
    expect(screen.getByText(/Totale dichiarato 700,00 EUR = liquidità \+ investimenti\./)).toBeTruthy();
    // A position is read with the broker's own figures, in the account money.
    expect(screen.getByText(/^4 quote · costo medio 100,00 € · valore 460,00 € · quotato in USD · US0000000001$/)).toBeTruthy();
  });

  it('offers to create only the positions no instrument holds yet, after a confirmation', async () => {
    renderView();
    // The ETF with a matching ISIN is offered «Abbina», not created again: one to create.
    const bulk = await screen.findByRole('button', { name: 'Crea e abbina tutti (1)' });
    fireEvent.click(bulk);
    expect(screen.getByText('Creo 1 strumento in Patrimonio e lo abbino?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Annulla' }));
    expect(screen.getByRole('button', { name: 'Crea e abbina tutti (1)' })).toBeTruthy();
  });

  it('names a provider without keys by its variables', async () => {
    renderView();
    const tile = (await screen.findByText('eToro')).closest('li') as HTMLElement;
    expect(within(tile).getByText(/ETORO_API_KEY, ETORO_USER_KEY/)).toBeTruthy();
  });

  it('says the page is closed on the demo account', () => {
    state.demo = true;
    renderView();
    expect(screen.getByText(/non sono disponibili nell’account demo/)).toBeTruthy();
  });
});
