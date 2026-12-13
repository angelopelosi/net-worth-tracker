import { fromZonedTime } from 'date-fns-tz';
import { ITALY_TIMEZONE } from '@/lib/utils/dateHelpers';

/**
 * An instrument's own page on borsaitaliana.it, read for its price (2026-12-13). Borsa Italiana
 * lists by ISIN, in euro: the ETFs and ETCs of ETFplus and the shares of Euronext Milan and of the
 * Global Equity Market (US and European shares quoted in euro). It prices a holding Yahoo quotes
 * only in another currency (`IWDA.L`, `TSLA`) or does not find at all — the owner's choice of that
 * day: «per i titoli che non riesci a tracciare collegali tramite Borsaitaliana.it».
 *
 * The page's `/borsa/{segment}/scheda/{ISIN}.html` answers by redirect to its market's page
 * (`…-ETFP.html`, `…-MTAA.html`, `…-BGEM.html`); a share of no Italian market answers a page with
 * no price. Bonds keep their own scraper (borsaItalianaBondScraperService, a % of par).
 */

/** The three kinds of page that carry a price in euro: ETFs, ETCs/ETNs, shares (MTA and GEM). */
export const BORSA_ITALIANA_SEGMENTS = ['etf', 'etc-etn', 'azioni'] as const;
export type BorsaItalianaSegment = (typeof BORSA_ITALIANA_SEGMENTS)[number];

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;

export function isBorsaItalianaSegment(value: unknown): value is BorsaItalianaSegment {
  return typeof value === 'string' && (BORSA_ITALIANA_SEGMENTS as readonly string[]).includes(value);
}

/** The page's address; null for a malformed ISIN, which never reaches the site's path. */
export function borsaItalianaListingUrl(isin: string, segment: BorsaItalianaSegment): string | null {
  const code = isin.trim().toUpperCase();
  if (!ISIN.test(code)) return null;
  return `https://www.borsaitaliana.it/borsa/${segment}/scheda/${code}.html?lang=it`;
}

/**
 * «11/12/26 17.23.47» (the page's «Ultimo Contratto», Italian time) → the instant; null when the
 * text is not that shape.
 */
export function parseBorsaItalianaTradeTime(text: string): Date | null {
  const match = text.replace(/\u00a0/g, ' ').match(/(\d{2})\/(\d{2})\/(\d{2,4})\s+(\d{2})[.:](\d{2})[.:](\d{2})/);
  if (!match) return null;
  const [, dd, mm, yy, hh, mi, ss] = match;
  const year = yy.length === 2 ? `20${yy}` : yy;
  const when = fromZonedTime(`${year}-${mm}-${dd}T${hh}:${mi}:${ss}`, ITALY_TIMEZONE);
  return Number.isNaN(when.getTime()) ? null : when;
}
