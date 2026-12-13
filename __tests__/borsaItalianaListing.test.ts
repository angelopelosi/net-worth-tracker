import { describe, expect, it } from 'vitest';
import { borsaItalianaListingUrl, isBorsaItalianaSegment, parseBorsaItalianaTradeTime } from '@/lib/utils/borsaItalianaListing';
import { parseBorsaItalianaListingPage } from '@/lib/utils/borsaItalianaListingPage';

/**
 * Borsa Italiana's instrument page read for its price (2026-12-13). The markup below copies the
 * page's shape — the head's `.summary-value … -formatPrice`, «Ultimo Contratto» in `.summary-fase`,
 * the «Prezzo di riferimento» row — with an invented instrument and round figures.
 */
function page({ head = '100,50', last = '11/12/26&nbsp;&nbsp;17.23.47', reference = '101,00&nbsp;-&nbsp;11/12/26&nbsp;17.55.00' } = {}) {
  return `<html><body>
    <div><h1 class="t-text"><a href="/borsa/etf/scheda/IE00TEST0001-ETFP.html?lang=it">Mondo Prova Ucits Etf</a></h1></div>
    <div class="l-box u-pt u-pb"><div class="summary-value">
      <span class="t-text -black-warm-60 -formatPrice"><strong>${head}</strong></span>
      <span class="t-text -size-lg -assertive -percPrice"><strong>-0,47%</strong></span>
    </div></div>
    <div class="w-999__bcol summary-fase">
      <span class="t-text">Fase: <strong>Chiusura</strong></span>
      <span class="t-text">Ultimo Contratto: <strong>${last}</strong></span>
    </div>
    <table class="m-table"><tr><td><span class="t-text"><strong>Prezzo di riferimento</strong></span></td>
      <td><span class="t-text -right"> ${reference} </span></td></tr></table>
  </body></html>`;
}

describe('the page of an instrument on Borsa Italiana', () => {
  it('builds its address by ISIN and segment, never from a malformed code', () => {
    expect(borsaItalianaListingUrl('ie00test0001', 'etf')).toBe('https://www.borsaitaliana.it/borsa/etf/scheda/IE00TEST0001.html?lang=it');
    expect(borsaItalianaListingUrl('US0000000001', 'azioni')).toBe('https://www.borsaitaliana.it/borsa/azioni/scheda/US0000000001.html?lang=it');
    expect(borsaItalianaListingUrl('../IE00TEST0001', 'etf')).toBeNull();
    expect(isBorsaItalianaSegment('etc-etn')).toBe(true);
    expect(isBorsaItalianaSegment('obbligazioni')).toBe(false);
  });

  it('reads the time of the last trade as Italian time', () => {
    expect(parseBorsaItalianaTradeTime('11/12/26  17.23.47')?.toISOString()).toBe('2026-12-11T16:23:47.000Z');
    expect(parseBorsaItalianaTradeTime('15/07/26 09.00.00')?.toISOString()).toBe('2026-07-15T07:00:00.000Z');
    expect(parseBorsaItalianaTradeTime('—')).toBeNull();
  });

  it('takes the head’s price, in Italian figures, with its time and the name', () => {
    const quote = parseBorsaItalianaListingPage(page({ head: '1.234,56' }));
    expect(quote.price).toBe(1234.56);
    expect(quote.tradedAt?.toISOString()).toBe('2026-12-11T16:23:47.000Z');
    expect(quote.name).toBe('Mondo Prova Ucits Etf');
  });

  it('falls back on the reference price when the head shows none', () => {
    expect(parseBorsaItalianaListingPage(page({ head: '' })).price).toBe(101);
  });

  it('answers no price for a page with none (a share of no Italian market)', () => {
    expect(parseBorsaItalianaListingPage('<html><body><h1>Ricerca</h1></body></html>')).toEqual({ price: null, tradedAt: null, name: null });
    expect(parseBorsaItalianaListingPage(page({ head: '', reference: '' })).price).toBeNull();
  });
});
