import * as cheerio from 'cheerio';
import { parseBorsaItalianaTradeTime } from '@/lib/utils/borsaItalianaListing';

/**
 * Borsa Italiana's instrument page read for its price (2026-12-13; doc in
 * lib/utils/borsaItalianaListing.ts). Apart from the URL and the segments, so that cheerio never
 * reaches a page bundle that only links to Borsa Italiana.
 */

/** «1.234,56» → 1234.56; NaN when it is no number. */
function parseItalianNumber(text: string): number {
  const cleaned = text.replace(/\s|&nbsp;/g, '').replace(/\./g, '').replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(cleaned) ? Number(cleaned) : Number.NaN;
}

export interface BorsaItalianaListingQuote {
  /** The last price in euro; null when the page shows none (not listed in Italy, or no trade yet). */
  price: number | null;
  /** When that price was traded, Italian time read; null when the page does not say. */
  tradedAt: Date | null;
  /** The instrument's name as the page titles it. */
  name: string | null;
}

/**
 * The price on the page: the head's figure (`.summary-value … -formatPrice`), the last trade's,
 * else the «Prezzo di riferimento» of the day. The time beside it is «Ultimo Contratto».
 */
export function parseBorsaItalianaListingPage(html: string): BorsaItalianaListingQuote {
  const $ = cheerio.load(html);
  const name = $('h1 a').first().text().trim() || null;

  let price = parseItalianNumber($('.summary-value [class*="formatPrice"] strong').first().text());
  if (!(price > 0)) {
    $('td').each((_, cell) => {
      if ($(cell).text().trim().toLowerCase() !== 'prezzo di riferimento') return;
      const value = $(cell).next('td').text().split('-')[0] ?? '';
      price = parseItalianNumber(value);
      return false;
    });
  }

  const phase = $('.summary-fase').text().replace(/\s+/g, ' ');
  const tradedAt = parseBorsaItalianaTradeTime(phase.split('Ultimo Contratto:')[1] ?? '');
  return { price: price > 0 ? price : null, tradedAt, name };
}
