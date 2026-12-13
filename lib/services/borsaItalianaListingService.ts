/**
 * Borsa Italiana's instrument pages, fetched (2026-12-13): the price in euro of an ETF, an ETC or a
 * share by its ISIN. The reading is `parseBorsaItalianaListingPage` (lib/utils/borsaItalianaListingPage.ts);
 * here only the fetch. Used by the evening price job (`priceSource: 'borsaItaliana'`) and by the
 * Trade Republic import, which looks for the page of a holding Yahoo cannot price in euro.
 *
 * Failures degrade to `null`: a page that does not answer leaves the instrument's price as it was,
 * named among the job's failures.
 */
import { BORSA_ITALIANA_SEGMENTS, borsaItalianaListingUrl, type BorsaItalianaSegment } from '@/lib/utils/borsaItalianaListing';
import { parseBorsaItalianaListingPage, type BorsaItalianaListingQuote } from '@/lib/utils/borsaItalianaListingPage';

const TIMEOUT_MS = 20_000;

/** The page of `isin` in `segment`, read; null when it cannot be fetched or shows no price. */
export async function getBorsaItalianaListingQuote(
  isin: string,
  segment: BorsaItalianaSegment
): Promise<BorsaItalianaListingQuote | null> {
  const url = borsaItalianaListingUrl(isin, segment);
  if (!url) return null;
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const quote = parseBorsaItalianaListingPage(await response.text());
    return quote.price !== null ? quote : null;
  } catch (error) {
    console.warn(`[Borsa Italiana] ${isin} (${segment}):`, error instanceof Error ? error.message : error);
    return null;
  }
}

/** The first segment whose page prices `isin` — ETF, then ETC/ETN, then shares — or null. */
export async function findBorsaItalianaListing(
  isin: string
): Promise<(BorsaItalianaListingQuote & { segment: BorsaItalianaSegment }) | null> {
  for (const segment of BORSA_ITALIANA_SEGMENTS) {
    const quote = await getBorsaItalianaListingQuote(isin, segment);
    if (quote) return { ...quote, segment };
  }
  return null;
}
