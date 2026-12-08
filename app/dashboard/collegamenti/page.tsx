'use client';

/**
 * Collegamenti — the bank and broker synchronisation (2026-12-08): Enable Banking for the bank
 * balances, the Trading 212 and eToro read APIs for the brokers' cash and positions, a daily cron
 * (`/api/cron/sync-accounts`) that writes the bound assets. The rules: doc/guide/collegamenti.md.
 *
 * `Suspense`: the view reads `useSearchParams` (the bank's redirect lands here with `?esito=`).
 */

import { Suspense } from 'react';
import { PageContainer } from '@/components/layout/PageContainer';
import { PageHeader } from '@/components/layout/PageHeader';
import { CollegamentiView } from '@/components/sync/CollegamentiView';

export default function CollegamentiPage() {
  return (
    <PageContainer>
      <PageHeader label="Account" title="Collegamenti" description="Banche e broker che aggiornano da soli saldi e posizioni" />
      <Suspense fallback={<p className="text-[13px] text-muted-foreground">Leggo i collegamenti…</p>}>
        <CollegamentiView />
      </Suspense>
    </PageContainer>
  );
}
