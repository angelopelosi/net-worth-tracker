/**
 * The «Trade Republic — importa l'export» panel: a file becomes a preview (positions, the euro
 * ticker to confirm, the Cashflow rows by category, what is left out), and nothing is written until
 * the owner confirms. Invented figures.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TrPreview } from '@/lib/services/tradeRepublicImportService';

vi.mock('@/lib/firebase/config', () => ({ auth: { currentUser: null }, db: {} }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/services/expenseImportService', () => ({ deleteExpensesByImportBatch: vi.fn() }));

const prepareTrImport = vi.fn();
const runTrImport = vi.fn();
vi.mock('@/lib/services/tradeRepublicImportService', async (original) => ({
  ...(await original<typeof import('@/lib/services/tradeRepublicImportService')>()),
  prepareTrImport: (...args: unknown[]) => prepareTrImport(...args),
  runTrImport: (...args: unknown[]) => runTrImport(...args),
  trImportTotal: () => 3,
}));

import { TradeRepublicImport } from '@/components/sync/TradeRepublicImport';

const preview: TrPreview = {
  investments: {
    instruments: [
      {
        isin: 'IE00TEST0001',
        name: 'Mondo Prova (Acc)',
        kind: 'etf',
        assetClass: 'equity',
        quantity: 2,
        investedEur: 200,
        lastPriceEur: 105,
        zeroValue: false,
        ops: [],
        newOps: [
          { trId: 'a', date: '2026-01-05', type: 'buy', quantity: 1, pricePerUnit: 100, label: 'x' },
          { trId: 'b', date: '2026-02-05', type: 'buy', quantity: 1, pricePerUnit: 100, label: 'x' },
        ],
      },
    ],
    closedCount: 3,
  },
  targets: { IE00TEST0001: { status: 'new' } },
  tickers: { IE00TEST0001: 'TEST.DE' },
  borsaItaliana: {},
  cashflow: { rows: [], alreadyImported: 0, moneyMoved: { count: 1, totalEur: 500 }, dividendsSkipped: 2 },
  expensePlan: {
    validRows: [{ line: 1, date: new Date(2026, 2, 1, 12), amount: 40, type: 'fixed', categoryName: 'Spesa alimentare', currency: 'EUR' }],
    errors: [],
    categoriesToCreate: [],
    subCategoriesToCreate: [],
    notices: [],
    summary: { validCount: 1, skippedCount: 0, newCategoriesCount: 0, totalIncome: 0, totalExpense: 40 },
  },
  categories: [],
  dateFrom: '2026-01-05',
  dateTo: '2026-03-01',
};

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TradeRepublicImport ownerId="owner-1" assets={[]} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  prepareTrImport.mockReset();
  runTrImport.mockReset();
  prepareTrImport.mockResolvedValue(preview);
  runTrImport.mockResolvedValue({ instrumentsCreated: 1, instrumentsRepriced: 0, opsWritten: 2, cashflowRows: 1, importBatchId: 'batch-1', failures: [] });
});

describe('TradeRepublicImport', () => {
  it('says where the export is in the Trade Republic app', () => {
    renderPanel();
    expect(screen.getByText('Profilo → Estratti conto → Esportazione transazioni')).toBeTruthy();
  });

  it('shows a preview of what the file becomes, and writes only after a confirmation', async () => {
    renderPanel();
    const file = new File(['csv'], 'export.csv', { type: 'text/csv' });
    fireEvent.change(screen.getByLabelText('File CSV di Trade Republic'), { target: { files: [file] } });

    expect(await screen.findByText('Mondo Prova (Acc)')).toBeTruthy();
    expect((screen.getByLabelText('Ticker Yahoo di Mondo Prova (Acc)') as HTMLInputElement).value).toBe('TEST.DE');
    expect(screen.getByText('nuovo · 2 operazioni')).toBeTruthy();
    expect(screen.getByText(/Spesa alimentare/)).toBeTruthy();
    expect(screen.getByText(/1 ricariche verso broker o exchange/)).toBeTruthy();
    expect(runTrImport).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Ticker Yahoo di Mondo Prova (Acc)'), { target: { value: 'TEST.MI' } });
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }));
    expect(screen.getByText('Registro 2 operazioni e 1 riga di Cashflow?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Conferma' }));

    await waitFor(() => expect(runTrImport).toHaveBeenCalledTimes(1));
    expect(runTrImport.mock.calls[0][2]).toEqual({ IE00TEST0001: 'TEST.MI' });
    expect(await screen.findByText(/Creati 1 strumenti, registrate 2 operazioni/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Annulla le righe del Cashflow' })).toBeTruthy();
  });

  it('names Borsa Italiana as the source of a holding priced on its page, with today’s price and the page', async () => {
    prepareTrImport.mockResolvedValue({ ...preview, tickers: { IE00TEST0001: 'TEST.L' }, borsaItaliana: { IE00TEST0001: { segment: 'etf', price: 110 } } });
    renderPanel();
    fireEvent.change(screen.getByLabelText('File CSV di Trade Republic'), { target: { files: [new File(['csv'], 'export.csv')] } });

    expect(await screen.findByText('Borsa Italiana')).toBeTruthy();
    expect(screen.queryByLabelText('Ticker Yahoo di Mondo Prova (Acc)')).toBeNull();
    expect(screen.getByText(/oggi 110,00/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Pagina di Mondo Prova (Acc) su Borsa Italiana' }).getAttribute('href')).toBe(
      'https://www.borsaitaliana.it/borsa/etf/scheda/IE00TEST0001.html?lang=it'
    );
  });

  it('links the price of an instrument an earlier import left without one, and says so before writing', async () => {
    const instrument = { ...preview.investments.instruments[0], newOps: [] };
    prepareTrImport.mockResolvedValue({
      ...preview,
      investments: { ...preview.investments, instruments: [instrument] },
      targets: { IE00TEST0001: { status: 'existing', assetId: 'asset-1', reprice: true } },
      tickers: { IE00TEST0001: 'TEST.L' },
      borsaItaliana: { IE00TEST0001: { segment: 'etf', price: 110 } },
      expensePlan: { ...preview.expensePlan, validRows: [] },
    });
    runTrImport.mockResolvedValue({ instrumentsCreated: 0, instrumentsRepriced: 1, opsWritten: 0, cashflowRows: 0, failures: [] });
    renderPanel();
    fireEvent.change(screen.getByLabelText('File CSV di Trade Republic'), { target: { files: [new File(['csv'], 'export.csv')] } });

    expect(await screen.findByText('collego il prezzo')).toBeTruthy();
    expect(screen.getByText('Borsa Italiana')).toBeTruthy();
    expect(screen.queryByText(/Niente di nuovo da importare/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }));
    expect(screen.getByText(/Registro 0 operazioni e 0 righe di Cashflow, e collego il prezzo di 1 titolo già importato\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Conferma' }));
    expect(await screen.findByText(/Collegato il prezzo di 1 titolo già importato: ora si aggiorna da solo/)).toBeTruthy();
  });

  it('has nothing to do when an earlier import already linked every price', async () => {
    const instrument = { ...preview.investments.instruments[0], newOps: [] };
    prepareTrImport.mockResolvedValue({
      ...preview,
      investments: { ...preview.investments, instruments: [instrument] },
      targets: { IE00TEST0001: { status: 'existing', assetId: 'asset-1', reprice: false } },
      expensePlan: { ...preview.expensePlan, validRows: [] },
    });
    renderPanel();
    fireEvent.change(screen.getByLabelText('File CSV di Trade Republic'), { target: { files: [new File(['csv'], 'export.csv')] } });
    expect(await screen.findByText(/Niente di nuovo da importare/)).toBeTruthy();
    expect(screen.queryByText('collego il prezzo')).toBeNull();
  });
});
